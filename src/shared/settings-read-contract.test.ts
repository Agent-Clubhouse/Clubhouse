import { describe, expect, it } from 'vitest';
import { isSettingsReadSemantics, isSettingsReadV1, type SettingsReadV1 } from './settings-read-contract';

const response = (): SettingsReadV1 => ({ schema_version: 1, total: 1, targets: [{ target: 'agent', id: 'a', settings: {
  'agent.cli.model': { effective: 'default', source: 'default', semantics: { kind: 'configured-choice', provider_facts: 'not-reported', resolution: 'provider-default-unresolved' } },
} }] });

describe('versioned Settings read contract', () => {
  it('labels recorded Context/Effort facts as reported without claiming enforcement or resolving defaults', () => {
    expect(isSettingsReadV1({ schema_version: 1, total: 1, targets: [{ target: 'agent', id: 'a', settings: {
      'agent.cli.context_window': { source: 'default', effective: {
        next_start: { value: null, state: 'provider-default-unresolved' },
        running: { state: 'provider-reported', reported_tokens: 200000, requested: null, activation: 'not confirmed' },
      }, semantics: { kind: 'configured-choice', provider_facts: 'reported' } },
    } }] })).toBe(true);
    for (const kind of ['unavailable', 'uncertain', 'recorded-registration', 'unclassified']) {
      expect(isSettingsReadSemantics({ kind, provider_facts: 'reported' })).toBe(false);
    }
    const unrelated = response();
    unrelated.targets[0].settings!['agent.cli.model'].semantics.provider_facts = 'reported';
    expect(isSettingsReadV1(unrelated)).toBe(false);
  });
  it('accepts truthful annotations, including unavailable/unclassified facts, and target errors', () => {
    expect(isSettingsReadV1(response())).toBe(true);
    for (const kind of ['configured-choice', 'recorded-registration', 'next-start-resolution', 'uncertain', 'unavailable', 'inapplicable', 'unclassified']) expect(isSettingsReadSemantics({ kind, provider_facts: 'not-reported' })).toBe(true);
    expect(isSettingsReadV1({ schema_version: 1, total: 1, targets: [{ error: 'unreadable' }] })).toBe(true);
  });
  it('refuses unknown/legacy/malformed payloads and claims of provider enforcement', () => {
    expect(isSettingsReadV1({ targets: [], total: 0 })).toBe(false);
    expect(isSettingsReadV1({ ...response(), schema_version: 2 })).toBe(false);
    expect(isSettingsReadV1({ ...response(), extra: 'unreviewed' })).toBe(false);
    expect(isSettingsReadV1({ ...response(), targets: Array(26).fill(response().targets[0]) })).toBe(false);
    expect(isSettingsReadSemantics({ kind: 'recorded-registration', provider_facts: 'enforced' })).toBe(false);
    expect(isSettingsReadSemantics({ kind: 'uncertain', provider_facts: 'not-reported', resolution: 'provider-default-unresolved' })).toBe(false);
    expect(isSettingsReadV1({ schema_version: 1, total: 1, targets: [{ target: 'agent', settings: { 'agent.cli.model': { effective: 'x', source: 'agent' } } }] })).toBe(false);
  });
  it('enforces detail-only stored values and identity detail', () => {
    const value = response();
    value.targets[0].settings!['agent.cli.model'].stored = 'saved';
    expect(isSettingsReadV1(value, false)).toBe(false);
    expect(isSettingsReadV1(value, true)).toBe(true);
    delete value.targets[0].settings!['agent.cli.model'].stored;
    value.targets[0].name = 'detail';
    expect(isSettingsReadV1(value, false)).toBe(false);
  });
});

it('accepts null idle values with existing unavailable/uncertain/inapplicable states and no wire extension', () => {
  for (const kind of ['unavailable', 'uncertain', 'inapplicable'] as const) {
    expect(isSettingsReadV1({ schema_version: 1, total: 1, targets: [{ target: 'agent', id: 'a', settings: {
      'agent.idle.idle_sleep': { effective: null, source: 'uncertain', semantics: { kind, provider_facts: 'not-reported' } },
    } }] })).toBe(true);
  }
});

it('describes an unset project source-control choice as configured null without a wire extension', () => {
  expect(isSettingsReadV1({ schema_version: 1, total: 1, targets: [{ target: 'project', id: 'p', settings: {
    'project.defaults.source_control_provider': { effective: null, source: 'default', semantics: { kind: 'configured-choice', provider_facts: 'not-reported' } },
  } }] })).toBe(true);
});

it('represents configured MCP lists and unknown MCP evidence with existing wire fields and kinds', () => {
  for (const effective of [[], ['configured'], null]) expect(isSettingsReadV1({ schema_version: 1, total: 1, targets: [{ target: 'agent', id: 'a', settings: {
    'agent.mcp.mcp_ids': { effective, source: effective === null ? 'uncertain' : 'agent', semantics: { kind: effective === null ? 'uncertain' : 'configured-choice', provider_facts: 'not-reported' } },
  } }] })).toBe(true);
});

it('uses existing wire fields for known and uncertain configured helper caps', () => {
  for (const effective of [1, 20, 100, null]) expect(isSettingsReadV1({ schema_version: 1, total: 1, targets: [{ target: 'app', settings: {
    'app.defaults.global_helper_cap': { effective, source: effective === null ? 'uncertain' : 'app', semantics: { kind: effective === null ? 'uncertain' : 'configured-choice', provider_facts: 'not-reported' } },
  } }] })).toBe(true);
});
