import { GptTranscript } from './gpt-transcript';

describe('GPT spoken transcript', () => {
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
