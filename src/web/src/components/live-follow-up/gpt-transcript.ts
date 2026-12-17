import type { LiveTurnCommit } from './live-follow-up-turn-writer';

type Fragment = {
  start_ms: number;
  end_ms: number;
  delta: string;
  type: 'session.input_transcript.delta' | 'session.output_transcript.delta';
  event_id?: string;
};
type Caption = Fragment & { heard: boolean };

const isInput = (item: Fragment) =>
  item.type === 'session.input_transcript.delta';

// WebRTC captions can lead or trail playback. Keep a short, revisable tail in
// speech order. Neither time spent waiting nor a caption alone ends a turn.
export class GptTranscript {
  private fragments: Caption[] = [];
  private index = 1;
  private floor = -1;
  private lastPlayed = -1;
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

  interrupts(event: Fragment) {
    // An earlier input caption can arrive after a later response has begun.
    return (
      this.fragments.some(f => f.heard && f.start_ms < event.start_ms) &&
      !this.fragments.some(f => !isInput(f) && f.start_ms >= event.end_ms)
    );
  }

  caption(event: Fragment, playing: boolean) {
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
    const heard =
      !isInput(event) &&
      event.start_ms <= this.lastPlayed &&
      (playing || event.end_ms <= this.lastPlayed);
    this.fragments.push({ ...event, heard });
    this.fragments.sort(
      (a, b) =>
        a.start_ms - b.start_ms || Number(isInput(b)) - Number(isInput(a)),
    );
    this.render();
  }

  played(until: number) {
    this.lastPlayed = until;
    let changed = false;
    for (const f of this.fragments) {
      if (!isInput(f) && !f.heard && f.start_ms <= until) {
        f.heard = true;
        changed = true;
      }
    }
    if (changed) this.render();
  }

  interrupt(at: number) {
    this.cuts.push(at);
    this.fragments = this.fragments.filter(f => isInput(f) || f.heard);
    this.render();
  }

  private turns() {
    const turns: Array<LiveTurnCommit & { start: number }> = [];
    let turn: (typeof turns)[number] | undefined;
    for (const f of this.fragments) {
      const input = isInput(f);
      if (
        input &&
        (!turn ||
          turn.playedAnswerTranscript ||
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
      }
      if (!turn) continue;
      if (input) turn.userTranscript += f.delta;
      else if (
        f.heard &&
        !this.cuts.some(c => turn!.start < c && c <= f.start_ms)
      ) {
        if (!turn.playedAnswerTranscript)
          turn.latencyMs = Math.max(0, Math.round(f.start_ms - turn.start));
        turn.playedAnswerTranscript += f.delta;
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
    this.turns().forEach(turn => this.commit(turn));
    this.floor = this.fragments.reduce(
      (limit, f) => Math.max(limit, f.end_ms),
      cutoff,
    );
    this.fragments = [];
    this.cuts = [];
    this.previous = '';
    this.lastPlayed = -1;
  }
}
