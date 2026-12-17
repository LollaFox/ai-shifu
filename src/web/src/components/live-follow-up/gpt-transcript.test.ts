import { GptTranscript } from './gpt-transcript';

const conversation = () => {
  const visible = new Map();
  const save = jest.fn();
  const replay = new GptTranscript(
    message => visible.set(message.messageId, message),
    save,
  );
  const caption = (
    role: 'input' | 'output',
    delta: string,
    start: number,
    end: number,
    arrival: number,
    eventId = delta,
  ) =>
    replay.caption(
      {
        type:
          role === 'input'
            ? 'session.input_transcript.delta'
            : 'session.output_transcript.delta',
        delta,
        start_ms: start,
        end_ms: end,
        event_id: eventId,
      },
      arrival,
    );
  const sample = (
    from: number,
    to: number,
    learner: boolean | undefined,
    incoming: boolean | undefined,
    audible = incoming === true,
  ) => {
    for (let at = from; at <= to; at += 20) {
      replay.observeLearner(at, learner);
      replay.observeTeacher(at, incoming, audible, 20);
    }
  };
  return { replay, caption, sample, save, visible };
};

it.each([
  { words: ['Mm-hmm.'], late: false },
  { words: ['Mm', '-hmm.'], late: false },
  { words: ['Mm', '-hmm', '.'], late: true },
])(
  'keeps the learner first during an acknowledgment fragmented as $words',
  ({ words, late }) => {
    const { replay, caption, sample, save, visible } = conversation();
    sample(0, 400, true, false);
    sample(420, 480, false, false);
    words.forEach((word, index) => {
      const interval = 180 / words.length;
      caption(
        'output',
        word,
        500 + index * interval,
        500 + (index + 1) * interval,
        (late ? 720 : 500) + index * 10,
      );
    });
    sample(500, 760, false, true);
    expect(visible.size).toBe(0);
    caption('input', 'What if', 0, 400, 760);
    const [student] = visible.values();
    expect(student).toMatchObject({
      role: 'user',
      text: 'What if',
      final: false,
    });
    sample(780, 1220, false, false);
    sample(1240, 1940, true, false);
    caption('input', ' the list is empty?', 1230, 1940, 1950);
    const [updated, acknowledgement] = visible.values();
    expect(updated).toMatchObject({
      messageId: student.messageId,
      text: 'What if the list is empty?',
    });
    expect(acknowledgement).toMatchObject({
      role: 'assistant',
      text: 'Mm-hmm.',
      final: true,
    });
    sample(1960, 2160, false, false);
    caption('output', 'Return zero.', 2180, 2320, 2180);
    sample(2180, 2400, false, true);
    replay.flush();
    expect(save).toHaveBeenCalledTimes(1);
    const [commit] = save.mock.lastCall!;
    expect(commit).toMatchObject({
      messageId: student.messageId,
      userTranscript: 'What if the list is empty?',
      replies: [
        { messageId: acknowledgement.messageId, text: 'Mm-hmm.' },
        { text: 'Return zero.' },
      ],
    });
    expect(commit.replies[1].messageId).not.toBe(acknowledgement.messageId);
  },
);

it('keeps an earlier reply prefix and the opening word of a genuine spoken interruption', () => {
  const { replay, caption, sample, save, visible } = conversation();
  sample(0, 280, true, false);
  caption('input', 'Where should I start?', 0, 280, 300);
  sample(300, 780, false, false);
  caption('output', 'First', 780, 1020, 790);
  sample(800, 1100, false, true);
  caption('output', ' gather the data.', 1020, 1700, 1060);
  expect(replay.observeLearner(1120, true)).toBe(true);
  replay.interrupt();
  sample(1120, 1500, true, true, false);
  caption('input', 'Wait,', 1100, 1320, 1450);
  caption('input', ' which data?', 1320, 1500, 1520);
  sample(1520, 1740, false, false);
  replay.interruptedAudioDrained(1740);
  caption('output', 'Use the original list.', 1800, 1980, 1780);
  sample(1800, 2080, false, true);
  const [first, prefix, second, answer] = visible.values();
  expect([first.text, prefix.text, second.text, answer.text]).toEqual([
    'Where should I start?',
    'First',
    'Wait, which data?',
    'Use the original list.',
  ]);
  replay.flush();
  expect(
    save.mock.calls.map(([commit]) => ({
      student: commit.userTranscript,
      replies: commit.replies.map(({ text }: { text: string }) => text),
      interrupted: commit.interrupted,
    })),
  ).toEqual([
    { student: 'Where should I start?', replies: ['First'], interrupted: true },
    {
      student: 'Wait, which data?',
      replies: ['Use the original list.'],
      interrupted: false,
    },
  ]);
});

it('does not count unavailable samples as silence or unseen teacher captions as playback', () => {
  const { replay, caption, sample, save, visible } = conversation();
  sample(0, 280, true, false);
  caption('input', 'What if', 0, 280, 300);
  const [first] = visible.values();
  sample(300, 1900, undefined, true, false);
  caption('output', 'This never played.', 500, 700, 700);
  sample(1920, 2000, false, true, false);
  sample(2040, 2300, true, false);
  caption('input', ' I repeat?', 2040, 2300, 2330);
  replay.flush();
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.lastCall?.[0]).toMatchObject({
    messageId: first.messageId,
    userTranscript: 'What if I repeat?',
    replies: [],
  });
});

it('keeps distinct repeats and ignores old event IDs even after progressively saving', () => {
  const { replay, caption, sample, save, visible } = conversation();
  replay.typed('Repeat please.', 0);
  caption('output', 'Ready.', 100, 250, 90, 'one');
  sample(100, 300, undefined, true);
  sample(320, 1080, undefined, false);
  caption('output', 'Ready.', 1140, 1300, 1130, 'two');
  sample(1140, 1320, undefined, true);
  sample(1340, 2080, undefined, false);
  replay.typed('Again please.', 2100);
  expect(save).toHaveBeenCalledTimes(1);
  const [{ replies }] = save.mock.lastCall!;
  expect(replies.map(({ text }: { text: string }) => text)).toEqual([
    'Ready.',
    'Ready.',
  ]);
  expect(replies[0].messageId).not.toBe(replies[1].messageId);
  caption('output', 'Ready.', 2220, 2300, 2190, 'one');
  sample(2220, 2360, undefined, true);
  expect([...visible.values()].map(({ text }) => text)).toEqual([
    'Repeat please.',
    'Ready.',
    'Ready.',
    'Again please.',
  ]);
  replay.flush();
  expect(save.mock.lastCall?.[0]).toMatchObject({
    userTranscript: 'Again please.',
    replies: [],
  });
});

it('shows the earlier word first when playback captions briefly overtake each other', () => {
  const { replay, caption, sample, visible, save } = conversation();
  replay.typed('Count to two.', 0);
  sample(200, 300, undefined, true);
  caption('output', ' two', 200, 280, 300);
  caption('output', 'One', 100, 200, 390);
  sample(320, 540, undefined, true);
  replay.flush();
  expect([...visible.values()].map(({ text }) => text)).toEqual([
    'Count to two.',
    'One two',
  ]);
  expect(save.mock.lastCall?.[0].playedAnswerTranscript).toBe('One two');
});
it('resumes at the first storage index when only background noise preceded pause', () => {
  const { sample, replay, save } = conversation();
  sample(0, 300, true, false);
  replay.flush(320);
  replay.typed('Question', 500);
  replay.flush();
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ turnIndex: 1, userTranscript: 'Question' }),
  );
});
