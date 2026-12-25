/** Real registry/Ask-first/source sandbox/frozen bytes/journal; synthetic peers, transport and human answers. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentGrantChanges } from '../../shared/agent-grant-changes';
import type { AnnexPeer } from '../../shared/types';
import type { HumanArtifactService } from './handoff-artifact-service';

const state = vi.hoisted(() => ({
  root: '',
  project: '',
  changes: undefined as AgentGrantChanges | undefined,
  revision: 0,
  peers: [] as AnnexPeer[],
  getPeerOverride: undefined as ((id: string) => AnnexPeer | undefined) | undefined,
  durableConfig: undefined as ((projectPath: string, id: string) => Promise<{ name?: string } | undefined>) | undefined,
  onProjectList: undefined as (() => void) | undefined,
  host: undefined as HumanArtifactService | undefined,
  calls: [] as Record<string, unknown>[],
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => state.root } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./project-store', () => ({
  list: async () => { state.onProjectList?.(); return [{ id: 'project', name: 'Project', path: state.project }]; },
  peekProjects: async () => [],
}));
vi.mock('./agent-config', () => ({
  getDurableConfig: async (projectPath: string, id: string) => state.durableConfig
    ? state.durableConfig(projectPath, id)
    : ({ name: id === 'dispatcher' ? 'My Dispatcher' : 'File agent' }),
}));
vi.mock('./agent-grants-store', () => ({ getAgentGrantChanges: () => state.changes, getAgentGrantRevision: () => String(state.revision) }));
vi.mock('./annex-peers', async original => ({
  ...await original<typeof import('./annex-peers')>(),
  listPeers: () => state.peers,
  getPeer: (id: string) => state.getPeerOverride ? state.getPeerOverride(id) : state.peers.find(p => p.fingerprint === id),
}));
vi.mock('./handoff-artifact-host', () => ({
  artifactHost: () => state.host,
  artifactPeerOwner: (p: AnnexPeer | undefined) => p?.kind === 'desktop' && p.role === 'member' && p.tlsCertificateFingerprint ? `saved-owner-${p.fingerprint}` : undefined,
}));
vi.mock('./dispatcher/dispatcher-settings', async original => ({ ...await original<typeof import('./dispatcher/dispatcher-settings')>(), isDispatcherEnabled: () => true }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn(async () => 'delivered') }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));

import { HumanArtifactService as Service } from './handoff-artifact-service';
import { HandoffArtifactStore } from './handoff-artifact-store';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { HANDOFF_ARTIFACT_LIMITS, HANDOFF_ARTIFACT_TRANSFER } from '../../shared/handoff-artifacts';
import { captureArtifactAgentAuthority, isArtifactSourcePath, resolveArtifactComputer, sendCallerArtifact } from './handoff-artifact-agent';
import { registerHandoffArtifactTools } from './clubhouse-mcp/tools/handoff-artifact-tools';
import { callTool, _resetForTesting } from './clubhouse-mcp/tool-registry';
import { agentRegistry } from './agent-registry';
import { setMcpCaller } from './clubhouse-mcp/mcp-call-gate';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from './clubhouse-mcp/dispatcher-gate';
import { _resetGrantRequestsForTesting, dropCallApprovalsFor, listGrantRequests } from './grant-requests';
import { answerGrantRequest } from './grant-request-answers';
import { withSettingsSurface } from './settings-audit';
import { assertAllowedPath } from './path-sandbox';
import { freezeHandoffArtifact } from './handoff-artifact-files';
import { appLog } from './log-service';

const A = Array(32).fill('aa').join(':'), B = Array(32).fill('bb').join(':');
let source: string, sent: string;
const args = () => ({ path: source, machine: B });
const text = (result: Awaited<ReturnType<typeof callTool>>) => result.content.map(c => c.text ?? '').join('\n');
const call = (input: Record<string, unknown> = args(), caller = 'agent') => callTool(caller, 'send_file_to_computer', input);
const mode = (value: 'allow' | 'ask' | 'off') => { state.changes = { changes: [{ action: 'handoff.send_file', target: { kind: 'app' }, mode: value }] }; state.revision++; };

beforeEach(async () => {
  state.root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'artifact-agent-')));
  state.project = path.join(state.root, 'project'); sent = path.join(state.root, 'sent');
  for (const directory of [state.project, sent, path.join(state.root, 'received')]) await fs.promises.mkdir(directory, { mode: 0o700 });
  source = path.join(state.project, 'sample.txt'); await fs.promises.writeFile(source, 'One file from an agent');
  state.changes = undefined; state.revision = 0; state.calls = [];
  state.getPeerOverride = undefined; state.durableConfig = undefined; state.onProjectList = undefined;
  state.peers = [{ fingerprint: B, alias: 'Studio', kind: 'desktop', role: 'member', tlsCertificateFingerprint: 'pin' } as AnnexPeer];
  _resetForTesting(); _resetGrantRequestsForTesting(); _resetDispatcherGateForTesting();
  for (const id of ['agent', 'dispatcher']) {
    agentRegistry.register(id, { projectPath: state.project, cwd: state.project, orchestrator: 'claude-code', runtime: 'pty', nonce: 'nonce' });
    setMcpCaller(id, state.project, {});
  }
  state.host = new Service({ machine: A, name: () => 'Source computer', incomingAllowed: () => true, currentApp() {}, store: new HandoffArtifactStore(),
    peerOwner: machine => `saved-owner-${machine}`, roots: async () => ({ sent, received: path.join(state.root, 'received') }),
    captureTransport: (machine, current) => ({ machine, current, async post(_route, body) {
      current(); state.calls.push(structuredClone(body));
      return { status: 200, body: body.op === 'capabilities' ? { v: 2, accepts: true, perFileBytes: HANDOFF_ARTIFACT_LIMITS.perFileBytes, transfer: HANDOFF_ARTIFACT_TRANSFER } : body.offer };
    } }),
  });
  registerHandoffArtifactTools();
});

afterEach(async () => {
  for (const id of ['agent', 'dispatcher']) agentRegistry.untrack(id);
  _resetForTesting(); _resetGrantRequestsForTesting(); _resetDispatcherGateForTesting();
  await removeTestTempDir(state.root);
});

it.each(['ui', 'annex_desktop', 'mobile'] as const)('uses ordinary Ask-first, answered by %s, then reads/offers once on exact retry', async surface => {
  expect((await call()).isError).toBe(true); expect(state.calls).toEqual([]); expect(await fs.promises.readdir(sent)).toEqual([]);
  const request = listGrantRequests('agent')[0]; expect(request.actions).toEqual(['handoff.send_file']); expect(request.toolName).toBe('send_file_to_computer');
  expect(await withSettingsSurface(surface, surface === 'ui' ? undefined : 'paired-human', () => answerGrantRequest(request.requestId, true, undefined, () => {}))).toEqual({ ok: true });
  const offered = await call(); expect(offered.isError, text(offered)).not.toBe(true);
  const offer = JSON.parse(text(offered)); expect(offer.from).toEqual({ machine: A, actor: 'agent', name: 'File agent' });
  expect(state.calls.map(c => c.op)).toEqual(['capabilities', 'offer']);
  const result = await state.host!.transfer({ machine: B, owner: `saved-owner-${B}`, current() {} }, { op: 'read', id: offer.id, file: 0, offset: 0 });
  expect(Buffer.from((result.body as { data: string }).data, 'base64').toString()).toBe('One file from an agent');
  expect((await call()).isError).toBe(true); expect(state.calls).toHaveLength(2);
});

it('Off and a declined Ask have zero source/staging/network effect', async () => {
  mode('off'); expect((await call()).isError).toBe(true); expect(listGrantRequests()).toEqual([]);
  mode('ask'); await call(); expect(await answerGrantRequest(listGrantRequests()[0].requestId, false)).toEqual({ ok: true });
  expect(state.calls).toEqual([]); expect(await fs.promises.readdir(sent)).toEqual([]); expect(await fs.promises.readFile(source, 'utf8')).toBe('One file from an agent');
});

it('Allow has no extra remote approval and the Dispatcher uses its own actor and policy', async () => {
  mode('allow'); setDispatcherAgent('dispatcher', true);
  const result = await call(args(), 'dispatcher'); expect(result.isError, text(result)).not.toBe(true);
  expect(JSON.parse(text(result)).from).toMatchObject({ actor: 'dispatcher', name: 'My Dispatcher' }); expect(listGrantRequests()).toEqual([]);
});

it.each(['directory', 'oversize', 'outside', 'secret'] as const)('refuses %s before sending an offer', async kind => {
  mode('allow');
  if (kind === 'directory') { await fs.promises.unlink(source); await fs.promises.mkdir(source); }
  if (kind === 'oversize') { const file = await fs.promises.open(source, 'w'); await file.truncate(HANDOFF_ARTIFACT_LIMITS.perFileBytes + 1); await file.close(); }
  if (kind === 'outside') { source = path.join(state.root, 'outside.txt'); await fs.promises.writeFile(source, 'Outside'); }
  if (kind === 'secret') await fs.promises.writeFile(source, '-----BEGIN PRIVATE KEY-----\nSynthetic');
  const result = await call(); expect(result.isError).toBe(true); expect(state.calls.some(c => c.op === 'offer')).toBe(false); expect(await fs.promises.readdir(sent)).toEqual([]);
});

it.skipIf(process.platform === 'win32')('refuses a source symlink and a parent link escaping allowed roots', async () => {
  mode('allow'); const outside = path.join(state.root, 'outside.txt'); await fs.promises.writeFile(outside, 'Outside');
  await fs.promises.unlink(source); await fs.promises.symlink(outside, source); expect((await call()).isError).toBe(true);
  const directory = path.join(state.project, 'escape'); await fs.promises.symlink(state.root, directory, 'dir');
  expect((await call({ path: path.join(directory, 'outside.txt'), machine: B })).isError).toBe(true);
  expect(state.calls.some(c => c.op === 'offer')).toBe(false);
});

it('reads an app-data source without a registered Git project', async () => {
  mode('allow'); const appSource = path.join(state.root, '.clubhouse-dev', 'file.txt'); await fs.promises.mkdir(path.dirname(appSource)); await fs.promises.writeFile(appSource, 'App data');
  const result = await call({ path: appSource, machine: 'Studio' }); expect(result.isError, text(result)).not.toBe(true);
});

it('holds the exact grant/caller/destination continuity for later frozen reads', async () => {
  mode('allow'); const result = await call(), offer = JSON.parse(text(result)); mode('off'); mode('allow');
  await expect(state.host!.transfer({ machine: B, owner: `saved-owner-${B}`, current() {} }, { op: 'manifest', id: offer.id })).rejects.toMatchObject({ code: 'refused' });

  // Destination peer rotation also invalidates an active agent offer's continuity fence.
  const offer2 = await sendCallerArtifact('agent', args());
  state.peers[0].tlsCertificateFingerprint = undefined;
  await expect(state.host!.transfer({ machine: B, owner: `saved-owner-${B}`, current() {} }, { op: 'manifest', id: offer2.id })).rejects.toMatchObject({ code: 'refused' });
});

it('never accepts human references, remote destinations, actor claims or multiple files', async () => {
  mode('allow');
  for (const extra of [{ reference: 'human-reference' }, { destination: '/remote/path' }, { actor: 'human' }, { paths: [source] }]) expect((await call({ ...args(), ...extra })).isError).toBe(true);
  expect(state.calls).toEqual([]); expect(await fs.promises.readdir(sent)).toEqual([]);
});

it('direct calls cannot manufacture Ask authority, and reject unregistered or tracked dispatcher-chat callers', async () => {
  await expect(captureArtifactAgentAuthority('agent', args())).rejects.toMatchObject({ code: 'refused' });
  mode('allow');
  await expect(captureArtifactAgentAuthority('unregistered', args())).rejects.toMatchObject({ code: 'refused' });
  setDispatcherChatAgent('agent', true);
  await expect(captureArtifactAgentAuthority('agent', args())).rejects.toMatchObject({ code: 'refused' });
});

it('invalidates captured authority on registration change, nonce change, approval reset, chat transition, dispatcher toggle, and during config/sandbox checks', async () => {
  mode('allow');
  // 1. Registration untrack
  const auth1 = await captureArtifactAgentAuthority('agent', args());
  expect(() => auth1.current()).not.toThrow();
  agentRegistry.untrack('agent');
  expect(() => auth1.current()).toThrow(HandoffArtifactError);
  agentRegistry.register('agent', { projectPath: state.project, cwd: state.project, orchestrator: 'claude-code', runtime: 'pty', nonce: 'nonce' });

  // 2. Nonce change on registration
  const auth2 = await captureArtifactAgentAuthority('agent', args());
  agentRegistry.get('agent')!.nonce = 'rotated-nonce';
  expect(() => auth2.current()).toThrow('artifact_refused');
  agentRegistry.get('agent')!.nonce = 'nonce';

  // 3. Call approval version change
  const auth3 = await captureArtifactAgentAuthority('agent', args());
  dropCallApprovalsFor('agent');
  expect(() => auth3.current()).toThrow('artifact_refused');

  // 4. Agent transitions into tracked dispatcher chat
  const auth4 = await captureArtifactAgentAuthority('agent', args());
  setDispatcherChatAgent('agent', true);
  expect(() => auth4.current()).toThrow('artifact_refused');
  setDispatcherChatAgent('agent', false);

  // 5. Dispatcher status changes
  const auth5 = await captureArtifactAgentAuthority('agent', args());
  setDispatcherAgent('agent', true);
  expect(() => auth5.current()).toThrow('artifact_refused');
  setDispatcherAgent('agent', false);

  // 6. Revocation during async getDurableConfig
  state.durableConfig = async () => { state.revision++; return { name: 'Late' }; };
  await expect(captureArtifactAgentAuthority('agent', args())).rejects.toMatchObject({ code: 'refused' });

  // 7. Missing config name falls back to 'Dispatcher' for dispatcher and agentId for ordinary agent
  state.durableConfig = async () => undefined;
  const fallbackAgent = await captureArtifactAgentAuthority('agent', args());
  expect(fallbackAgent.name).toBe('agent');
  expect(fallbackAgent.actor).toBe('agent');
  setDispatcherAgent('dispatcher', true);
  const fallbackDisp = await captureArtifactAgentAuthority('dispatcher', args());
  expect(fallbackDisp.name).toBe('Dispatcher');
  expect(fallbackDisp.actor).toBe('dispatcher');
  state.durableConfig = undefined;

  // 8. authorizeSource checks current() both before (avoiding sandbox I/O) and after assertAllowedPath
  const authPre = await captureArtifactAgentAuthority('agent', args());
  const projectListSpy = vi.fn();
  state.onProjectList = projectListSpy;
  state.revision++;
  await expect(authPre.authorizeSource(source)).rejects.toMatchObject({ code: 'refused' });
  expect(projectListSpy).not.toHaveBeenCalled();
  state.onProjectList = undefined;

  const authPost = await captureArtifactAgentAuthority('agent', args());
  state.onProjectList = () => { state.revision++; state.onProjectList = undefined; };
  try {
    await expect(authPost.authorizeSource(source)).rejects.toMatchObject({ code: 'refused' });
  } finally {
    state.onProjectList = undefined;
  }
});

it('sendCallerArtifact validates source path and machine string directly before resolving peers', async () => {
  mode('allow');
  await expect(sendCallerArtifact('agent', { path: 'relative/file.txt', machine: B })).rejects.toMatchObject({ code: 'refused' });
  await expect(sendCallerArtifact('agent', { path: source, machine: 123 })).rejects.toMatchObject({ code: 'refused' });
  await expect(sendCallerArtifact('agent', { path: source, machine: '   ' })).rejects.toMatchObject({ code: 'refused' });
  expect(state.calls).toEqual([]);
});

it('requires an unambiguous paired desktop, validates live peer lookup immediately, and detects replacement pairing', () => {
  const destination = resolveArtifactComputer('Studio'); state.peers[0].tlsCertificateFingerprint = undefined;
  expect(() => destination.current()).toThrow(HandoffArtifactError);
  expect(() => resolveArtifactComputer('Studio')).toThrow(HandoffArtifactError);
  state.peers[0].tlsCertificateFingerprint = 'pin'; state.peers[0].kind = 'phone'; expect(() => resolveArtifactComputer('Studio')).toThrow(HandoffArtifactError);
  state.peers[0].kind = 'desktop'; state.peers.push({ ...state.peers[0], fingerprint: A }); expect(() => resolveArtifactComputer('Studio')).toThrow(HandoffArtifactError);

  // Stale listPeers entry that getPeer no longer resolves to the same owner must fail immediately.
  state.peers.pop();
  state.getPeerOverride = () => undefined;
  expect(() => resolveArtifactComputer('Studio')).toThrow(HandoffArtifactError);
});

it.each(['C:\\work\\project\\file.zip', 'C:/work/project/file.zip', '\\\\server\\share\\project\\file.zip'])('accepts Windows absolute file syntax %s', value => {
  expect(isArtifactSourcePath(value, path.win32)).toBe(true);
});

it.each(['C:file.zip', '\\file.zip', '\\\\?\\C:\\project\\file.zip', '\\\\.\\PhysicalDrive0', 'C:\\project\\file.zip:secret', 'file.zip', 'C:\\project\\file\0.zip'])('refuses ambiguous/device/stream Windows syntax %s', value => {
  expect(isArtifactSourcePath(value, path.win32)).toBe(false);
});

it('enforces type, emptiness, and exact 32768-byte path length boundaries in isArtifactSourcePath', () => {
  expect(isArtifactSourcePath(null, path.posix)).toBe(false);
  expect(isArtifactSourcePath(42, path.posix)).toBe(false);
  expect(isArtifactSourcePath('', path.posix)).toBe(false);
  expect(isArtifactSourcePath('/' + 'a'.repeat(32_767), path.posix)).toBe(true);
  expect(isArtifactSourcePath('/' + 'a'.repeat(32_768), path.posix)).toBe(false);
});

it.skipIf(process.platform === 'win32')('refuses the literal-backslash sibling escape in both Files sandbox and source freeze without reading bytes', async () => {
  state.project = path.join(state.root, 'allowed'); await fs.promises.mkdir(state.project);
  await fs.promises.mkdir(path.join(state.root, 'existing'));
  const sibling = path.join(state.root, 'existing\\..\\allowed'); await fs.promises.mkdir(sibling);
  const escaped = path.join(sibling, 'notes.txt'); await fs.promises.writeFile(escaped, 'Must never leave sibling');
  const open = vi.spyOn(fs.promises, 'open');
  await expect(assertAllowedPath(escaped, { redactPath: true })).rejects.toThrow('Access denied');
  await expect(freezeHandoffArtifact({ source: escaped, stagingRoot: sent, id: randomUUID(), current() {},
    authorize: resolved => assertAllowedPath(resolved, { redactPath: true }) })).rejects.toThrow('Access denied');
  expect(open).not.toHaveBeenCalled(); expect(await fs.promises.readdir(sent)).toEqual([]);
  mode('allow'); expect((await call({ path: escaped, machine: B })).isError).toBe(true); expect(state.calls).toEqual([]);
  expect(isArtifactSourcePath(escaped)).toBe(false);
});

it('does not log token-bearing denied source paths', async () => {
  mode('allow'); const token = 'glpat-' + 'SyntheticDiagnosticToken123456';
  source = path.join(state.root, token, 'file.txt'); await fs.promises.mkdir(path.dirname(source)); await fs.promises.writeFile(source, 'Outside');
  const result = await call(); expect(result.isError).toBe(true); expect(JSON.parse(text(result)).code).toBe('refused');
  expect(appLog).toHaveBeenCalledWith('core:file', 'error', 'Path access denied: outside allowed directories', { meta: { reason: 'outside_allowed_directories' } });
  expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(token); expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(source);
});
