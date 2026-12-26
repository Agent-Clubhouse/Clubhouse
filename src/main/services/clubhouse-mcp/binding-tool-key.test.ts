import { describe, expect, it, vi } from 'vitest';
import {
  BindingToolKeyNamespace,
  buildToolKey,
  initializeBindingToolKey,
  sanitizeId,
  shortHash,
} from './binding-tool-key';
import type { McpBinding } from './types';

// Fixed bytes make the full base-36 process identifier, including padding, observable.
vi.mock('crypto', async original => ({
  ...await original<typeof import('crypto')>(),
  randomBytes: (size: number) => Buffer.alloc(size, 1),
}));

function binding(overrides: Partial<McpBinding> = {}): McpBinding {
  return {
    agentId: 'caller', targetKind: 'agent', targetId: 'T-7',
    projectName: 'A/B App', targetName: 'R.2', label: 'Backup name',
    ...overrides,
  };
}

describe('display keys', () => {
  it('replaces each non-ASCII or punctuation code unit and preserves case and digits', () => {
    expect(sanitizeId('Ab9-é.#')).toBe('Ab9____');
  });

  it('formats unsigned FNV-1a over UTF-16 code units as four base-36 digits', () => {
    expect(shortHash('hello')).toBe('m3bi');
    expect(shortHash('A🙂')).toBe('17s5');
    expect(shortHash('id-63380')).toBe('0mx5'); // FNV-1a 0x7409 needs a leading zero.
  });

  it.each([
    ['agent', 'A_B_App_R_2_1oa0'],
    ['group-project', 'R_2_1oa0'],
  ] as const)('formats an unbound %s', (targetKind, expected) => {
    expect(buildToolKey(binding({ targetKind }))).toBe(expected);
  });
});

describe('binding identities', () => {
  const incarnation = 'a'.repeat(25);

  it.each([
    ['agent', 'Back up', 'project_Back_up_1oa0', 'pro_B'],
    ['agent', '', 'project_T_7_1oa0', 'pro_T'],
    ['group-project', 'Back up', 'Back_up_1oa0', 'Back_'],
    ['group-project', '', 'T_7_1oa0', 'T_7'],
  ] as const)('uses the label or ID for an unnamed %s with label "%s"', (targetKind, label, display, prefix) => {
    const wire = binding({ targetKind, label, targetName: '', projectName: '' });
    expect(buildToolKey(wire)).toBe(display);
    const keys = new BindingToolKeyNamespace(incarnation);
    keys.initialize(wire);
    expect(keys.get(wire)).toBe(`${prefix}_${incarnation}_1`);
  });

  it('publishes a stable process key for the original binding only', () => {
    const agent = binding();
    initializeBindingToolKey(agent);
    const key = 'A_B_R_0250za67mbtgh1tvq6ktn8q2p_1';
    expect(buildToolKey(agent)).toBe(key);
    agent.targetName = 'Renamed';
    initializeBindingToolKey(agent);
    expect(buildToolKey(agent)).toBe(key);
    expect(buildToolKey({ ...agent })).toBe('A_B_App_Renamed_1oa0');
  });

  it('skips unmanaged targets without consuming generations and distinguishes identical wires', () => {
    const keys = new BindingToolKeyNamespace(incarnation);
    for (const targetKind of ['terminal', 'browser', 'plugin'] as const) {
      const widget = binding({ targetKind });
      keys.initialize(widget);
      expect(keys.get(widget)).toBeUndefined();
      expect(buildToolKey(widget)).toBe('T_7');
    }
    const group = binding({ targetKind: 'group-project', targetName: 'My group' });
    const copy = { ...group };
    keys.initialize(group);
    keys.initialize(copy);
    expect(keys.get(group)).toBe(`My_gr_${incarnation}_1`);
    expect(keys.get(copy)).toBe(`My_gr_${incarnation}_2`);
  });

  it('keeps all identity bits in the last 33-character key and refuses reuse', () => {
    const keys = new BindingToolKeyNamespace(incarnation, 0xffff_fffe);
    const last = binding();
    keys.initialize(last);
    expect(keys.get(last)).toBe(`${incarnation}_1z141z3`);
    keys.initialize(last);
    const next = binding();
    expect(() => keys.initialize(next)).toThrow('MCP binding tool identity exhausted');
    expect(keys.get(next)).toBeUndefined();
  });
});
