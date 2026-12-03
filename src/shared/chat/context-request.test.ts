import { describe, it, expect } from 'vitest';
import { contextRequestState, isContextRequest } from './context-request';
const request = { provider: 'copilot-cli' as const, operation: 'resume' as const, model: 'm', configuredModel: 'm', tier: 'long_context' };
describe('Context request evidence', () => {
  it('never infers activation from a matching named request', () => {
    expect(contextRequestState('long_context', 'm', 'm', request)).toBe('not confirmed');
    expect(contextRequestState('standard', 'm', 'm', request)).toBe('waiting');
  });
  it('does not compare a different model or an earlier run', () => {
    expect(contextRequestState('standard', 'other', 'm', request)).toBe('not confirmed');
    expect(contextRequestState('standard', 'm', 'other', request)).toBe('not confirmed');
    expect(contextRequestState('long_context', 'm', 'm', null)).toBe('not confirmed');
  });
  it('accepts closed requests and refuses malformed metadata', () => {
    expect(isContextRequest(request)).toBe(true);
    expect(isContextRequest({ ...request, tier: 'bad\nvalue' })).toBe(false);
    expect(isContextRequest({ ...request, tokenLimit: 200000 })).toBe(false);
    expect(isContextRequest({ ...request, configuredModel: undefined })).toBe(false);
  });
});
