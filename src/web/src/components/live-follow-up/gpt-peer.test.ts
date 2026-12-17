import { GptPeer } from './gpt-peer';
import { GptTranscript } from './gpt-transcript';

const browser = {
  RTCPeerConnection: window.RTCPeerConnection,
  AudioContext: window.AudioContext,
};

afterEach(() => {
  Object.assign(window, browser);
});

it.each(['failed', 'closed'])(
  'keeps the same GPT peer through a transient disconnection until %s',
  terminal => {
    const rtc = {
      createDataChannel: () => ({ close: jest.fn() }),
      connectionState: 'connected',
      onconnectionstatechange: jest.fn(),
      close: jest.fn(),
    };
    const connect = jest.fn(() => rtc);
    Object.assign(window, {
      RTCPeerConnection: connect,
      AudioContext: jest.fn(() => ({
        createGain: () => ({ gain: { value: 1 }, connect: jest.fn() }),
        close: async () => {},
      })),
    });
    const fail = jest.fn();
    const peer = new GptPeer(
      new GptTranscript(jest.fn(), jest.fn()),
      jest.fn(),
      fail,
    );
    const transition = (state: string) => {
      rtc.connectionState = state;
      rtc.onconnectionstatechange();
    };
    transition('disconnected');
    transition('connected');
    expect(fail).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);

    transition(terminal);
    expect(fail).toHaveBeenCalledTimes(1);
    peer.close();
    transition('closed');
    expect(fail).toHaveBeenCalledTimes(1);
  },
);

it('starts and submits typed questions with no microphone and correlates delivery by request', async () => {
  const sent = jest.fn();
  const channel = {
    close: jest.fn(),
    send: sent,
    onmessage: undefined as ((message: { data: string }) => void) | undefined,
    readyState: 'open',
  };
  const replaceTrack = jest.fn();
  const rtc = {
    addTransceiver: jest.fn(() => ({ sender: { replaceTrack } })),
    createDataChannel: () => channel,
    createOffer: async () => ({ type: 'offer', sdp: 'offer' }),
    setLocalDescription: jest.fn(),
    iceGatheringState: 'complete',
    localDescription: { sdp: 'offer' },
    close: jest.fn(),
  };
  Object.assign(window, {
    RTCPeerConnection: jest.fn(() => rtc),
    AudioContext: jest.fn(() => ({
      state: 'running',
      createGain: () => ({ gain: { value: 1 }, connect: jest.fn() }),
      resume: async () => {},
      close: async () => {},
    })),
  });
  const show = jest.fn();
  const failure = jest.fn();
  const onTypedReceipt = jest.fn();
  const onTypedError = jest.fn();
  const peer = new GptPeer(
    new GptTranscript(show, jest.fn()),
    jest.fn(),
    failure,
    { onTypedReceipt, onTypedError },
  );
  const provider = (event: object) =>
    channel.onmessage!({ data: JSON.stringify(event) });

  expect(await peer.offer()).toBe('offer');
  expect(rtc.addTransceiver).toHaveBeenCalledWith('audio', {
    direction: 'sendrecv',
  });
  expect(replaceTrack).not.toHaveBeenCalled();
  provider({ type: 'session.started' });
  peer.activate(false);
  peer.registerTyped('initial', 'My first question');
  expect(sent).not.toHaveBeenCalled();
  const wire = JSON.stringify({
    type: 'session.thinking.append',
    event_id: 'next',
    delegation_id: null,
    content: 'Next question. Reply aloud now.',
  });
  sent.mockImplementationOnce(() => {
    throw new Error('disconnected');
  });
  expect(() => peer.sendTyped(wire, 'next', 'Next question')).toThrow(
    'disconnected',
  );
  expect(show.mock.calls.map(([message]) => message.text)).toEqual([
    'My first question',
  ]);
  peer.sendTyped(wire, 'next', 'Next question');
  peer.sendTyped(wire, 'next', 'Next question');
  provider({ type: 'session.thinking.appended', client_event_id: 'next' });
  provider({ type: 'session.thinking.appended', client_event_id: 'next' });
  provider({ type: 'error', error: { client_event_id: 'stale' } });
  provider({ type: 'error', error: { client_event_id: 'next' } });
  expect(onTypedError).not.toHaveBeenCalled();
  peer.sendTyped(
    wire.replace('"next"', '"rejected"'),
    'rejected',
    'A rejected question',
  );
  provider({ type: 'error', error: { client_event_id: 'rejected' } });
  provider({ type: 'error', error: { client_event_id: 'rejected' } });
  provider({ type: 'session.thinking.appended', client_event_id: 'rejected' });
  expect(failure).not.toHaveBeenCalled();
  expect(onTypedReceipt).toHaveBeenCalledTimes(1);
  expect(onTypedError).toHaveBeenCalledTimes(1);
  expect(onTypedError).toHaveBeenCalledWith('rejected');
  expect(sent).toHaveBeenCalledTimes(3);
  expect(show.mock.calls.map(([message]) => message.text)).toEqual([
    'My first question',
    'Next question',
    'A rejected question',
  ]);
  peer.close();
});

it('drains old audio independently of the receipt and keeps an enabled microphone across Send', async () => {
  let now = 0;
  let nextFrame: FrameRequestCallback | undefined;
  const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
  const animation = jest
    .spyOn(window, 'requestAnimationFrame')
    .mockImplementation(frame => {
      nextFrame = frame;
      return 1;
    });
  const decoder = jest
    .spyOn(window.HTMLMediaElement.prototype, 'play')
    .mockResolvedValue();
  const output = { kind: 'audio', readyState: 'live', enabled: true, level: 0 };
  const microphone = { ...output, stop: jest.fn() };
  const originalStream = window.MediaStream;
  const originalMediaDevices = Object.getOwnPropertyDescriptor(
    navigator,
    'mediaDevices',
  );
  class Stream {
    constructor(readonly tracks: Array<typeof output>) {}
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks;
    }
  }
  const replaceTrack = jest.fn();
  const channel = {
    close: jest.fn(),
    send: jest.fn(),
    readyState: 'open',
    onmessage: undefined as ((message: { data: string }) => void) | undefined,
  };
  const rtc = {
    addTransceiver: () => ({ sender: { replaceTrack } }),
    createDataChannel: () => channel,
    createOffer: async () => ({ type: 'offer', sdp: 'offer' }),
    setLocalDescription: jest.fn(),
    iceGatheringState: 'complete',
    localDescription: { sdp: 'offer' },
    close: jest.fn(),
    ontrack: undefined as
      | ((event: { track: typeof output }) => void)
      | undefined,
  };
  const speaker = { gain: { value: 0 }, connect: jest.fn() };
  Object.assign(window, {
    MediaStream: Stream,
    RTCPeerConnection: jest.fn(() => rtc),
    AudioContext: jest.fn(() => ({
      sampleRate: 48_000,
      state: 'running',
      createGain: () => speaker,
      createAnalyser: () => ({
        fftSize: 0,
        getFloatTimeDomainData: jest.fn(),
      }),
      createMediaStreamSource: ({ tracks }: Stream) => ({
        connect: (node: {
          getFloatTimeDomainData?: (data: Float32Array) => void;
        }) => {
          if (node.getFloatTimeDomainData) {
            node.getFloatTimeDomainData = data =>
              data.fill(tracks[0].enabled ? tracks[0].level : 0);
          }
        },
        disconnect: jest.fn(),
      }),
      resume: async () => {},
      close: async () => {},
    })),
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => new Stream([microphone]) },
  });

  const onAudibleReply = jest.fn();
  const onSpokenQuestion = jest.fn();
  const transcript = new GptTranscript(jest.fn(), jest.fn());
  const peer = new GptPeer(transcript, jest.fn(), jest.fn(), {
    onAudibleReply,
    onSpokenQuestion,
  });
  const provider = (event: object) =>
    channel.onmessage!({ data: JSON.stringify(event) });
  const frame = (at: number) => {
    now = at;
    nextFrame?.(at);
  };
  try {
    await peer.offer();
    rtc.ontrack!({ track: output });
    provider({ type: 'session.started' });
    peer.activate(false);
    peer.registerTyped('initial', 'Say something.');
    output.level = 0.4;
    frame(20);
    expect(onAudibleReply).toHaveBeenLastCalledWith('initial');
    expect(peer.audibleNow).toBe(true);

    await peer.capture();
    peer.activate();
    expect(replaceTrack).toHaveBeenCalledWith(microphone);
    expect(microphone.enabled).toBe(true);
    frame(40);
    expect(peer.audibleNow).toBe(true);

    peer.sendTyped('{}', 'follow-up', 'Say the next thing.');
    expect(microphone.enabled).toBe(true);
    expect(peer.audibleNow).toBe(false);
    expect(speaker.gain.value).toBe(0);
    provider({
      type: 'session.thinking.appended',
      client_event_id: 'follow-up',
    });
    for (let at = 60; at <= 500; at += 20) frame(at);
    expect(onAudibleReply).toHaveBeenCalledTimes(1);
    expect(peer.audibleNow).toBe(false);

    output.level = 0;
    for (let at = 520; at <= 760; at += 20) frame(at);
    output.level = 0.4;
    frame(780);
    expect(peer.audibleNow).toBe(true);
    expect(onAudibleReply).toHaveBeenCalledTimes(2);
    expect(onAudibleReply).toHaveBeenLastCalledWith('follow-up');

    output.level = 0;
    frame(800);
    microphone.level = 0.3;
    frame(820);
    provider({
      type: 'session.input_transcript.delta',
      delta: 'I was saying',
      start_ms: 810,
      end_ms: 830,
    });
    frame(840);
    peer.sendTyped('{}', 'switch', 'Switch to typing.');
    frame(860);
    provider({
      type: 'session.input_transcript.delta',
      delta: ' more words from the same breath',
      start_ms: 850,
      end_ms: 890,
    });
    expect(transcript.visibleMessages()).toEqual([
      { role: 'user', text: 'Switch to typing.' },
    ]);
    microphone.level = 0;
    for (let at = 900; at <= 1040; at += 20) frame(at);
    microphone.level = 0.3;
    frame(1060);
    provider({
      type: 'session.input_transcript.delta',
      delta: 'A fresh spoken question.',
      start_ms: 1060,
      end_ms: 1120,
    });
    expect(transcript.visibleMessages()).toEqual([
      { role: 'user', text: 'A fresh spoken question.' },
    ]);
    expect(onSpokenQuestion).toHaveBeenCalledTimes(2);
    output.level = 0.4;
    frame(1080);
    expect(onAudibleReply).toHaveBeenCalledTimes(2);
  } finally {
    peer.close();
    clock.mockRestore();
    decoder.mockRestore();
    animation.mockRestore();
    window.MediaStream = originalStream;
    if (originalMediaDevices)
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    else Reflect.deleteProperty(navigator, 'mediaDevices');
  }
});
