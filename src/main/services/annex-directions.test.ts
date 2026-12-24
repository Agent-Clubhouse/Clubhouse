import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionDirection } from '../../shared/connection-grants';
import type { WireDirection } from './connection-directions-network';

const SELF = Array(16).fill('aa').join(':');
const OTHER = Array(16).fill('bb').join(':');
const THIRD = Array(16).fill('cc').join(':');
const PHONE = Array(16).fill('dd').join(':');

/** What this computer has saved, and what each test makes it save. */
const here = vi.hoisted(() => ({
  current: undefined as ConnectionDirection | undefined,
  all: [] as ConnectionDirection[],
  saved: [] as ConnectionDirection[],
  sources: {} as Record<string, string[]>,
  unreadable: [] as string[],
  live: [] as Array<{ targetId: string; disabledTools?: string[] }>,
  names: {} as Record<string, string>,
  /** Pairs that only the Dispatchers use. */
  federated: false,
  membership: true,
  peerPairing: 'peer-epoch',
}));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/nonexistent' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: SELF.toUpperCase() }) }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: 'self-epoch' }) }));
vi.mock('./annex-settings', async original => ({ ...await original<object>(), networkEnabled: () => here.membership }));
vi.mock('./annex-peers', () => ({
  trustOf: (peer: unknown) => peer,
  listPeers: () => [
    { fingerprint: OTHER.toUpperCase(), role: 'member', kind: 'desktop', pairingId: here.peerPairing },
    { fingerprint: THIRD, role: 'member', kind: 'desktop', pairingId: 'third-epoch' },
    { fingerprint: PHONE, role: 'member', kind: 'phone' },
  ],
}));
vi.mock('./settings-store', async original => {
  const real = await original<typeof import('./settings-store')>();
  const names = {
    get: () => ({ version: 1, names: here.names }),
    update: async (change: (file: { version: number; names: Record<string, string> }) => { names: Record<string, string> }) => { here.names = change({ version: 1, names: here.names }).names; },
  };
  return { ...real, createSettingsStore: (...args: Parameters<typeof real.createSettingsStore>) => (args[0] === 'annex-agent-names.json' ? names : real.createSettingsStore(...args)) };
});
vi.mock('./connection-grants-store', async original => ({
  ...await original<object>(),
  getConnectionDirection: () => here.current,
  listAllConnectionDirections: () => here.all,
  connectionDirectionActive: () => true,
  putConnectionDirection: async (direction: ConnectionDirection) => { here.saved.push(direction); return true; },
}));
vi.mock('./dispatcher-federation-policy', async original => ({ ...await original<object>(), federationDirection: () => (here.federated ? {} : undefined) }));
vi.mock('./persisted-bindings', async original => ({
  ...await original<object>(),
  collectSourcesByPair: async () => ({ bySource: new Map(Object.entries(here.sources).map(([id, keys]) => [id, new Set(keys)])), failed: here.unreadable }),
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: () => here.live, getAllBindings: () => [], onChange: () => () => {} } }));

import {
  AGENT_CALL_VERSION, captureConnectionDirectionsPublication, captureConnectionDirectionsReplicaCurrent, DIRECTIONS_PER_REQUEST, receiveDirections, shareForAnswer, startAgentCalls, syncLegacyFederationController,
  type AgentCallTransport,
} from './annex-agent-calls';
import { devicesChanged } from './annex-device-signal';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const EARLIER = at(-60), LATER = at(-1);

const theirs = { agentId: 'there', machine: OTHER }, ours = { agentId: 'here', machine: SELF };
const THERE = { agentId: 'there', machineId: OTHER }, HERE = { agentId: 'here' };
/** Their agent `maker` holds the direction. */
const made = (over: object = {}) => ({ agentId: 'maker', machineId: OTHER, createdAt: EARLIER, ...over });
type Row = Partial<WireDirection> & Record<string, unknown>;
/** Theirs to ours, connected by the person there. */
const row = (over: Row = {}): Row => ({ from: theirs, to: ours, disabledTools: ['send_file'], link: true, userLink: true, updatedAt: LATER, ...over });
/** The same, but set by their agent `maker`. */
const agentRow = (over: Row = {}): Row => row({ userLink: false, setByAgent: 'maker', agentLinks: [made()], ...over } as Row);
const outgoing: Row = { from: ours, to: theirs };
const saved = (over: Partial<ConnectionDirection> = {}): ConnectionDirection => ({ from: THERE, to: HERE, disabledTools: ['clear_agent'], updatedAt: EARLIER, ...over });
/** What this computer saves for a row, or undefined when it leaves its copy alone. */
async function take(incoming: unknown, current?: ConnectionDirection): Promise<ConnectionDirection | undefined> {
  here.current = current; here.saved = [];
  const result = await receiveDirections(OTHER, { v: AGENT_CALL_VERSION, directions: [incoming] }, NOW);
  expect(result).toEqual({ applied: here.saved.length });
  return here.saved[0];
}

const post = vi.fn<AgentCallTransport['post']>();
const learn = vi.fn(async () => {});
/** Runs while this computer looks up its own agent. */
let onDescribe = () => {};
let reachable = false;
beforeEach(() => {
  Object.assign(here, { current: undefined, all: [], saved: [], sources: {}, unreadable: [], live: [], names: {}, federated: false, membership: true, peerPairing: 'peer-epoch' });
  post.mockReset().mockResolvedValue({ status: 500, body: null }); learn.mockReset(); onDescribe = () => {}; reachable = false;
  return startAgentCalls({
    transport: { connected: () => reachable, supportsDurableDelivery: async () => true, post, machineName: () => 'Studio', onConnected: () => () => {} },
    deliveryStore: { get: () => ({ version: 1, inbox: [], outbox: [], deliveries: [] }), update: async () => {}, clearForTesting: async () => {} },
    runTool: async () => ({ content: [] }),
    describeLocalAgent: async id => { onDescribe(); return id === 'gone' ? undefined : { name: `Agent ${id}` }; },
    federation: { local: () => ({}), learn },
  });
});

describe('which rows from another computer count', () => {
  it('takes a direction between its agent and one here, either way round, in any case', async () => {
    expect(await take(row())).toEqual({ from: THERE, to: HERE, disabledTools: ['send_file'], link: { createdAt: LATER }, updatedAt: LATER });
    expect(await take(row({ from: { ...ours, machine: SELF.toUpperCase() }, to: { ...theirs, machine: OTHER.toUpperCase() } }))).toMatchObject({ from: HERE, to: THERE });
  });
  it.each<[string, unknown]>([
    ['nothing', null], ['a list', []],
    ['only its own agents', row({ to: { ...theirs, agentId: 'there-2' } })],
    ['only agents here', row({ from: { ...ours, agentId: 'here-2' } })],
    ['a third computer', row({ from: { ...theirs, machine: THIRD } })],
    ['no sender', row({ from: undefined })],
    ['a sender that is an address', row({ from: { ...theirs, agentId: `there@${OTHER}` } })],
    ['a long agent id', row({ to: { ...ours, agentId: 'x'.repeat(201) } })],
    ['no tools', row({ disabledTools: undefined })],
    ['no link flag', row({ link: undefined })],
    ['no date', row({ updatedAt: 'yesterday' })],
    ['an agent here that does not exist', row({ to: { ...ours, agentId: 'gone' } })],
    ['nothing to turn off here', row({ link: false, userLink: false })],
    ['a source its link flag denies', row({ link: false })],
  ])('leaves out %s', async (_name, incoming) => { expect(await take(incoming)).toBeUndefined(); });
  it('turns a saved direction off, also for an agent that is gone', async () => {
    expect(await take(row({ to: { ...ours, agentId: 'gone' }, link: false, userLink: false }), saved({ link: { createdAt: EARLIER } }))).not.toHaveProperty('link');
  });
  it('takes a later time here for one more than five minutes ahead', async () => {
    expect(await take(row({ updatedAt: at(5) }))).toMatchObject({ updatedAt: at(5), link: { createdAt: at(5) } });
    expect(await take(row({ updatedAt: at(6) }))).toMatchObject({ updatedAt: at(0), link: { createdAt: at(0) } });
  });
  it('keeps at most 50 readable tool names, each once', async () => {
    const many = Array.from({ length: 60 }, (_, n) => `tool-${n}`);
    expect((await take(row({ disabledTools: ['', 7, 'x'.repeat(101), 'a', 'a', 'x'.repeat(100)] as string[] })))?.disabledTools).toEqual(['a', 'x'.repeat(100)]);
    expect((await take(row({ disabledTools: many })))?.disabledTools).toEqual(many.slice(0, 50));
  });
  it('learns the name of the agent there, not of the one here', async () => {
    const named = { from: { ...theirs, name: 'Scout' }, to: { ...ours, name: 'Not mine to learn' } };
    await take(row(named));
    expect(here.names).toEqual({ [`there@${OTHER}`]: 'Scout' });
    await take(row({ from: { ...ours, name: 'Not mine to learn' }, to: { ...theirs, name: 'Scout 2' } }));
    for (const name of ['', 'x'.repeat(201), 7]) await take(row({ from: { ...theirs, name: name as string } }));
    expect(here.names).toEqual({ [`there@${OTHER}`]: 'Scout 2' });
  });
  it('keeps 1,000 connected directions with one computer', async () => {
    const connected = (link: Partial<ConnectionDirection>) => Array.from({ length: 1000 }, () => saved(link));
    for (const link of [{ link: { createdAt: EARLIER } }, { cardLink: { createdAt: EARLIER } }, { agentLinks: [made()] }]) {
      here.all = connected(link);
      expect(await take(row())).toBeUndefined();
      // One that is connected already needs no room, nor does turning one off.
      expect(await take(row(), saved(link))).toBeDefined();
      expect(await take(row({ link: false, userLink: false }), saved())).toBeDefined();
      here.all = here.all.slice(1);
      expect(await take(row())).toBeDefined();
    }
    here.all = connected({ agentLinks: [made({ removedAt: LATER })] });
    expect(await take(row())).toBeDefined();
  });
});

describe('what holds a direction', () => {
  it('keeps the user, the card and the agents apart, and the dates it already has', async () => {
    const dates = saved({ link: { createdAt: at(-90) }, cardLink: { createdAt: at(-80) } });
    expect(await take(row({ cardLink: true }), dates)).toMatchObject({ link: { createdAt: at(-90) }, cardLink: { createdAt: at(-80) } });
    const card = await take(row({ userLink: false, cardLink: true }));
    expect(card).toMatchObject({ cardLink: { createdAt: LATER } }); expect(card).not.toHaveProperty('link');
  });
  it('reads the single flag of an older computer as what is saved here', async () => {
    const old = row({ userLink: undefined });
    expect(await take(old)).toMatchObject({ link: { createdAt: LATER } });
    const card = await take(old, saved({ cardLink: { createdAt: EARLIER } }));
    expect(card).toMatchObject({ cardLink: { createdAt: EARLIER } }); expect(card).not.toHaveProperty('link');
    expect(await take(old, saved({ cardLink: { createdAt: EARLIER }, link: { createdAt: EARLIER } }))).toMatchObject({ link: { createdAt: EARLIER }, cardLink: { createdAt: EARLIER } });
    const off = await take(row({ userLink: undefined, link: false }), saved({ cardLink: { createdAt: EARLIER } }));
    expect(off).not.toHaveProperty('cardLink'); expect(off).not.toHaveProperty('link');
  });
  it.each<[string, unknown]>([
    ['nothing', null], ['no maker', made({ agentId: '' })], ['a long maker', made({ agentId: 'x'.repeat(201) })], ['no computer', made({ machineId: undefined })],
    ['no date', made({ createdAt: 'yesterday' })], ['a phone', made({ machineId: PHONE, removedAt: LATER, removedByUser: true })], ['an unknown computer', made({ machineId: 'zz', removedAt: LATER, removedByUser: true })],
    ['a live agent source of another computer', made({ machineId: THIRD })], ['a live agent source of this computer', made({ machineId: SELF })],
    ['a removal without a date', made({ machineId: SELF, removedAt: 'yesterday', removedByUser: true })],
    ['an agent removing a source it did not make', made({ machineId: SELF, removedAt: LATER })],
  ])('leaves out %s among the agent sources', async (_name, link) => {
    expect((await take(row({ agentLinks: [link, made({ agentId: 'good' })] as never })))?.agentLinks).toEqual([made({ agentId: 'good' })]);
  });
  it('takes the user\'s removal of any agent source, and its undoing only where the user removed it', async () => {
    const removed = made({ machineId: SELF, removedAt: LATER });
    expect((await take(row({ agentLinks: [{ ...removed, removedByUser: true }] })))?.agentLinks).toEqual([{ ...removed, removedByUser: true }]);
    const gone = { agentLinks: [made({ machineId: SELF, removedAt: EARLIER, removedByUser: true })] };
    expect((await take(row({ agentLinks: [removed] }), saved(gone)))?.agentLinks).toEqual([removed]);
    for (const other of [made({ machineId: SELF }), made({ machineId: THIRD, removedAt: EARLIER, removedByUser: true }), made({ agentId: 'someone', machineId: SELF, removedAt: EARLIER, removedByUser: true })]) {
      expect(await take(row({ agentLinks: [removed] }), saved({ agentLinks: [other] }))).not.toHaveProperty('agentLinks');
    }
  });
  it('keeps 50 agent sources with their known fields, and no time ahead', async () => {
    const full = made({ machineId: OTHER.toUpperCase(), createdAt: at(6), removedAt: at(7), removedByUser: true, name: 'Maker', role: 'owner' });
    expect((await take(row({ agentLinks: [full] })))?.agentLinks).toEqual([{ agentId: 'maker', machineId: OTHER, createdAt: at(0), removedAt: at(0), removedByUser: true, name: 'Maker' }]);
    expect((await take(row({ agentLinks: [made({ name: 'x'.repeat(201), removedAt: 'soon', removedByUser: 'yes' })] as never })))?.agentLinks).toEqual([made()]);
    const many = Array.from({ length: 60 }, (_, n) => made({ agentId: `maker-${n}` }));
    expect((await take(row({ agentLinks: many })))?.agentLinks).toEqual(many.slice(0, 50));
  });
  it('remembers whether the sender\'s computer protects the switches, only for a direction that starts there', async () => {
    expect(await take(row({ toolsProtected: true }))).toMatchObject({ agentToolsProtected: true });
    expect(await take(row({ toolsProtected: false }))).toMatchObject({ agentToolsProtected: false });
    expect(await take(row({ toolsProtected: 'yes' as never }))).not.toHaveProperty('agentToolsProtected');
    expect(await take(row({ ...outgoing, toolsProtected: true }))).not.toHaveProperty('agentToolsProtected');
  });
});

describe('whose switches win', () => {
  it('takes the switches of a person there over what is here', async () => {
    const result = await take(row(), saved({ setByAgent: 'maker', agentLinks: [made()] }));
    expect(result).toMatchObject({ disabledTools: ['send_file'], updatedAt: LATER }); expect(result).not.toHaveProperty('setByAgent');
  });
  it('takes an agent\'s switches for a direction it made, or made first', async () => {
    const theirsToSet = { disabledTools: ['send_file'], setByAgent: 'maker', updatedAt: LATER, agentLinks: [made()] };
    expect(await take(agentRow())).toEqual({ from: THERE, to: HERE, ...theirsToSet });
    expect(await take(agentRow(), saved({ setByAgent: 'maker', agentLinks: [made()] }))).toEqual({ from: THERE, to: HERE, ...theirsToSet });
  });
  it.each<[string, Partial<ConnectionDirection>]>([
    ['the user connected it', { setByAgent: 'maker', link: { createdAt: EARLIER } }],
    ['the card connected it', { setByAgent: 'maker', cardLink: { createdAt: EARLIER } }],
    ['another agent set it', { setByAgent: 'someone' }],
    ['the user set it', {}],
  ])('adds an agent\'s source but keeps the switches here when %s', async (_name, mine) => {
    const current = saved(mine);
    expect(await take(agentRow({ userLink: true, cardLink: true }), current)).toEqual({ ...current, agentLinks: [made()] });
  });
  it.each<[string, Row]>([
    ['no source', { agentLinks: [] }], ['the source of another agent', { agentLinks: [made({ agentId: 'someone' })] }],
    ['a removed source', { agentLinks: [made({ removedAt: LATER })] }],
    ['a source on another computer', { agentLinks: [made({ machineId: THIRD, removedAt: LATER, removedByUser: true })] }],
  ])('gives an agent named with %s no say', async (_name, over) => {
    const incoming = agentRow({ userLink: true, ...over });
    expect(await take(incoming)).toBeUndefined();
    const current = saved({ setByAgent: 'maker' }), result = await take(incoming, current);
    expect(result).toMatchObject({ disabledTools: ['clear_agent'], setByAgent: 'maker', updatedAt: EARLIER }); expect(result).not.toHaveProperty('link');
  });

  describe('for a direction that starts here', () => {
    const key = `here\u0000there@${OTHER}`;
    const incoming = agentRow(outgoing), current = saved({ from: HERE, to: THERE, setByAgent: 'maker' });
    it.each<[string, () => void]>([
      ['a canvas joins them too', () => { here.sources = { canvas: [key] }; }],
      ['a source can\'t be read', () => { here.unreadable = ['canvas']; }],
    ])('keeps the switches here when %s', async (_name, arrange) => {
      arrange();
      expect(await take(incoming, current)).toMatchObject({ disabledTools: ['clear_agent'], updatedAt: EARLIER, agentLinks: [made()] });
      // Nothing saved yet: the live wire's switches, and without one nothing is guessed.
      expect(await take(incoming)).toBeUndefined();
      here.live = [{ targetId: 'someone', disabledTools: ['wrong'] }, { targetId: `there@${OTHER}`, disabledTools: ['clear_agent'] }];
      const result = await take(incoming);
      expect(result).toMatchObject({ disabledTools: ['clear_agent'], updatedAt: LATER, agentLinks: [made()] }); expect(result).not.toHaveProperty('setByAgent');
      here.live = [{ targetId: `there@${OTHER}` }];
      expect(await take(incoming)).toMatchObject({ disabledTools: [] });
      // A person's own edit there is not held back.
      expect(await take(row(outgoing), current)).toMatchObject({ disabledTools: ['send_file'] });
    });
    it('takes the agent\'s switches when only agents, or other pairs, are joined', async () => {
      here.sources = { 'network-agent-connections': [key], canvas: ['here\u0000someone'] };
      expect(await take(incoming, current)).toMatchObject({ disabledTools: ['send_file'], setByAgent: 'maker' });
    });
    it('does not look for other sources of a direction that starts there', async () => {
      here.unreadable = ['canvas'];
      expect(await take(agentRow())).toMatchObject({ disabledTools: ['send_file'], setByAgent: 'maker' });
    });
  });

  it('keeps a direction the user removed until a person reconnects it', async () => {
    const removed = saved({ removedByUser: true });
    expect(await take(agentRow({ removedByUser: false }), removed)).toBeUndefined();
    expect(await take(row(), removed)).toMatchObject({ removedByUser: true });
    expect(await take(row({ removedByUser: false, link: false, userLink: false }), removed)).toMatchObject({ removedByUser: true });
    expect(await take(row({ removedByUser: false, setByAgent: 'maker' }), removed)).toMatchObject({ removedByUser: true });
    expect(await take(row({ removedByUser: false }), removed)).not.toHaveProperty('removedByUser');
    expect(await take(row({ removedByUser: false, userLink: false, cardLink: true }), removed)).not.toHaveProperty('removedByUser');
  });
  it('takes a removal by the user there, and none by an agent', async () => {
    const off = { removedByUser: true, link: false, userLink: false };
    expect(await take(row(off), saved())).toMatchObject({ removedByUser: true });
    expect(await take(row({ ...off, setByAgent: 'maker' }), saved())).not.toHaveProperty('removedByUser');
  });
});

describe('what this computer sends', () => {
  const share = async (direction: ConnectionDirection) => { here.all = [direction]; return (await shareForAnswer(OTHER))[0]; };
  const mine = (over: Partial<ConnectionDirection> = {}) => saved({ from: HERE, to: THERE, ...over });
  it('names both ends and their computers, and what holds the direction', async () => {
    here.names = { [`there@${OTHER}`]: 'Scout' };
    expect(await share(saved({ link: { createdAt: EARLIER }, setByAgent: 'maker' }))).toEqual({
      from: { ...theirs, name: 'Scout' }, to: { ...ours, name: 'Agent here' }, disabledTools: ['clear_agent'],
      link: true, userLink: true, cardLink: false, agentLinks: [], removedByUser: false, setByAgent: 'maker', updatedAt: EARLIER,
    });
    expect(await share(mine({ to: { ...THERE, agentId: 'unnamed' }, from: { agentId: 'gone' } }))).toMatchObject({ from: { agentId: 'gone', machine: SELF }, to: { agentId: 'unnamed', machine: OTHER }, link: false, userLink: false });
    expect(await share(saved({ cardLink: { createdAt: EARLIER }, removedByUser: true }))).toMatchObject({ link: true, userLink: false, cardLink: true, removedByUser: true });
    expect(await share(saved({ agentLinks: [made()] }))).toMatchObject({ link: true, userLink: false, cardLink: false, agentLinks: [made()] });
    expect(await share(saved({ agentLinks: [made({ removedAt: LATER })] }))).toMatchObject({ link: false });
  });
  it('says whether an agent may change the switches of a direction that starts here', async () => {
    const byAgent = { setByAgent: 'maker', agentLinks: [made()] };
    const isProtected = async (over: Partial<ConnectionDirection> = {}) => (await share(mine({ ...byAgent, ...over }))).toolsProtected;
    expect(await isProtected()).toBe(false);
    expect(await isProtected({ link: { createdAt: EARLIER } })).toBe(true);
    expect(await isProtected({ cardLink: { createdAt: EARLIER } })).toBe(true);
    expect(await isProtected({ setByAgent: undefined })).toBe(true);
    here.sources = { 'network-agent-connections': [`here\u0000there@${OTHER}`], canvas: ['here\u0000someone'] };
    expect(await isProtected()).toBe(false);
    here.sources.canvas.push(`here\u0000there@${OTHER}`);
    expect(await isProtected()).toBe(true);
    here.sources = {}; here.unreadable = ['canvas'];
    expect(await isProtected()).toBe(true);
    // Not its to say: no agent source, or a direction that starts there.
    expect(await share(mine())).not.toHaveProperty('toolsProtected');
    expect(await share(saved(byAgent))).not.toHaveProperty('toolsProtected');
  });
});

describe('one exchange with another computer', () => {
  const epoch = () => ({ sender: here.peerPairing, receiver: 'self-epoch' });
  const receive = (over: Record<string, unknown> = {}, publication?: ReturnType<typeof captureConnectionDirectionsPublication>) =>
    receiveDirections(OTHER, { v: AGENT_CALL_VERSION, directions: [row()], ...over }, NOW, publication);
  /** Annex Network membership off here, and on again. */
  const pauseBriefly = () => { here.membership = false; devicesChanged(); here.membership = true; devicesChanged(); };

  it('refuses another version, and more than 200 directions', async () => {
    const rows = (count: number) => Array.from({ length: count }, () => row());
    for (const over of [{ v: 2 }, { directions: null }, { directions: rows(DIRECTIONS_PER_REQUEST + 1) }]) {
      expect(await receive(over)).toMatchObject({ status: 400, error: 'invalid_connections' });
    }
    expect(here.saved).toEqual([]);
    expect(DIRECTIONS_PER_REQUEST).toBe(200);
    expect(await receive({ directions: rows(200) })).toEqual({ applied: 200 });
  });
  it('sends the 200 newest, newest first, and only to a computer in the network', async () => {
    here.all = Array.from({ length: 201 }, (_, n) => saved({ to: { agentId: `here-${n}` }, updatedAt: at(n - 300) }));
    expect((await shareForAnswer(OTHER)).map(sent => sent.to.agentId)).toEqual(Array.from({ length: 200 }, (_, n) => `here-${200 - n}`));
    here.all = [saved({ from: { agentId: 'there', machineId: PHONE } })];
    expect(await shareForAnswer(PHONE)).toEqual([]);
  });
  it('counts each new direction of a request toward the 1,000', async () => {
    here.all = Array.from({ length: 999 }, () => saved({ link: { createdAt: EARLIER } }));
    expect(await receive({ directions: [row(), row(), row()] })).toEqual({ applied: 1 });
  });
  it('leaves a pair of Dispatchers to its own exchange', async () => {
    here.federated = true;
    expect(await receive()).toEqual({ applied: 0 });
  });
  it('takes a controller only with the epoch of this pairing, and nothing after the pairing ended', async () => {
    const controller = { agentId: 'dispatcher' };
    expect(await receive({ controller })).toMatchObject({ status: 400, error: 'invalid_controller_epoch' });
    expect(await receive({ controller, epoch: { ...epoch(), sender: 'other' } })).toMatchObject({ status: 403, error: 'pairing_changed' });
    expect(learn).not.toHaveBeenCalled();
    expect(await receive({ controller, epoch: epoch() })).toEqual({ applied: 1 });
    expect(learn).toHaveBeenCalledWith(OTHER, controller, expect.anything());
    learn.mockImplementationOnce(async () => { here.peerPairing = 'next-epoch'; }); here.saved = [];
    expect(await receive({ controller, epoch: epoch() })).toEqual({ status: 403, error: 'pairing_changed', message: 'The network pairing changed before controller publication committed.' });
    expect(here.saved).toEqual([]);
  });
  it('retires an exchange begun before membership was off and on again', async () => {
    const publication = captureConnectionDirectionsPublication(OTHER), replicaCurrent = captureConnectionDirectionsReplicaCurrent(OTHER);
    // Another change of the devices is no change of membership.
    devicesChanged();
    expect([publication.membershipCurrent(), replicaCurrent()]).toEqual([true, true]);
    pauseBriefly();
    expect([publication.current(), publication.membershipCurrent(), replicaCurrent()]).toEqual([true, false, false]);
    expect(await receive({}, publication)).toMatchObject({ status: 403, error: 'pairing_changed' });
    onDescribe = pauseBriefly;
    expect(await receive()).toMatchObject({ status: 403, error: 'pairing_changed' });
    expect(here.saved).toEqual([]);
  });
  it('keeps what it saved before membership went off', async () => {
    let described = 0;
    onDescribe = () => { if (++described === 2) here.membership = false; };
    expect(await receive({ directions: [row(), row(), row()] })).toEqual({ applied: 1, directionsPaused: true });
    expect(here.saved).toHaveLength(1);
  });
  it('learns no controller from an answer that came after its reader was done', async () => {
    reachable = true;
    let current = true;
    const answer = { status: 200, body: { controller: { agentId: 'dispatcher' }, epoch: epoch() } };
    post.mockResolvedValueOnce(answer);
    await syncLegacyFederationController(OTHER, () => current);
    expect(learn).toHaveBeenCalledOnce();
    post.mockImplementationOnce(async () => { current = false; return answer; });
    await syncLegacyFederationController(OTHER, () => current);
    expect(learn).toHaveBeenCalledOnce();
  });
});
