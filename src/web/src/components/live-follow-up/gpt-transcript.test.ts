import { GptTranscript } from './gpt-transcript';

describe('GPT spoken transcript', () => {
  it('aligns delayed WebRTC playback with the provider clock without splitting the end of the question', () => {
    const save = jest.fn();
    const transcript = new GptTranscript(jest.fn(), save);
    const caption = (
      role: 'input' | 'output',
      start: number,
      received: number,
      delta: string,
    ) =>
      transcript.caption(
        {
          type:
            role === 'input'
              ? 'session.input_transcript.delta'
              : 'session.output_transcript.delta',
          start_ms: start,
          end_ms: start + 200,
          delta,
        },
        received,
      );
    // Relative timings from the short arithmetic voice probe.
    caption('input', 600, 1406, 'What is');
    caption('input', 800, 1568, ' 2');
    caption('input', 1200, 2120, ' plus ');
    caption('output', 1400, 2309, 'Five');
    caption('input', 1600, 2517, '3');
    transcript.sample(2660, true, 85);
    caption('input', 1800, 2708, '?');
    caption('output', 1800, 2711, '.');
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
    const save = jest.fn();
    const transcript = new GptTranscript(jest.fn(), save);
    const input = (delta: string, start_ms: number, arrival: number) =>
      transcript.caption(
        {
          type: 'session.input_transcript.delta',
          delta,
          start_ms,
          end_ms: start_ms + 200,
        },
        arrival,
        2132,
      );
    const answer = (delta: string, start_ms: number, arrival: number) =>
      transcript.caption(
        {
          type: 'session.output_transcript.delta',
          delta,
          start_ms,
          end_ms: start_ms + 200,
        },
        arrival,
      );
    input('Count from one to six', 600, 1245);
    answer('Sure,', 2200, 3004);
    transcript.sample(3218, true, 85);
    input(' slowly?', 2400, 3235);
    transcript.sample(3400, true, 85);
    const words = [' one', ' two', ' three', ' four', ' five', ' six'];
    for (const [index, word] of words.entries()) {
      const start = 2600 + index * 600;
      answer(word, start, start + 800);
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
