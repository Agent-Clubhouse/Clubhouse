import { describe, expect, it } from 'vitest';
import { compactResult, errorResult, jsonResult, textResult } from './tool-result';

describe('tool answers', () => {
  it('say isError only when they are one', () => {
    expect(textResult('Done')).toStrictEqual({ content: [{ type: 'text', text: 'Done' }] });
    expect(errorResult('No')).toStrictEqual({ content: [{ type: 'text', text: 'No' }], isError: true });
    expect(textResult('No', true)).toStrictEqual(errorResult('No'));
  });

  it('write a value as JSON, indented or on one line', () => {
    expect(jsonResult({ a: [1] })).toStrictEqual(textResult('{\n  "a": [\n    1\n  ]\n}'));
    expect(compactResult({ a: [1] }, true)).toStrictEqual(errorResult('{"a":[1]}'));
  });
});
