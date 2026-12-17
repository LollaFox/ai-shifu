import { TextEncoder, TextDecoder } from 'node:util';
Object.assign(globalThis, { TextEncoder, TextDecoder });
import { buildGptUpdate } from './gpt-typed-question';

it('sends exactly 500 formatted tokens and replaces at 501', async () => {
  // o200k_base encodes each of these words as one token and the wrapper as nine.
  const question = ' apple'.repeat(491).trim();
  const update = await buildGptUpdate('question', question);
  expect(JSON.parse(update!)).toEqual({
    type: 'session.thinking.append',
    event_id: 'question',
    delegation_id: null,
    content: 'The student typed "' + question + '". Reply aloud now.',
  });
  expect(await buildGptUpdate('long', question + ' apple')).toBeNull();
});

it('includes the escaped multilingual text in the same measured string', async () => {
  const question = '你好\n"\\🙂<|endoftext|>';
  const parsed = JSON.parse((await buildGptUpdate('first', question))!);
  expect(parsed.content).toEqual(
    'The student typed "你好\\n\\"\\\\🙂<|endoftext|>". Reply aloud now.',
  );
  expect(await buildGptUpdate('next', question.repeat(80))).toBeNull();
});
