import {
  SpeakerMessages,
  type SpeakerMessage,
  type SpeakerRole,
} from './gpt-speaker-messages';
import type { LiveTurnCommit } from './live-follow-up-turn-writer';

export type GptCaption = {
  start_ms: number;
  end_ms: number;
  delta: string;
  type: 'session.input_transcript.delta' | 'session.output_transcript.delta';
  event_id?: string;
};

export type GptTranscriptMessage = Pick<
  SpeakerMessage,
  'messageId' | 'role' | 'turnIndex' | 'text' | 'final'
>;

type TimedCaption = GptCaption & { receivedAt: number };
type Playback = {
  from: number;
  onset: number;
  to: number;
  message: SpeakerMessage;
};

type Exchange = {
  user: SpeakerMessage;
  replies: SpeakerMessage[];
  interrupted: boolean;
};

// A gap between samples is unknown time. Only continuously measured quiet
// can corroborate the lack of new captions.
const MAX_SAMPLE_GAP_MS = 120;
// Terminal punctuation corroborates measured speech ending. An unfinished
// phrase keeps a longer pause budget; neither punctuation nor delivery timing
// can close a message without an uninterrupted microphone measurement.
const LEARNER_QUIET_MS = 1200;
const LEARNER_SENTENCE_QUIET_MS = 480;
const TERMINAL_PUNCTUATION = /(?:[?!。！？؟।]|(?<!\.)\.)\s*$/u;
const TEACHER_QUIET_MS = 720;
const CAPTION_GRACE_MS = 320;
const CAPTION_REORDER_MS = 120;
const INPUT_ONSET_SLACK_MS = 160;

class QuietSignal {
  private last?: number;
  private since?: number;

  observe(at: number, active: boolean | undefined) {
    if (active !== false) this.since = undefined;
    else if (
      this.since === undefined ||
      this.last === undefined ||
      at - this.last > MAX_SAMPLE_GAP_MS
    ) {
      this.since = at;
    }
    this.last = at;
  }

  duration(at: number) {
    return this.since === undefined ? 0 : at - this.since;
  }
}

export class GptTranscript {
  private readonly messages = new SpeakerMessages();
  private readonly exchanges: Exchange[] = [];
  private readonly shown = new Map<string, string>();
  private readonly events = new Set<string>();
  private readonly learnerQuiet = new QuietSignal();
  private readonly teacherQuiet = new QuietSignal();
  private readonly lastCaption = { user: -Infinity, assistant: -Infinity };
  private readonly pending: TimedCaption[] = [];
  private readonly playback: Playback[] = [];
  private playing?: Playback;
  private lag?: number;
  private lastOutputStart = -Infinity;
  private lastInputStart = -Infinity;
  private discardInputBefore = -Infinity;
  private discardOutputBefore = -Infinity;
  private nextIndex = 1;
  private hadExchange = false;

  constructor(
    private readonly show: (message: GptTranscriptMessage) => void,
    private readonly save: (turn: LiveTurnCommit) => void,
  ) {}

  get exchanged() {
    return this.hadExchange;
  }

  get hasStudent() {
    return this.exchanges.length > 0;
  }

  visibleMessages(): Array<{ role: SpeakerRole; text: string }> {
    return this.exchanges.flatMap(({ user, replies }) =>
      [user, ...replies]
        .filter(message => this.shown.has(message.messageId))
        .map(({ role, text }) => ({ role, text })),
    );
  }

  // A valid caption is also a fallback when it precedes the local onset.
  caption(event: GptCaption, receivedAt = event.end_ms) {
    if (
      (event.type !== 'session.input_transcript.delta' &&
        event.type !== 'session.output_transcript.delta') ||
      !Number.isFinite(event.start_ms) ||
      !Number.isFinite(event.end_ms) ||
      event.start_ms < 0 ||
      event.end_ms < event.start_ms ||
      typeof event.delta !== 'string' ||
      !event.delta ||
      (event.event_id && this.events.has(event.event_id))
    )
      return;
    if (event.event_id) this.events.add(event.event_id);

    if (event.type === 'session.output_transcript.delta') {
      if (
        this.lag !== undefined &&
        this.playbackTime(event.start_ms) < this.discardOutputBefore
      )
        return;
      if (event.start_ms < this.lastOutputStart) return;
      this.lastCaption.assistant = Math.max(
        this.lastCaption.assistant,
        receivedAt,
      );
      this.pending.push({ ...event, receivedAt });
      this.publishPlayback(receivedAt);
      return;
    }
    const midpoint = (event.start_ms + event.end_ms) / 2;
    const active = this.messages.active.user;
    if (
      midpoint < this.discardInputBefore ||
      event.start_ms < this.lastInputStart ||
      (active && midpoint < active.start - INPUT_ONSET_SLACK_MS)
    )
      return;
    const student = active ?? this.startLearner(event.start_ms);
    this.lastCaption.user = Math.max(this.lastCaption.user, receivedAt);
    this.lastInputStart = event.start_ms;
    this.messages.append(student, event.delta);
    this.render();
    return !active;
  }

  /** Returns true on a new question onset, independent of any caption or gain. */
  observeLearner(at: number, speaking: boolean | undefined) {
    this.learnerQuiet.observe(at, speaking);
    const active = this.messages.active.user;
    if (speaking && !active) {
      this.startLearner(at);
      return true;
    }
    const quietMs =
      active?.text && TERMINAL_PUNCTUATION.test(active.text)
        ? LEARNER_SENTENCE_QUIET_MS
        : LEARNER_QUIET_MS;
    if (
      active &&
      this.learnerQuiet.duration(at) >= quietMs &&
      at - this.lastCaption.user >= CAPTION_GRACE_MS
    ) {
      this.discardInputBefore = Math.max(
        this.discardInputBefore,
        at - INPUT_ONSET_SLACK_MS,
      );
      this.finish('user');
    }
    return false;
  }

  observeTeacher(
    at: number,
    incoming: boolean | undefined,
    audible: boolean,
    windowMs: number,
  ) {
    this.teacherQuiet.observe(at, incoming);
    if (audible && this.hasStudent) {
      if (!this.playing) {
        const exchange = this.exchanges.at(-1)!;
        const old = this.messages.active.assistant;
        const message = this.messages.start(
          'assistant',
          exchange.user.turnIndex,
          at - windowMs / 2,
        );
        if (!old) exchange.replies.push(message);
        this.playing = {
          from: at - windowMs,
          onset: at - windowMs / 2,
          to: at,
          message,
        };
        this.playback.push(this.playing);
      } else {
        this.playing.to = at;
      }
    } else {
      this.playing = undefined;
    }
    if (this.pending.length) this.publishPlayback(at);
    if (
      this.messages.active.assistant &&
      this.teacherQuiet.duration(at) >= TEACHER_QUIET_MS &&
      at - this.lastCaption.assistant >= CAPTION_GRACE_MS
    ) {
      this.finish('assistant');
    }
  }

  discardLearnerBefore(at: number) {
    this.discardInputBefore = Math.max(this.discardInputBefore, at);
  }

  playbackTime(media: number) {
    return media + (this.lag ?? 0);
  }

  interrupt() {
    this.playing = undefined;
    const reply = this.messages.active.assistant;
    const exchange = reply
      ? this.exchanges.find(({ user }) => user.turnIndex === reply.turnIndex)
      : this.exchanges.at(-1);
    if (exchange) exchange.interrupted = true;
  }

  /** Close old speech only when the incoming stream has drained independently of gain. */
  interruptedAudioDrained(at: number) {
    this.finish('assistant');
    // Last-frame RMS straddles the start of audio. The spans still further
    // constrain which caption intervals can become visible.
    this.discardOutputBefore = Math.max(this.discardOutputBefore, at - 80);
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const caption = this.pending[i];
      if (
        caption.receivedAt < this.discardOutputBefore ||
        (this.lag !== undefined &&
          this.playbackTime(caption.start_ms) < this.discardOutputBefore)
      ) {
        this.pending.splice(i, 1);
      }
    }
  }

  typed(question: string, at: number) {
    this.finish('user');
    this.finish('assistant');
    this.playing = undefined;
    this.discardInputBefore = at;
    this.pending.length = 0;
    this.playback.length = 0;
    const student = this.startLearner(at);
    this.messages.append(student, question);
    this.finish('user');
  }

  flush(at?: number) {
    this.finish('user');
    this.finish('assistant');
    this.render(true);
    this.pending.length = 0;
    this.playback.length = 0;
    this.playing = undefined;
    if (at !== undefined) {
      this.discardInputBefore = at;
      this.discardOutputBefore = at;
      this.learnerQuiet.observe(at, undefined);
      this.teacherQuiet.observe(at, undefined);
    }
  }

  private startLearner(at: number) {
    // An untranscribed noise event never owns an exchange or a storage index.
    const previous = this.exchanges.at(-1);
    if (previous?.user.final && !previous.user.text.trim()) {
      if (
        this.messages.active.assistant?.turnIndex === previous.user.turnIndex
      ) {
        this.finish('assistant');
      }
      this.exchanges.pop();
      this.nextIndex--;
    }
    const user = this.messages.start('user', this.nextIndex++, at);
    this.exchanges.push({ user, replies: [], interrupted: false });
    return user;
  }

  private finish(role: SpeakerRole) {
    const message = this.messages.active[role];
    if (!message) return;
    this.messages.finish(role, message.messageId);
    if (role === 'assistant') {
      this.playing = undefined;
      for (let i = this.playback.length - 1; i >= 0; i--) {
        const span = this.playback[i];
        if (span.message !== message) continue;
        if (this.lag !== undefined) {
          this.discardOutputBefore = Math.max(
            this.discardOutputBefore,
            span.to,
          );
        }
        this.playback.splice(i, 1);
      }
      // A queued fragment can trail playback or belong to a new message.
      // Only prune text whose interval is already behind the published prefix.
      while (this.pending[0]?.start_ms < this.lastOutputStart)
        this.pending.shift();
    }
    this.render();
  }

  private publishPlayback(at: number) {
    this.pending.sort((a, b) => a.start_ms - b.start_ms);
    if (this.lag === undefined) this.alignPlayback(at);
    if (this.lag === undefined) return;

    let changed = false;
    while (this.pending.length) {
      const caption = this.pending[0];
      const from = this.playbackTime(caption.start_ms);
      const to = this.playbackTime(caption.end_ms);
      if (
        from < this.discardOutputBefore ||
        caption.start_ms < this.lastOutputStart ||
        // An unseen interval well behind recent playback cannot be revived.
        (this.playback[0] && to < this.playback[0].from)
      ) {
        this.pending.shift();
        continue;
      }
      const span = this.playback.find(
        span =>
          span.from <=
            from + Math.min(this.lag!, caption.end_ms - caption.start_ms) &&
          span.to >= to,
      );
      if (!span) {
        // Once the audio has moved beyond this interval, it can no longer
        // prevent later played words from growing the same message.
        if ((this.playback.at(-1)?.from ?? -Infinity) > to) {
          this.pending.shift();
          continue;
        }
        break;
      }
      this.pending.shift();
      if (span.message.final) continue;
      this.messages.append(span.message, caption.delta);
      this.lastOutputStart = caption.start_ms;
      changed = true;
    }
    if (changed) this.render();
  }

  private alignPlayback(at: number) {
    const span = this.playback[0];
    if (!span) return;
    // Hold the first alignment briefly. A caption can arrive before an
    // earlier caption, and a stale preamble can be too early for this audio.
    const first = this.pending.find(
      caption =>
        caption.start_ms <= span.to &&
        span.from - caption.receivedAt <= caption.receivedAt - caption.start_ms,
    );
    if (
      first &&
      (first.receivedAt <= span.onset ||
        at - first.receivedAt >= CAPTION_REORDER_MS)
    ) {
      this.lag = Math.max(0, span.onset - first.start_ms);
    }
  }

  private render(ending = false) {
    for (const { user, replies } of this.exchanges) {
      if (!user.text.trim()) continue;
      this.publish(user);
      for (const reply of replies) {
        if (reply.text.trim()) this.publish(reply);
      }
    }
    while (this.exchanges.length > (ending ? 0 : 1)) {
      const current = this.exchanges[0];
      const { user, replies, interrupted } = current;
      if (!ending && !this.exchanges[1].user.text.trim()) break;
      if (!user.final || replies.some(reply => !reply.final)) break;
      const answer = replies.filter(reply => this.shown.has(reply.messageId));
      this.exchanges.shift();
      [user, ...replies].forEach(message =>
        this.shown.delete(message.messageId),
      );
      if (!user.text.trim()) {
        // A trailing noise-only onset flushed by pause never reached storage.
        if (user.turnIndex === this.nextIndex - 1) this.nextIndex--;
        continue;
      }
      if (answer.length) this.hadExchange = true;
      const joined = answer.map(reply => reply.text).join(' ');
      this.save({
        messageId: user.messageId,
        turnIndex: user.turnIndex,
        userTranscript: user.text,
        replies: answer.map(({ messageId, text }) => ({ messageId, text })),
        fullAnswerTranscript: joined,
        playedAnswerTranscript: joined,
        interrupted,
        latencyMs: answer.length
          ? Math.max(0, Math.round(answer[0].start - user.start))
          : 0,
        usageMetadata: null,
      });
    }
  }

  private publish(message: SpeakerMessage) {
    const { messageId, turnIndex, text, role, final } = message;
    const signature = `${final}:${text}`;
    if (this.shown.get(messageId) === signature) return;
    this.shown.set(messageId, signature);
    this.show({ messageId, turnIndex, text, role, final });
  }
}
