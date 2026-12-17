import { GptTranscript } from './gpt-transcript';

function meter(context: AudioContext, stream: MediaStream, windowSize = 1024) {
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = windowSize;
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    source,
    windowMs: (1000 * analyser.fftSize) / context.sampleRate,
    read: () => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      return Math.sqrt(sum / samples.length);
    },
  };
}

/** One offer, one media connection, one server clock. Never replays media. */
export class GptPeer {
  private readonly context = new AudioContext();
  private readonly speaker = this.context.createGain();
  private readonly decoder = new Audio();
  private readonly rtc = new RTCPeerConnection();
  private readonly channel = this.rtc.createDataChannel('oai-events');
  private sender?: RTCRtpSender;
  private mic?: MediaStreamTrack;
  private learner?: ReturnType<typeof meter>;
  private teacher?: ReturnType<typeof meter>;
  private frame = 0;
  private finishGathering?: () => void;
  private startedAt?: number;
  private paused = false;
  private closed = false;
  private blocked = false;

  private speaking = false;
  private resumedAt = 0;
  private waitingForSpeech = false;
  private discardFrom = Infinity;
  private discarded: Array<{ from: number; to: number }> = [];
  private level = 0;
  private audible = false;

  constructor(
    private readonly transcript: GptTranscript,
    private readonly onReady: () => void,
    private readonly onFailure: () => void,
  ) {
    this.speaker.connect(this.context.destination);
    this.decoder.muted = true;
    this.rtc.ontrack = ({ track }) => {
      if (this.closed || track.kind !== 'audio') return;
      track.onended = this.failed;
      const stream = new MediaStream([track]);
      // Chromium starts its RTC decoder when a media element consumes the
      // stream. Web Audio is the only audible route, including on resume.
      this.decoder.srcObject = stream;
      void this.decoder.play().catch(this.failed);
      // Span multiple decoded packets so a single missing packet cannot
      // re-open an interrupted answer. Keep the microphone window short.
      this.teacher = meter(this.context, stream, 4096);
      this.teacher.source.connect(this.speaker);
    };
    this.rtc.onconnectionstatechange = () => {
      // A transient disconnect can clear on this same peer without a retry.
      const state = this.rtc.connectionState;
      if (state === 'failed' || state === 'closed') this.failed();
    };
    this.channel.onerror = this.channel.onclose = this.failed;
    this.channel.onmessage = e => {
      let event;
      try {
        event = JSON.parse(e.data);
      } catch {
        return this.failed();
      }
      if (this.closed || !event) return;
      if (event.type === 'session.closed' || event.type === 'error')
        return this.failed();
      if (event.type === 'session.started' && this.startedAt === undefined) {
        this.startedAt = performance.now();
        this.onReady();
        return;
      }
      if (
        this.startedAt === undefined ||
        this.paused ||
        event.start_ms < this.resumedAt
      )
        return;
      // A delayed input caption must never cut its own teacher reply.
      // Only a fresh microphone onset interrupts the speaker.
      // Store cuts in local time. The first output caption can establish
      // the playback offset after an interruption has already ended.
      if (
        event.type === 'session.output_transcript.delta' &&
        (event.start_ms >= this.transcript.mediaTime(this.discardFrom) ||
          this.discarded.some(
            span =>
              event.start_ms >= this.transcript.mediaTime(span.from) &&
              event.start_ms <= this.transcript.mediaTime(span.to),
          ))
      )
        return;
      this.transcript.caption(event, this.elapsed());
    };
  }

  private failed = () => {
    if (!this.closed) this.onFailure();
  };
  private elapsed() {
    return this.startedAt === undefined
      ? 0
      : performance.now() - this.startedAt;
  }
  get readLevel() {
    return this.level;
  }
  get muted() {
    return this.mic?.enabled === false;
  }

  private silence(local: number) {
    this.speaker.gain.value = 0;
    this.blocked = true;
    this.audible = false;
    this.discardFrom = local;
    this.transcript.interrupt(local);
  }

  private sample = () => {
    if (this.closed || this.paused) return;
    this.frame = requestAnimationFrame(this.sample);
    const input = this.mic?.enabled ? (this.learner?.read() ?? 0) : 0;
    const output = this.teacher?.read() ?? 0;
    const local = this.elapsed();
    // Detect a new local utterance without waiting for a remote caption.
    // Continuous learner speech must still allow a spoken acknowledgment.
    // Use the higher threshold for onset and the lower for release. A soft
    // leading frame cannot consume the onset before we cut the speaker.
    const speaking = input > (this.speaking ? 0.015 : 0.025);
    if (speaking && !this.speaking && this.audible) this.silence(local);
    this.speaking = speaking;
    // Wait for an actual break in the incoming signal. Never resume a
    // discarded answer merely because a delay elapsed.
    if (speaking) this.waitingForSpeech = false;
    // After barge-in a pause within the discarded reply isn't enough.
    // Require the interrupting learner to finish as well.
    if (
      this.blocked &&
      !this.waitingForSpeech &&
      !speaking &&
      output <= 0.004
    ) {
      this.discarded.push({ from: this.discardFrom, to: local });
      this.discardFrom = Infinity;
      this.blocked = false;
      this.speaker.gain.value = 1;
    }
    this.audible =
      !this.blocked && output > 0.004 && this.context.state === 'running';
    this.transcript.sample(
      local,
      this.audible,
      this.teacher?.windowMs ?? 0,
      speaking,
    );
    this.level = Math.min(1, Math.max(input, this.audible ? output : 0) * 5);
  };

  async capture() {
    const ready = this.context.resume().catch(this.failed);
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    const track = stream.getAudioTracks()[0];
    if (this.closed || !track || track.readyState !== 'live') {
      stream.getTracks().forEach(t => t.stop());
      throw new DOMException('Microphone unavailable', 'NotFoundError');
    }
    this.mic = track;
    track.onended = this.failed;
    track.enabled = false;
    this.learner = meter(this.context, stream);
    await ready;
    if (
      this.closed ||
      track.readyState !== 'live' ||
      this.context.state !== 'running'
    )
      throw new Error('Audio unavailable');
    if (this.sender) await this.sender.replaceTrack(track);
    else this.sender = this.rtc.addTrack(track, stream);
  }

  async offer() {
    await this.rtc.setLocalDescription(await this.rtc.createOffer());
    if (this.rtc.iceGatheringState !== 'complete') {
      await new Promise<void>(resolve => {
        this.finishGathering = resolve;
        this.rtc.onicegatheringstatechange = () => {
          if (this.rtc.iceGatheringState === 'complete') {
            this.rtc.onicegatheringstatechange = null;
            this.finishGathering = undefined;
            resolve();
          }
        };
      });
    }
    const sdp = this.rtc.localDescription?.sdp;
    if (!sdp || this.mic?.readyState !== 'live' || this.closed)
      throw new Error('Offer unavailable');
    return sdp;
  }

  answer(sdp: string) {
    return this.rtc.setRemoteDescription({ type: 'answer', sdp });
  }
  activate() {
    if (!this.mic || this.closed) return;
    if (this.paused) this.resumedAt = this.transcript.mediaTime(this.elapsed());
    this.paused = false;
    this.mic.enabled = true;
    this.sample();
  }
  toggle() {
    if (!this.mic || this.closed || this.paused || this.startedAt === undefined)
      return;
    this.mic.enabled = !this.mic.enabled;
    return !this.mic.enabled;
  }
  private release() {
    cancelAnimationFrame(this.frame);
    this.speaker.gain.value = 0;
    this.mic?.stop();
    this.mic = undefined;
    this.learner?.source.disconnect();
    this.learner = undefined;
    this.level = 0;
    this.speaking = false;
    this.audible = false;
  }
  pause() {
    this.paused = true;
    this.waitingForSpeech = true;
    this.discardFrom = this.elapsed();
    this.discarded = [];
    this.blocked = true;
    this.release();
    this.transcript.flush(this.transcript.mediaTime(this.elapsed()));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.finishGathering?.();
    this.release();
    if (this.channel.readyState === 'open') {
      try {
        this.channel.send(JSON.stringify({ type: 'session.close' }));
      } catch {
        /* Already disconnected. */
      }
    }
    this.channel.close();
    this.rtc.close();
    this.decoder.srcObject = null;
    void this.context.close().catch(() => {});
    this.transcript.flush(this.transcript.mediaTime(this.elapsed()));
  }
}
