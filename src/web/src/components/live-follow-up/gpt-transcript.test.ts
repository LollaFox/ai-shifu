import { GptTranscript } from './gpt-transcript';

function conversation() {
  const show = jest.fn();
  const save = jest.fn();
  const transcript = new GptTranscript(show, save);
  const caption = (
    role: 'input' | 'output',
    delta: string,
    start_ms: number,
    arrival: number,
    end_ms = start_ms + 200,
  ) =>
    transcript.caption(
      {
        type:
          role === 'input'
            ? 'session.input_transcript.delta'
            : 'session.output_transcript.delta',
        delta,
        start_ms,
        end_ms,
      },
      arrival,
    );
  return { transcript, show, save, caption };
}

// The counting probe's microphone clip ends 2.132 seconds into the call,
// before the teacher is audible. Its final caption can arrive much later.
const countingClipEnd = 2132;

describe('GPT spoken transcript', () => {
  it.each([0, 1000])(
    'keeps the delayed first reply with %i ms of extra local playback delay',
    delay => {
      const { transcript, show, save, caption } = conversation();
      caption('input', 'What is two plus three?', 600, 1406, 1200);
      transcript.sample(2660 + delay, true, 85);
      transcript.sample(3252 + delay, true, 85);
      transcript.sample(3300 + delay, false, 85);
      caption('output', 'Five.', 1400, 3400 + delay);
      expect(show.mock.lastCall?.[0].playedAnswerTranscript).toBe('Five.');
      caption('output', ' Never played.', 2500, 3750 + delay);
      expect(show.mock.lastCall?.[0].playedAnswerTranscript).toBe('Five.');
      transcript.flush(4700 + delay);
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          userTranscript: 'What is two plus three?',
          playedAnswerTranscript: 'Five.',
        }),
      );
    },
  );

  it.each([
    [0, 1, 2, 3],
    [3, 0, 1, 2],
  ])('aligns the first reply when caption %i arrives first', (...order) => {
    const { transcript, save, caption } = conversation();
    caption('input', 'Count to four', 600, 1245);
    transcript.sample(2660, true, 85);
    transcript.sample(3500, true, 85);
    transcript.sample(3520, false, 85);
    const words = ['One', ' two', ' three', ' four'];
    order.forEach((word, i) =>
      caption('output', words[word], 1400 + word * 200, 3600 + i * 20),
    );
    transcript.flush(4000);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ playedAnswerTranscript: 'One two three four' }),
    );
  });

  it('revisits out-of-order words as the first audible interval grows', () => {
    const { transcript, show, save, caption } = conversation();
    caption('input', 'Count to four', 600, 1245);
    transcript.sample(2660, true, 85);
    transcript.sample(2980, true, 85);
    caption('output', ' four', 2000, 2980);
    caption('output', 'One', 1400, 3000);
    caption('output', ' two', 1600, 3020);
    caption('output', ' three', 1800, 3040);
    transcript.sample(3500, true, 85);
    expect(show.mock.lastCall?.[0].playedAnswerTranscript).toBe(
      'One two three four',
    );
    transcript.flush(3520);
    expect(save.mock.lastCall?.[0].playedAnswerTranscript).toBe(
      'One two three four',
    );
  });

  it('keeps the displayed reply when a stale caption arrives after playback', () => {
    const { transcript, show, save, caption } = conversation();
    caption('input', 'How?', 0, 250);
    caption('output', 'Here.', 1800, 2700);
    transcript.sample(2900, true, 85);
    transcript.sample(3300, true, 85);
    transcript.sample(3320, false, 85);
    const reply = expect.objectContaining({
      userTranscript: 'How?',
      playedAnswerTranscript: 'Here.',
    });
    expect(show.mock.lastCall?.[0]).toEqual(reply);
    caption('output', 'Unheard.', 1200, 3450);
    transcript.flush(3500);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(reply);
    expect(show.mock.lastCall?.[0]).toEqual(reply);
  });

  it.each([
    [3100, 3450, 2900],
    [3100, 3250, 2900],
    [3400, 3450, 2900],
    [3100, 3850, 2900],
    [2230, 2580, 2030],
  ])(
    'recovers the reply for captions at %i and %i ms with playback starting at %i ms',
    (staleAt, replyAt, playbackAt) => {
      const { transcript, show, save, caption } = conversation();
      caption('input', 'How?', 0, 250);
      transcript.sample(playbackAt, true, 85);
      const quietAt = playbackAt + 420;
      const stale = () => caption('output', 'Unheard.', 1200, staleAt);
      const heard = () => caption('output', 'Here.', 1800, replyAt);
      if (staleAt < quietAt) stale();
      if (replyAt < quietAt) heard();
      transcript.sample(playbackAt + 400, true, 85);
      transcript.sample(quietAt, false, 85);
      if (staleAt >= quietAt) stale();
      if (replyAt >= quietAt) heard();
      transcript.flush(4000);
      const reply = expect.objectContaining({
        userTranscript: 'How?',
        playedAnswerTranscript: 'Here.',
      });
      expect(save).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledWith(reply);
      expect(show.mock.lastCall?.[0]).toEqual(reply);
    },
  );

  it.each(['before', 'after'])(
    'matches words to separate audible intervals when captions arrive %s the second interval',
    timing => {
      const { transcript, show, save, caption } = conversation();
      caption('input', 'Count to two', 0, 250);
      transcript.sample(2900, true, 85);
      if (timing === 'before') caption('output', 'One', 1200, 3100);
      transcript.sample(3300, true, 85);
      transcript.sample(3320, false, 85);
      if (timing === 'before') caption('output', ' two', 1800, 3450);
      transcript.sample(3500, true, 85);
      transcript.sample(3750, true, 85);
      transcript.sample(3770, false, 85);
      if (timing === 'after') {
        caption('output', ' two', 1800, 3800);
        caption('output', 'One', 1200, 3850);
      }
      expect(show.mock.lastCall?.[0].playedAnswerTranscript).toBe('One two');
      transcript.flush(4000);
      expect(save.mock.lastCall?.[0].playedAnswerTranscript).toBe('One two');
    },
  );

  it('keeps only the first of two contiguous reordered words at an interruption', () => {
    const { transcript, save, caption } = conversation();
    caption('input', 'Count to two', 0, 250);
    transcript.sample(2660, true, 85);
    caption('output', ' two', 1600, 2850);
    transcript.sample(2870, true, 85);
    transcript.interrupt(2890);
    caption('output', 'One', 1400, 2900);
    transcript.flush(3100);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        playedAnswerTranscript: 'One',
        interrupted: true,
      }),
    );
  });

  it('keeps the interrupted reply when a late caption arrives after the cut', () => {
    const { transcript, save, caption } = conversation();
    caption('input', 'How?', 0, 250);
    transcript.sample(2900, true, 85);
    caption('output', 'Here.', 1200, 3100);
    transcript.sample(3300, true, 85);
    transcript.interrupt(3320);
    caption('output', 'Unheard.', 1800, 3450);
    transcript.flush(3500);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        playedAnswerTranscript: 'Here.',
        interrupted: true,
      }),
    );
  });

  it('does not stretch a stale caption to the first audible reply', () => {
    const { transcript, save, caption } = conversation();
    caption('input', 'How?', 0, 250);
    caption('output', 'Unheard.', 200, 500);
    transcript.sample(2900, true, 85);
    transcript.sample(3300, true, 85);
    caption('output', 'Here.', 1800, 3450);
    transcript.flush(3500);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ playedAnswerTranscript: 'Here.' }),
    );
  });

  it.each([
    [2600, 2800, 3400],
    [3300, 3400, 3400],
    [2600, 2800, 3300],
    [3230, 3430, 3430],
  ])(
    'keeps a late word at %i–%i ms before the next question at %i ms',
    (wordStart, wordEnd, nextStart) => {
      const { transcript, save, caption } = conversation();
      transcript.sample(600, false, 85, true);
      caption('input', 'Count to six', 600, 1245);
      transcript.sample(countingClipEnd, false, 85, true);
      transcript.sample(3218, true, 85);
      transcript.sample(3400, true, 85);
      transcript.interrupt(3420);
      transcript.sample(3420, false, 85, true);
      transcript.sample(3810, false, 85, true);
      caption('output', 'Sure.', 2200, 3850);
      caption('input', ' slowly?', wordStart, 3980, wordEnd);
      caption('input', 'What now?', nextStart, 4300, 3800);
      transcript.flush(4500);
      expect(
        save.mock.calls.map(([t]) => [
          t.userTranscript,
          t.playedAnswerTranscript,
          t.interrupted,
        ]),
      ).toEqual([
        ['Count to six slowly?', 'Sure.', true],
        ['What now?', '', false],
      ]);
    },
  );

  it.each([2400, 3150])(
    'keeps a trailing word at %i ms with its question when the mic is hearing the next one',
    trailingStart => {
      const { transcript, save, caption } = conversation();
      transcript.sample(600, false, 85, true);
      caption('input', 'Count to six', 600, 1245);
      transcript.sample(countingClipEnd, false, 85, true);
      caption('output', 'Sure.', 2200, 3004);
      transcript.sample(3218, true, 85);
      transcript.sample(3500, true, 85);
      transcript.sample(3550, false, 85);
      transcript.sample(3900, false, 85, true);
      transcript.sample(4150, false, 85, true);
      // Even a caption whose interval overlaps playback describes the old
      // utterance if there was no learner speech again until 3900 ms.
      caption('input', ' slowly?', trailingStart, 4250);
      caption('input', 'Next question?', 3900, 4820);
      transcript.flush(5000);
      expect(
        save.mock.calls.map(([t]) => [
          t.userTranscript,
          t.playedAnswerTranscript,
        ]),
      ).toEqual([
        ['Count to six slowly?', 'Sure.'],
        ['Next question?', ''],
      ]);
    },
  );

  it('splits continuous learner speech at a teacher acknowledgment heard mid-question', () => {
    const { transcript, save, caption } = conversation();
    transcript.sample(600, false, 85, true);
    caption('input', 'What happens if…', 600, 1406, 2800);
    caption('output', 'Mm-hmm.', 1400, 2309);
    transcript.sample(2660, true, 85, true);
    transcript.sample(3252, true, 85, true);
    caption('input', '…the list is empty?', 2800, 3400, 3200);
    transcript.flush(3500);
    expect(
      save.mock.calls.map(([t]) => [
        t.userTranscript,
        t.playedAnswerTranscript,
      ]),
    ).toEqual([
      ['What happens if…', 'Mm-hmm.'],
      ['…the list is empty?', ''],
    ]);
  });

  it('aligns delayed WebRTC playback with the provider clock without splitting the end of the question', () => {
    const { transcript, save, caption } = conversation();
    // Relative timings from the short arithmetic voice probe.
    caption('input', 'What is', 600, 1406);
    caption('input', ' 2', 800, 1568);
    caption('input', ' plus ', 1200, 2120);
    caption('output', 'Five', 1400, 2309);
    caption('input', '3', 1600, 2517);
    transcript.sample(2660, true, 85);
    caption('input', '?', 1800, 2708);
    caption('output', '.', 1800, 2711);
    transcript.sample(3252, true, 85);
    transcript.flush(3300);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        userTranscript: 'What is 2 plus 3?',
        playedAnswerTranscript: 'Five.',
      }),
    );
  });

  it('keeps a trailing learner word and a slowly spoken count in one exchange across quiet gaps', () => {
    const { transcript, save, caption } = conversation();
    transcript.sample(600, false, 85, true);
    caption('input', 'Count from one to six', 600, 1245);
    transcript.sample(countingClipEnd, false, 85, true);
    caption('output', 'Sure,', 2200, 3004);
    transcript.sample(3218, true, 85);
    caption('input', ' slowly?', 2400, 3235);
    transcript.sample(3400, true, 85);
    const words = [' one', ' two', ' three', ' four', ' five', ' six'];
    for (const [index, word] of words.entries()) {
      const start = 2600 + index * 600;
      caption('output', word, start, start + 800);
      transcript.sample(start + 900, false, 85);
      transcript.sample(start + 1290, true, 85);
      transcript.sample(start + 1440, true, 85);
    }
    transcript.flush(7200);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        userTranscript: 'Count from one to six slowly?',
        playedAnswerTranscript: 'Sure, one two three four five six',
      }),
    );
  });

  it.each(['before', 'after'])(
    'never credits a long caption received %s an interruption for a single audible frame',
    timing => {
      const save = jest.fn();
      const transcript = new GptTranscript(jest.fn(), save);
      transcript.caption({
        type: 'session.input_transcript.delta',
        delta: 'What next?',
        start_ms: 0,
        end_ms: 90,
      });
      const answer = () =>
        transcript.caption({
          type: 'session.output_transcript.delta',
          delta: 'This whole sentence was never played.',
          start_ms: 100,
          end_ms: 1400,
        });
      if (timing === 'before') answer();
      transcript.sample(115, true, 20);
      transcript.interrupt(125);
      if (timing === 'after') answer();
      transcript.flush(130);
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          playedAnswerTranscript: '',
          interrupted: true,
          userTranscript: 'What next?',
        }),
      );
      expect(transcript.exchanged).toBe(false);
    },
  );

  it('keeps only the complete word prefix at the played cutoff', () => {
    const save = jest.fn();
    const transcript = new GptTranscript(jest.fn(), save);
    transcript.caption({
      type: 'session.input_transcript.delta',
      delta: 'How?',
      start_ms: 0,
      end_ms: 50,
    });
    transcript.caption({
      type: 'session.output_transcript.delta',
      delta: 'First step. Second step.',
      start_ms: 100,
      end_ms: 1100,
    });
    transcript.sample(105, true, 20);
    transcript.sample(615, true, 20);
    transcript.interrupt(620);
    transcript.flush(1100);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        playedAnswerTranscript: 'First step.',
        interrupted: true,
      }),
    );
    expect(transcript.exchanged).toBe(true);
  });
});
