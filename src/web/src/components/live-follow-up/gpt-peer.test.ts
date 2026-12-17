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
