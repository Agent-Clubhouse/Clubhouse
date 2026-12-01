import { expect, it } from 'vitest';
import { AGENT_INSTRUCTIONS_LIMITS, isAgentInstructionsText } from './remote-agent-instructions';

it('accepts the complete UTF8 byte boundary and refuses a larger multibyte string without truncation', () => {
  expect(isAgentInstructionsText('🙂'.repeat(8192))).toBe(true);
  expect(isAgentInstructionsText('🙂'.repeat(8193))).toBe(false);
  expect(isAgentInstructionsText('x'.repeat(AGENT_INSTRUCTIONS_LIMITS.textBytes))).toBe(true);
  expect(isAgentInstructionsText('x'.repeat(AGENT_INSTRUCTIONS_LIMITS.textBytes + 1))).toBe(false);
});
it('preserves valid BOM and replacement characters but refuses lossy unpaired surrogates', () => {
  expect(isAgentInstructionsText('\uFEFFCustom text\n\uFFFD')).toBe(true);
  expect(isAgentInstructionsText('\uD800')).toBe(false);
  expect(isAgentInstructionsText('\uDC00')).toBe(false);
});
it('keeps the full-text predicate narrow without coercing objects or prefixes', () => {
  expect(isAgentInstructionsText('')).toBe(true);
  expect(isAgentInstructionsText({ text: 'partial', truncated: true })).toBe(false);
  expect(isAgentInstructionsText(null)).toBe(false);
});
