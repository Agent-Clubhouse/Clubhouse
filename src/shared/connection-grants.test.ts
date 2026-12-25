import { describe, expect, it } from 'vitest';
import {
  AUTOMATIC_CONNECTION_SWITCHES, CONNECTION_SWITCHES, CONNECTION_TOOLS, NEW_CONNECTION_DISABLED_TOOLS, NEW_CONNECTION_ENABLED_TOOLS,
  NEW_CONNECTION_SWITCHES, WAKE_TOOL, activeAgentLinks, directionKey, localDirectionTools, localToolsFromAllow, localWakeOn,
  networkDirectionTools, normalizeConnectionDirection,
} from './connection-grants';

const A = { agentId: 'a' };
const B = { agentId: 'b' };

describe('wake on a direction (#3215)', () => {
  it('is off with no entry, with an entry saved before the switch, and when turned off', () => {
    expect(localWakeOn(undefined)).toBe(false);
    expect(localWakeOn(undefined, [WAKE_TOOL])).toBe(true);
    expect(localWakeOn(undefined, ['send_message'])).toBe(false);
    expect(localWakeOn({ disabledTools: [] })).toBe(false);
    expect(localWakeOn({ disabledTools: [] }, [WAKE_TOOL])).toBe(false);
    expect(localWakeOn({ disabledTools: [WAKE_TOOL], enabledTools: [WAKE_TOOL] })).toBe(false);
    expect(localWakeOn({ disabledTools: [], enabledTools: [WAKE_TOOL] })).toBe(true);
  });

  it('is the last switch, labeled as across machines', () => {
    expect(CONNECTION_SWITCHES.at(-1)).toEqual({ tool: 'wake_agent', action: 'agent.wake', label: 'Wake it' });
  });

  it('reads back every switch, a direction with no entry taking its source\'s list and a saved entry overriding it', () => {
    expect(localDirectionTools(undefined, ['clear_agent'])).toEqual({
      allowed: ['get_status', 'read_output', 'check_connectivity', 'send_message', 'send_file', 'compact_agent'],
      disabled: ['clear_agent', 'wake_agent'],
    });
    expect(localDirectionTools(undefined, ['clear_agent'], [WAKE_TOOL])).toEqual({
      allowed: ['get_status', 'read_output', 'check_connectivity', 'send_message', 'send_file', 'compact_agent', 'wake_agent'],
      disabled: ['clear_agent'],
    });
    expect(localDirectionTools({ disabledTools: ['send_file'], enabledTools: [WAKE_TOOL] }, ['clear_agent'], [])).toEqual({
      allowed: ['get_status', 'read_output', 'check_connectivity', 'send_message', 'clear_agent', 'compact_agent', 'wake_agent'],
      disabled: ['send_file'],
    });
  });

  it('turns an allow list into a direction: every connection tool left out is off, wake only when named', () => {
    expect(localToolsFromAllow(['get_status', 'read_output', 'send_message', 'wake_agent'])).toEqual({
      disabledTools: ['check_connectivity', 'send_file', 'clear_agent', 'compact_agent'],
      enabledTools: ['wake_agent'],
    });
    expect(localToolsFromAllow([])).toEqual({ disabledTools: CONNECTION_SWITCHES.filter((t) => t.tool !== WAKE_TOOL).map((t) => t.tool), enabledTools: [] });
    const round = localToolsFromAllow(['send_message', 'wake_agent']);
    expect(localDirectionTools(round).allowed).toEqual(['send_message', 'wake_agent']);
  });

  it('evaluates network direction tools with wake on by default unless explicitly disabled', () => {
    expect(networkDirectionTools([])).toEqual({
      allowed: CONNECTION_SWITCHES.map((entry) => entry.tool),
      disabled: [],
    });
    expect(networkDirectionTools(['send_file', WAKE_TOOL, 'future_unknown_tool'])).toEqual({
      allowed: CONNECTION_TOOLS.map((entry) => entry.tool).filter((tool) => tool !== 'send_file'),
      disabled: ['send_file', WAKE_TOOL],
    });
  });

  it('defines consistent new-connection and automatic starting switches', () => {
    expect(NEW_CONNECTION_SWITCHES).toEqual({
      disabledTools: NEW_CONNECTION_DISABLED_TOOLS,
      enabledTools: NEW_CONNECTION_ENABLED_TOOLS,
    });
    for (const switches of Object.values(AUTOMATIC_CONNECTION_SWITCHES)) {
      expect(switches).toEqual({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: [WAKE_TOOL] });
    }
  });
});

describe('activeAgentLinks and directionKey', () => {
  it('filters out tombstoned agent links and handles missing links', () => {
    expect(activeAgentLinks(undefined)).toEqual([]);
    expect(activeAgentLinks({})).toEqual([]);
    const kept1 = { agentId: 'maker1', machineId: 'm1', createdAt: '2026-01-01T00:00:00.000Z' };
    const tomb = { agentId: 'maker2', machineId: 'm1', createdAt: '2026-01-01T00:00:01.000Z', removedAt: '2026-01-01T00:00:02.000Z' };
    const kept2 = { agentId: 'maker3', machineId: 'm2', createdAt: '2026-01-01T00:00:03.000Z', name: 'Helper' };
    expect(activeAgentLinks({ agentLinks: [kept1, tomb, kept2] })).toEqual([kept1, kept2]);
  });

  it('builds distinct canonical keys for local and cross-machine endpoints', () => {
    expect(directionKey(A, B)).toBe('/a>/b');
    expect(directionKey({ agentId: 'a', machineId: 'm1' }, B)).toBe('m1/a>/b');
    expect(directionKey(A, { agentId: 'b', machineId: 'm2' })).toBe('/a>m2/b');
    expect(directionKey({ agentId: 'a', machineId: 'm1' }, { agentId: 'b', machineId: 'm2' })).toBe('m1/a>m2/b');
  });
});

describe('normalizeConnectionDirection', () => {
  const EPOCH = new Date(0).toISOString();

  it('keeps enabledTools and setBy through a save and read back, and drops a setBy it doesn\'t know', () => {
    const d = normalizeConnectionDirection({ from: A, to: B, disabledTools: [], enabledTools: [WAKE_TOOL, WAKE_TOOL, 7], setBy: 'dispatcher', updatedAt: 't' });
    expect(d).toEqual({ from: A, to: B, disabledTools: [], enabledTools: [WAKE_TOOL], setBy: 'dispatcher', updatedAt: 't' });
    expect(normalizeConnectionDirection({ from: A, to: B, disabledTools: [], setBy: 'agent', updatedAt: 't' })).toEqual({ from: A, to: B, disabledTools: [], updatedAt: 't' });
  });

  it('rejects non-object inputs and malformed from/to addresses', () => {
    for (const bad of [null, undefined, 'str', 42, false, true, []] as unknown[]) {
      expect(normalizeConnectionDirection(bad)).toBeNull();
    }
    expect(normalizeConnectionDirection({ from: null, to: B, disabledTools: [] })).toBeNull();
    expect(normalizeConnectionDirection({ from: 'a', to: B, disabledTools: [] })).toBeNull();
    expect(normalizeConnectionDirection({ from: A, to: null, disabledTools: [] })).toBeNull();
    expect(normalizeConnectionDirection({ from: A, to: 'b', disabledTools: [] })).toBeNull();
    expect(normalizeConnectionDirection({ from: { agentId: '' }, to: B, disabledTools: [] })).toBeNull();
    expect(normalizeConnectionDirection({ from: { agentId: 123 }, to: B, disabledTools: [] })).toBeNull();
    expect(normalizeConnectionDirection({ from: { agentId: 'x'.repeat(201) }, to: B, disabledTools: [] })).toBeNull();
    expect(normalizeConnectionDirection({ from: A, to: { agentId: 'y'.repeat(201) }, disabledTools: [] })).toBeNull();
  });

  it('enforces exact 200-char boundaries on agentId and optional machineId', () => {
    const id200 = 'a'.repeat(200);
    const m200 = 'm'.repeat(200);
    const ok = normalizeConnectionDirection({
      from: { agentId: id200, machineId: m200 },
      to: { agentId: 'b', machineId: 'm'.repeat(201) },
      disabledTools: [],
      updatedAt: 't',
    });
    expect(ok).toEqual({
      from: { agentId: id200, machineId: m200 },
      to: { agentId: 'b' },
      disabledTools: [],
      updatedAt: 't',
    });
    // Empty or non-string machineId (including array with length <= 200) is dropped without rejecting the address.
    const droppedMachine = normalizeConnectionDirection({
      from: { agentId: 'a', machineId: '' },
      to: { agentId: 'b', machineId: ['m'] },
      disabledTools: [],
      updatedAt: 't',
    });
    expect(droppedMachine).toEqual({ from: A, to: B, disabledTools: [], updatedAt: 't' });
  });

  it('deduplicates, filters, and enforces 1..100 char bounds on disabledTools and enabledTools', () => {
    const t100 = 't'.repeat(100);
    const t101 = 't'.repeat(101);
    const normalized = normalizeConnectionDirection({
      from: A,
      to: B,
      disabledTools: ['clear_agent', '', t100, t101, 42, ['bad'], 'clear_agent', 'future_tool'],
      enabledTools: [WAKE_TOOL, '', t100, t101, null, ['bad'], WAKE_TOOL],
      updatedAt: 't',
    });
    expect(normalized).toEqual({
      from: A,
      to: B,
      disabledTools: ['clear_agent', t100, 'future_tool'],
      enabledTools: [WAKE_TOOL, t100],
      updatedAt: 't',
    });
    // Non-array tool lists default to empty (and empty enabledTools is omitted).
    expect(normalizeConnectionDirection({
      from: A,
      to: B,
      disabledTools: 'clear_agent',
      enabledTools: ['', t101],
      updatedAt: 't',
    })).toEqual({ from: A, to: B, disabledTools: [], updatedAt: 't' });
  });

  it('validates link and cardLink objects and strips unknown properties', () => {
    const valid = normalizeConnectionDirection({
      from: A,
      to: B,
      disabledTools: [],
      link: { createdAt: '2026-01-01T00:00:00.000Z', extra: true },
      cardLink: { createdAt: '2026-01-02T00:00:00.000Z', extra: 1 },
      updatedAt: 't',
    });
    expect(valid).toEqual({
      from: A,
      to: B,
      disabledTools: [],
      link: { createdAt: '2026-01-01T00:00:00.000Z' },
      cardLink: { createdAt: '2026-01-02T00:00:00.000Z' },
      updatedAt: 't',
    });

    for (const badLink of [null, undefined, '2026-01-01', 123, {}, { createdAt: 999 }]) {
      const d = normalizeConnectionDirection({
        from: A,
        to: B,
        disabledTools: [],
        link: badLink,
        cardLink: badLink,
        updatedAt: 't',
      });
      expect(d).toEqual({ from: A, to: B, disabledTools: [], updatedAt: 't' });
      expect('link' in d!).toBe(false);
      expect('cardLink' in d!).toBe(false);
    }
  });

  it('validates agentLinks schema, boundaries, optional fields, and 50-entry cap', () => {
    const str200 = 'x'.repeat(200);
    const str201 = 'x'.repeat(201);
    const normalized = normalizeConnectionDirection({
      from: A,
      to: B,
      disabledTools: [],
      agentLinks: [
        null,
        'not-an-object',
        { agentId: '', machineId: 'm1', createdAt: 't' },
        { agentId: 123, machineId: 'm1', createdAt: 't' },
        { agentId: str201, machineId: 'm1', createdAt: 't' },
        { agentId: 'maker', machineId: '', createdAt: 't' },
        { agentId: 'maker', machineId: 123, createdAt: 't' },
        { agentId: 'maker', machineId: str201, createdAt: 't' },
        { agentId: 'maker', machineId: 'm1', createdAt: 123 },
        {
          agentId: str200,
          machineId: str200,
          createdAt: '2026-01-01T00:00:00.000Z',
          name: str200,
          removedAt: '2026-01-02T00:00:00.000Z',
          removedByUser: true,
        },
        {
          agentId: 'maker2',
          machineId: 'm2',
          createdAt: '2026-01-03T00:00:00.000Z',
          name: str201,
          removedAt: 'not-a-valid-date',
          removedByUser: false,
        },
        {
          agentId: 'maker3',
          machineId: 'm3',
          createdAt: '2026-01-04T00:00:00.000Z',
          name: ['not-string'],
          removedAt: 12345,
          removedByUser: 'true',
        },
      ],
      updatedAt: 't',
    });
    expect(normalized?.agentLinks).toEqual([
      {
        agentId: str200,
        machineId: str200,
        createdAt: '2026-01-01T00:00:00.000Z',
        name: str200,
        removedAt: '2026-01-02T00:00:00.000Z',
        removedByUser: true,
      },
      { agentId: 'maker2', machineId: 'm2', createdAt: '2026-01-03T00:00:00.000Z' },
      { agentId: 'maker3', machineId: 'm3', createdAt: '2026-01-04T00:00:00.000Z' },
    ]);

    // Non-array or empty-after-filter omits agentLinks.
    expect('agentLinks' in normalizeConnectionDirection({ from: A, to: B, disabledTools: [], agentLinks: 'bad', updatedAt: 't' })!).toBe(false);
    expect('agentLinks' in normalizeConnectionDirection({ from: A, to: B, disabledTools: [], agentLinks: [null], updatedAt: 't' })!).toBe(false);

    // Exact 50-entry cap: 50 kept, 55 truncated to first 50.
    const fifty = Array.from({ length: 50 }, (_, i) => ({ agentId: `ag-${i}`, machineId: 'm1', createdAt: 't' }));
    expect(normalizeConnectionDirection({ from: A, to: B, disabledTools: [], agentLinks: fifty, updatedAt: 't' })?.agentLinks).toHaveLength(50);

    const fiftyFive = Array.from({ length: 55 }, (_, i) => ({ agentId: `ag-${i}`, machineId: 'm1', createdAt: 't' }));
    const capped = normalizeConnectionDirection({ from: A, to: B, disabledTools: [], agentLinks: fiftyFive, updatedAt: 't' });
    expect(capped?.agentLinks).toHaveLength(50);
    expect(capped?.agentLinks?.[0].agentId).toBe('ag-0');
    expect(capped?.agentLinks?.[49].agentId).toBe('ag-49');
  });

  it('validates removedByUser, agentToolsProtected, setByAgent bounds, and updatedAt fallback', () => {
    const s200 = 's'.repeat(200);
    const withTrue = normalizeConnectionDirection({
      from: A,
      to: B,
      disabledTools: [],
      removedByUser: true,
      agentToolsProtected: true,
      setByAgent: s200,
      updatedAt: '2026-06-01T00:00:00.000Z',
    });
    expect(withTrue).toEqual({
      from: A,
      to: B,
      disabledTools: [],
      removedByUser: true,
      agentToolsProtected: true,
      setByAgent: s200,
      updatedAt: '2026-06-01T00:00:00.000Z',
    });

    const withFalseProtected = normalizeConnectionDirection({
      from: A,
      to: B,
      disabledTools: [],
      removedByUser: false,
      agentToolsProtected: false,
      setByAgent: '',
      updatedAt: 12345,
    });
    expect(withFalseProtected).toEqual({
      from: A,
      to: B,
      disabledTools: [],
      agentToolsProtected: false,
      updatedAt: EPOCH,
    });
    expect('removedByUser' in withFalseProtected!).toBe(false);
    expect('setByAgent' in withFalseProtected!).toBe(false);

    const droppedInvalid = normalizeConnectionDirection({
      from: A,
      to: B,
      disabledTools: [],
      removedByUser: 'true',
      agentToolsProtected: 'false',
      setByAgent: 's'.repeat(201),
    });
    expect(droppedInvalid).toEqual({ from: A, to: B, disabledTools: [], updatedAt: EPOCH });
    expect('agentToolsProtected' in droppedInvalid!).toBe(false);

    const arraySetByAgent = normalizeConnectionDirection({
      from: A,
      to: B,
      disabledTools: [],
      setByAgent: ['agent-1'],
      updatedAt: 't',
    });
    expect('setByAgent' in arraySetByAgent!).toBe(false);
  });
});
