import { EXPECTED_MODEL_CATALOGS } from '../../shared/telemetry/model-catalog.fixture';
import { describe, it, expect } from 'vitest';
import type { ChatEvent } from '../../shared/chat';
import { exactModel, effortLevel, EXACT_MODELS } from '../../shared/telemetry/model-values';
import { ATTR, TELEMETRY_SCHEMA_VERSION, getAttributeSpec } from '../../shared/telemetry/attributes';
import { sanitizeAttribute } from './redaction';
import { TurnModel } from './turn-model';

describe('bounded turn model evidence', () => {
  it('covers every reviewed provider catalog fixture without admitting unknown ids', () => {
    for (const ids of Object.values(EXPECTED_MODEL_CATALOGS)) {
      for (const id of ids) expect(exactModel(id), id).not.toBe('other');
    }
    for (const alias of ['best', 'fable', 'opusplan']) expect(exactModel(alias)).toBe(alias);
    expect(exactModel('gemini-4-private-high')).toBe('other');
  });
  it('canonicalizes catalog ids without admitting custom strings', () => {
    expect(exactModel('claude-opus-5-5[1m]')).toBe('claude-opus-5.5');
    for (const id of EXACT_MODELS) expect(exactModel(id)).toBe(id);
    for (const raw of ['private@example.com', '/private/model', 'gpt-6.1-sol-private', 'claude-opus-99-99']) expect(exactModel(raw)).toBe('other');
    expect(effortLevel('high')).toBe('high');
    expect(effortLevel(null)).toBe('none');
    expect(effortLevel('private')).toBe('other');
  });
  it('registers and redacts new attributes and versions the metric expansion', () => {
    expect(TELEMETRY_SCHEMA_VERSION).toBe(2);
    for (const attr of [ATTR.modelExact('opus'), ATTR.turnEffort('high'), ATTR.contextTokens(123), ATTR.contextLimit(456)]) {
      expect(getAttributeSpec(attr.key)).toBeDefined();
      expect(sanitizeAttribute(attr.key, attr.value, s => s)).toBe(attr.value);
    }
    expect(sanitizeAttribute('clubhouse.model.exact', 'secret', s => s)).toBe('other');
    expect(sanitizeAttribute('clubhouse.turn.effort', 'secret', s => s)).toBe('other');
    expect(sanitizeAttribute('clubhouse.turn.context_tokens', NaN, s => s)).toBeUndefined();
  });
  it('tracks actual model and effort, context counts and limits, clearing stale context', () => {
    const state = new TurnModel();
    const fold = (type: string, data: unknown) => state.fold({ type, data } as ChatEvent);
    fold('session_started', { provider: 'codex-cli', model: 'gpt-6-luna' });
    fold('model_changed', { modelId: 'gpt-6.1-sol', effort: 'xhigh' });
    fold('usage', { scope: 'turn', context: { used: 1200, size: 200000 } });
    const bag = () => Object.fromEntries(state.attributes().map(a => [a.key, a.value]));
    expect(bag()).toMatchObject({ 'clubhouse.model.exact': 'gpt-6.1-sol', 'clubhouse.turn.effort': 'xhigh', 'clubhouse.turn.context_tokens': 1200, 'clubhouse.turn.context_limit': 200000 });
    expect(state.dimensions().some(a => a.key.includes('context'))).toBe(false);
    fold('turn_started', {});
    expect(bag()['clubhouse.turn.context_tokens']).toBeUndefined();
    fold('model_changed', { modelId: 'CUSTOM', effort: 'CUSTOM' });
    expect(bag()['clubhouse.model.exact']).toBe('other');
    expect(bag()['clubhouse.turn.context_limit']).toBeUndefined();
  });
});
