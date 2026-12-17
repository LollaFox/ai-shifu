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
};
type Interval = { from: number; to: number };
type Playback = Interval & { onset: number };

const playbackDelay = (span: Playback, word: Caption) =>
  Math.max(0, span.onset - word.start_ms);

// Allow for timestamp quantization by at most one fragment on the media clock.
const captionSlack = (word: Fragment, lag: number) =>
  Math.min(lag, word.end_ms - word.start_ms);

const isInput = (item: Fragment) =>
  item.type === 'session.input_transcript.delta';

// A caption may straddle two utterances. Only associate it with a new
// onset if at least half its interval falls on that side of the boundary.
const midpoint = (f: Fragment) => (f.start_ms + f.end_ms) / 2;

// WebRTC captions can lead or trail playback. Keep a short, revisable tail in
// speech order. Neither time spent waiting nor a caption alone ends a turn.
export class GptTranscript {
  private fragments: Caption[] = [];
  private index = 1;
  private floor = -1;
  private microphone: Interval[] = [];
  private speaking = false;
  private playback: Playback[] = [];
  private playing = false;
  private playbackLag?: number;
  private alignment?: { span: Playback; first: Caption };
  private cuts: Array<{ stoppedAt: number; nextStart: number }> = [];
  private previous = '';
  private hadExchange = false;

  constructor(
    private readonly show: (turn: LiveTurnCommit) => void,
    private readonly save: (turn: LiveTurnCommit) => void,
  ) {}

  get exchanged() {
    return this.hadExchange;
  }

  caption(event: Fragment, receivedAt?: number) {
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
      // Only a caption spanning the sampled microphone onset can move
      // the next question earlier. It cannot undo audio that already played.
      for (const cut of this.cuts) {
        if (
          event.start_ms < cut.nextStart &&
          midpoint(event) >= cut.stoppedAt &&
          cut.stoppedAt - event.start_ms <= 160 &&
          this.fragments.some(f => isInput(f) && f.start_ms < event.start_ms)
        )
          cut.nextStart = event.start_ms;
      }
    }
    const caption = { ...event, heard: false, receivedAt };
    this.fragments.push(caption);
    this.fragments.sort(
      (a, b) =>
        a.start_ms - b.start_ms || Number(isInput(b)) - Number(isInput(a)),
    );
    if (!isInput(event)) {
      this.alignPlayback(caption);
      caption.heard = this.playedThrough(event) >= event.end_ms;
    }
    this.render();
  }

  // Keep the measured audio in local time. Whichever arrives second, an
  // audible onset or its caption, can establish the provider clock offset.
  private alignPlayback(candidate?: Caption) {
    if (this.playbackLag !== undefined) {
      if (!this.alignment || candidate?.receivedAt === undefined) return;
      if (candidate.start_ms < this.alignment.first.start_ms)
        this.tryEarlierWord(candidate);
      else if (!this.playing) this.reconcileReply();
      return;
    }
    for (const span of this.playback) {
      const first = this.fragments.find(
        f =>
          !isInput(f) &&
          f.receivedAt !== undefined &&
          f.start_ms <= span.to &&
          // A pending caption cannot explain a later, unrelated onset if
          // the gap exceeds even its own observed delivery delay.
          span.from - f.receivedAt <= f.receivedAt - f.start_ms,
      );
      if (first) return this.setAlignment(span, first);
    }
  }

  private tryEarlierWord(word: Caption) {
    if (!this.alignment || word.receivedAt === undefined) return false;
    const { span, first } = this.alignment;
    if (word.start_ms >= first.start_ms || word.receivedAt < span.from)
      return false;
    const lag = playbackDelay(span, word);
    // Adjacent words share a timeline, even if a cut leaves only the first
    // word audible. Across a gap, require playback for both words before
    // moving the offset. A later interval can supply the missing evidence.
    if (word.end_ms < first.start_ms) {
      const cut = this.cuts.find(c => c.stoppedAt >= span.from);
      if (cut && first.end_ms + lag > cut.stoppedAt) return false;
      if (
        this.fragments.some(
          f =>
            (f === first || f.heard) &&
            this.playedThrough(f, f.end_ms, lag) < f.end_ms,
        )
      )
        return false;
    }
    this.setAlignment(span, word, lag);
    return true;
  }

  // After playback, a lone caption that arrived late may be a stale
  // preamble. A second heard word, interruption or new onset rules this out.
  private reconcileReply() {
    if (!this.alignment) return false;
    const { span, first } = this.alignment;
    if (
      first.receivedAt === undefined ||
      first.receivedAt < span.from ||
      this.playback.at(-1) !== span ||
      this.cuts.some(c => c.stoppedAt >= span.from) ||
      this.fragments.some(f => f !== first && f.heard)
    )
      return false;

    // Compare both captions on the media clock. Only reconsider a word
    // just beyond the current window, then check that the entire word
    // fits the measured audio under its proposed offset.
    const through = Math.max(first.end_ms, this.mediaTime(span.to));
    const next = this.fragments.find(
      f =>
        !isInput(f) &&
        f.receivedAt !== undefined &&
        f.receivedAt >= span.from &&
        f.start_ms > through &&
        f.start_ms <= through + captionSlack(f, this.playbackLag ?? 0) &&
        f.end_ms <= span.to - playbackDelay(span, f),
    );
    if (!next) return false;
    this.setAlignment(span, next);
    return true;
  }

  private setAlignment(
    span: Playback,
    first: Caption,
    lag = playbackDelay(span, first),
  ) {
    this.alignment = { span, first };
    if (lag === this.playbackLag) return;
    this.playbackLag = lag;
    for (const f of this.fragments) {
      if (!isInput(f)) f.heard = this.playedThrough(f) >= f.end_ms;
    }
  }

  // Match each caption to its own interval. A later answer cannot supply
  // evidence of playback for a caption in an earlier silent gap.
  private playedThrough(
    f: Fragment,
    limit = f.end_ms,
    lag = this.playbackLag ?? 0,
  ) {
    // Captions are quantized. A word can land in the following audio
    // frame, especially in a slowly spoken reply. Bound the alignment to a
    // single caption interval and the measured clock offset. Never move a cut.
    const latest = limit < f.end_ms ? limit : limit + captionSlack(f, lag);
    for (let i = this.playback.length - 1; i >= 0; i--) {
      const span = this.playback[i];
      const through = span.to - lag;
      if (through < f.start_ms) break;
      if (span.from - lag <= latest) return through;
    }
    return -1;
  }

  mediaTime(local: number) {
    return local - (this.playbackLag ?? 0);
  }

  playbackTime(media: number) {
    return media + (this.playbackLag ?? 0);
  }

  sample(local: number, audible: boolean, windowMs: number, speaking = false) {
    if (speaking) {
      if (!this.speaking) this.microphone.push({ from: local, to: local });
      else this.microphone[this.microphone.length - 1].to = local;
    }
    this.speaking = speaking;
    if (!audible) {
      if (this.playing && this.reconcileReply()) this.render();
      this.playing = false;
      return;
    }
    if (!this.playing) {
      this.playback.push({
        from: local - windowMs,
        to: local,
        onset: local - windowMs / 2,
      });
      this.playing = true;
      this.alignPlayback();
    } else this.playback[this.playback.length - 1].to = local;
    let changed = false;
    for (const f of this.fragments) {
      if (isInput(f)) continue;
      // A word delivered while audio was playing may only fit now.
      if (this.tryEarlierWord(f)) changed = true;
      if (
        !f.heard &&
        f.end_ms <= this.mediaTime(local) &&
        this.playedThrough(f) >= f.end_ms
      ) {
        f.heard = true;
        changed = true;
      }
    }
    if (changed) this.render();
  }

  // Keep the learner's cut on the microphone clock. Only the teacher's
  // played prefix needs the decoder offset, which may still be unknown.
  interrupt(local: number) {
    this.playing = false;
    this.cuts.push({ stoppedAt: local, nextStart: local });
    this.render();
  }

  // The API timestamps a whole delta, not individual words. At a cut use
  // only complete words in its estimated played prefix. Never promote the
  // entire caption just because the first sample was audible.
  private heardText(f: Caption, ending: boolean, stoppedAt: number) {
    if (stoppedAt <= f.start_ms) return '';
    const cut = stoppedAt < f.end_ms ? stoppedAt : undefined;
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

  // An input interval can trail the microphone. Use the last utterance
  // that had started by the middle of this caption, even if a new one is in
  // progress at delivery. Continuous speech is bounded by the caption itself.
  private speechEnd(f: Fragment) {
    for (let i = this.microphone.length - 1; i >= 0; i--) {
      const span = this.microphone[i];
      if (span.from <= midpoint(f)) return Math.min(span.to, f.end_ms);
    }
    return f.end_ms;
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
        input &&
        turn?.playedAnswerTranscript &&
        this.speechEnd(f) >= answerStart &&
        /[\p{L}\p{N}]/u.test(f.delta);
      if (
        input &&
        (!turn ||
          spokenAfterAnswer ||
          this.cuts.some(
            c => c.nextStart > turn!.start && c.nextStart <= f.start_ms,
          ))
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
      else {
        const cut = this.cuts.find(c => turn!.start < c.nextStart);
        const text = this.heardText(
          f,
          ending,
          this.mediaTime(cut?.stoppedAt ?? Infinity),
        );
        if (!text) continue;
        if (!turn.playedAnswerTranscript) {
          answerStart = this.playbackTime(f.start_ms);
          turn.latencyMs = Math.max(0, Math.round(f.start_ms - turn.start));
        }
        turn.playedAnswerTranscript += text;
        turn.fullAnswerTranscript = turn.playedAnswerTranscript;
      }
    }
    for (const [i, t] of turns.entries()) {
      t.interrupted = this.cuts.some(
        c =>
          c.nextStart > t.start &&
          c.nextStart <= (turns[i + 1]?.start ?? Infinity),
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
      this.microphone = this.microphone.filter(span => span.to > this.floor);
      if (!this.microphone.length) this.speaking = false;
      this.playback = this.playback.filter(
        span => this.mediaTime(span.to) > this.floor,
      );
      if (!this.playback.length) this.playing = false;
      this.cuts = this.cuts.filter(c => c.nextStart > this.floor);
    }
    const snapshot = JSON.stringify(turns);
    if (snapshot === this.previous) return;
    this.previous = snapshot;
    turns.forEach(this.show);
  }

  private commit(turn: LiveTurnCommit) {
    // Keep the clock offset, but never realign a committed exchange.
    this.alignment = undefined;
    if (turn.userTranscript.trim() && turn.playedAnswerTranscript.trim())
      this.hadExchange = true;
    this.save(turn);
    this.index++;
  }

  flush(cutoff: number) {
    if (this.playing) this.reconcileReply();
    this.turns(true).forEach(turn => this.commit(turn));
    this.floor = this.fragments.reduce(
      (limit, f) => Math.max(limit, f.end_ms),
      cutoff,
    );
    this.fragments = [];
    this.cuts = [];
    this.previous = '';
    this.microphone = [];
    this.speaking = false;
    this.playback = [];
    this.playing = false;
  }
}
