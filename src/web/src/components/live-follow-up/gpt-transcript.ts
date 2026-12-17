import type { LiveTurnCommit } from './live-follow-up-turn-writer';

type Fragment = {
  start_ms: number;
  end_ms: number;
  delta: string;
  type: 'session.input_transcript.delta' | 'session.output_transcript.delta';
  event_id?: string;
};
type Caption = Fragment & {
  heard: boolean;
  receivedAt?: number;
  lastSpeechAt?: number;
};

const isInput = (item: Fragment) =>
  item.type === 'session.input_transcript.delta';

// WebRTC captions can lead or trail playback. Keep a short, revisable tail in
// speech order. Neither time spent waiting nor a caption alone ends a turn.
export class GptTranscript {
  private fragments: Caption[] = [];
  private index = 1;
  private floor = -1;
  private playback: Array<{ from: number; to: number }> = [];
  private playing = false;
  private playbackLag?: number;
  private cuts: number[] = [];
  private previous = '';
  private hadExchange = false;

  constructor(
    private readonly show: (turn: LiveTurnCommit) => void,
    private readonly save: (turn: LiveTurnCommit) => void,
  ) {}

  get exchanged() {
    return this.hadExchange;
  }

  caption(event: Fragment, receivedAt?: number, lastSpeechAt?: number) {
    if (
      !event ||
      (!isInput(event) && event.type !== 'session.output_transcript.delta') ||
      !Number.isFinite(event.start_ms) ||
      !Number.isFinite(event.end_ms) ||
      event.start_ms < 0 ||
      event.start_ms <= this.floor ||
      event.end_ms < event.start_ms ||
      typeof event.delta !== 'string' ||
      !event.delta ||
      (event.event_id &&
        this.fragments.some(f => f.event_id === event.event_id))
    )
      return;
    if (isInput(event)) {
      // The local analyser notices speech after its onset. Reconcile that
      // sampled edge with the actual caption boundary, keeping the cut on
      // the prior answer even when no teacher caption has arrived yet.
      this.cuts = this.cuts.map(cut =>
        cut >= event.start_ms &&
        cut - event.start_ms <= 160 &&
        this.fragments.some(f => isInput(f) && f.start_ms < event.start_ms)
          ? event.start_ms
          : cut,
      );
    }
    const heard = !isInput(event) && this.playedThrough(event) >= event.end_ms;
    this.fragments.push({ ...event, heard, receivedAt, lastSpeechAt });
    this.fragments.sort(
      (a, b) =>
        a.start_ms - b.start_ms || Number(isInput(b)) - Number(isInput(a)),
    );
    this.render();
  }

  // Match each caption to its own interval. A later answer cannot supply
  // evidence of playback for a caption in an earlier silent gap.
  private playedThrough(f: Fragment, limit = f.end_ms) {
    // Captions are quantized. A word can land in the following audio
    // frame, especially in a slowly spoken reply. Bound the alignment to a
    // single caption interval and the measured clock offset. Never move a cut.
    const slack = Math.min(this.playbackLag ?? 0, f.end_ms - f.start_ms);
    const latest = limit < f.end_ms ? limit : limit + slack;
    for (let i = this.playback.length - 1; i >= 0; i--) {
      const span = this.playback[i];
      if (span.to < f.start_ms) break;
      if (span.from <= latest) return span.to;
    }
    return -1;
  }

  mediaTime(local: number) {
    return local - (this.playbackLag ?? 0);
  }

  sample(local: number, audible: boolean, windowMs: number) {
    if (!audible) {
      this.playing = false;
      return;
    }
    // The provider timestamps inference. The RTP decoder can play the same
    // speech substantially later. Measure that offset at the first audible
    // onset. Only use a pending caption while its observed delivery lag can
    // explain the gap, never stretch the clock to include stale captions.
    if (this.playbackLag === undefined) {
      const first = this.fragments.find(
        f =>
          !isInput(f) &&
          f.receivedAt !== undefined &&
          local - f.receivedAt <= f.receivedAt - f.start_ms + windowMs,
      );
      this.playbackLag = first
        ? Math.max(0, local - windowMs / 2 - first.start_ms)
        : 0;
    }
    const now = this.mediaTime(local);
    if (!this.playing) {
      this.playback.push({
        from: Math.max(now - windowMs, this.floor + 1),
        to: now,
      });
      this.playing = true;
    } else this.playback[this.playback.length - 1].to = now;
    let changed = false;
    for (const f of this.fragments) {
      if (
        !isInput(f) &&
        !f.heard &&
        f.end_ms <= now &&
        this.playedThrough(f) >= f.end_ms
      ) {
        f.heard = true;
        changed = true;
      }
    }
    if (changed) this.render();
  }

  interrupt(at: number) {
    this.playing = false;
    this.cuts.push(at);
    this.render();
  }

  // The API timestamps a whole delta, not individual words. At a cut use
  // only complete words in its estimated played prefix. Never promote the
  // entire caption just because the first sample was audible.
  private heardText(f: Caption, ending: boolean) {
    const cut = this.cuts.find(c => c > f.start_ms && c < f.end_ms);
    if (f.heard && cut === undefined) return f.delta;
    if (cut === undefined && !ending) return '';
    const through = Math.min(cut ?? Infinity, this.playedThrough(f, cut));
    if (through <= f.start_ms) return '';
    const fraction = (through - f.start_ms) / (f.end_ms - f.start_ms);
    const end = Math.floor(fraction * f.delta.length);
    // Word boundaries must work even in languages without word spacing.
    if (typeof Intl.Segmenter === 'function') {
      const words = new Intl.Segmenter(undefined, {
        granularity: 'word',
      }).segment(f.delta);
      return f.delta.slice(0, words.containing(end)?.index ?? end).trimEnd();
    }
    return f.delta.slice(0, end).replace(/\S*$/, '').trimEnd();
  }

  private turns(ending = false) {
    const turns: Array<LiveTurnCommit & { start: number }> = [];
    let turn: (typeof turns)[number] | undefined;
    let answerStart = Infinity;
    for (const f of this.fragments) {
      const input = isInput(f);
      // A teacher caption can overlap the last syllable of a question
      // before the speaker even starts. Punctuation alone is never a new
      // question. Keep the two speakers ordered by their session times.
      const spokenAfterAnswer =
        turn?.playedAnswerTranscript &&
        (f.lastSpeechAt ?? f.receivedAt ?? Infinity) >= answerStart &&
        /[\p{L}\p{N}]/u.test(f.delta);
      if (
        input &&
        (!turn ||
          spokenAfterAnswer ||
          this.cuts.some(c => c > turn!.start && c <= f.start_ms))
      ) {
        turn = {
          start: f.start_ms,
          turnIndex: this.index + turns.length,
          userTranscript: '',
          fullAnswerTranscript: '',
          playedAnswerTranscript: '',
          interrupted: false,
          latencyMs: 0,
          usageMetadata: null,
        };
        turns.push(turn);
        answerStart = Infinity;
      }
      if (!turn) continue;
      if (input) turn.userTranscript += f.delta;
      else if (!this.cuts.some(c => turn!.start < c && c <= f.start_ms)) {
        const text = this.heardText(f, ending);
        if (!text) continue;
        if (!turn.playedAnswerTranscript) {
          answerStart = f.start_ms + (this.playbackLag ?? 0);
          turn.latencyMs = Math.max(0, Math.round(f.start_ms - turn.start));
        }
        turn.playedAnswerTranscript += text;
        turn.fullAnswerTranscript = turn.playedAnswerTranscript;
      }
    }
    for (const [i, t] of turns.entries()) {
      t.interrupted = this.cuts.some(
        c => c > t.start && c <= (turns[i + 1]?.start ?? Infinity),
      );
    }
    return turns;
  }

  private render() {
    const turns = this.turns();
    // Keep the latest two questions mutable, even if answer 2 arrived
    // before question 2. A third exchange permits an ordered checkpoint.
    while (turns.length > 2) {
      const turn = turns.shift()!;
      this.commit(turn);
      this.floor = turns[0].start - 1;
      this.fragments = this.fragments.filter(f => f.start_ms > this.floor);
      this.playback = this.playback.filter(span => span.to > this.floor);
      if (!this.playback.length) this.playing = false;
      this.cuts = this.cuts.filter(c => c > this.floor);
    }
    const snapshot = JSON.stringify(turns);
    if (snapshot === this.previous) return;
    this.previous = snapshot;
    turns.forEach(this.show);
  }

  private commit(turn: LiveTurnCommit) {
    if (turn.userTranscript.trim() && turn.playedAnswerTranscript.trim())
      this.hadExchange = true;
    this.save(turn);
    this.index++;
  }

  flush(cutoff: number) {
    this.turns(true).forEach(turn => this.commit(turn));
    this.floor = this.fragments.reduce(
      (limit, f) => Math.max(limit, f.end_ms),
      cutoff,
    );
    this.fragments = [];
    this.cuts = [];
    this.previous = '';
    this.playback = [];
    this.playing = false;
  }
}
