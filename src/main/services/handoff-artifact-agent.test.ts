/** Real registry/Ask-first/source sandbox/frozen bytes/journal; synthetic peers, transport and human answers. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentGrantChanges } from '../../shared/agent-grant-changes';
import type { AnnexPeer } from '../../shared/types';
import type { HumanArtifactService } from './handoff-artifact-service';
const state = vi.hoisted(() => ({ root: '', project: '', changes: undefined as AgentGrantChanges | undefined, revision: 0,
  peers: [] as AnnexPeer[], host: undefined as HumanArtifactService | undefined, calls: [] as Record<string, unknown>[] }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => state.root } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./project-store', () => ({ list: async () => [{ id: 'project', name: 'Project', path: state.project }], peekProjects: async () => [] }));
vi.mock('./agent-config', () => ({ getDurableConfig: async (_p: string, id: string) => ({ name: id === 'dispatcher' ? 'My Dispatcher' : 'File agent' }) }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantChanges: () => state.changes, getAgentGrantRevision: () => String(state.revision) }));
vi.mock('./annex-peers', async original => ({ ...await original<typeof import('./annex-peers')>(), listPeers: () => state.peers, getPeer: (id: string) => state.peers.find(p => p.fingerprint === id) }));
vi.mock('./handoff-artifact-host', () => ({ artifactHost: () => state.host,
  artifactPeerOwner: (p: AnnexPeer | undefined) => p?.kind === 'desktop' && p.role === 'member' && p.tlsCertificateFingerprint ? `saved-owner-${p.fingerprint}` : undefined }));
vi.mock('./dispatcher/dispatcher-settings', async original => ({ ...await original<typeof import('./dispatcher/dispatcher-settings')>(), isDispatcherEnabled: () => true }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn(async () => 'delivered') }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
import { HumanArtifactService as Service } from './handoff-artifact-service';
import { HandoffArtifactStore } from './handoff-artifact-store';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { HANDOFF_ARTIFACT_LIMITS, HANDOFF_ARTIFACT_TRANSFER } from '../../shared/handoff-artifacts';
import { captureArtifactAgentAuthority, isArtifactSourcePath, resolveArtifactComputer } from './handoff-artifact-agent';
import { registerHandoffArtifactTools } from './clubhouse-mcp/tools/handoff-artifact-tools';
import { callTool, _resetForTesting } from './clubhouse-mcp/tool-registry';
import { agentRegistry } from './agent-registry';
import { setMcpCaller } from './clubhouse-mcp/mcp-call-gate';
import { setDispatcherAgent } from './clubhouse-mcp/dispatcher-gate';
import { _resetGrantRequestsForTesting, listGrantRequests } from './grant-requests';
import { answerGrantRequest } from './grant-request-answers';
import { withSettingsSurface } from './settings-audit';
import { assertAllowedPath } from './path-sandbox';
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
  state.peers = [{ fingerprint: B, alias: 'Studio', kind: 'desktop', role: 'member', tlsCertificateFingerprint: 'pin' } as AnnexPeer];
  _resetForTesting(); _resetGrantRequestsForTesting();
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
  _resetForTesting(); _resetGrantRequestsForTesting(); await removeTestTempDir(state.root);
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
it('holds the exact grant/caller continuity for later frozen reads, including revoke and restore', async () => {
  mode('allow'); const result = await call(), offer = JSON.parse(text(result)); mode('off'); mode('allow');
  await expect(state.host!.transfer({ machine: B, owner: `saved-owner-${B}`, current() {} }, { op: 'manifest', id: offer.id })).rejects.toMatchObject({ code: 'refused' });
});
it('never accepts human references, remote destinations, actor claims or multiple files', async () => {
  mode('allow');
  for (const extra of [{ reference: 'human-reference' }, { destination: '/remote/path' }, { actor: 'human' }, { paths: [source] }]) expect((await call({ ...args(), ...extra })).isError).toBe(true);
  expect(state.calls).toEqual([]); expect(await fs.promises.readdir(sent)).toEqual([]);
});
it('direct calls cannot manufacture Ask authority', async () => {
  await expect(captureArtifactAgentAuthority('agent', args())).rejects.toMatchObject({ code: 'refused' });
});
it('requires an unambiguous paired desktop and detects replacement pairing', () => {
  const destination = resolveArtifactComputer('Studio'); state.peers[0].tlsCertificateFingerprint = undefined;
  expect(() => destination.current()).toThrow(HandoffArtifactError);
  expect(() => resolveArtifactComputer('Studio')).toThrow(HandoffArtifactError);
  state.peers[0].tlsCertificateFingerprint = 'pin'; state.peers[0].kind = 'phone'; expect(() => resolveArtifactComputer('Studio')).toThrow(HandoffArtifactError);
  state.peers[0].kind = 'desktop'; state.peers.push({ ...state.peers[0], fingerprint: A }); expect(() => resolveArtifactComputer('Studio')).toThrow(HandoffArtifactError);
});
it('uses the actual UI Files sandbox for the resolved final native path', async () => {
  await expect(assertAllowedPath(source)).resolves.toBeUndefined(); await expect(assertAllowedPath(path.join(state.root, 'other.txt'))).rejects.toThrow('Access denied');
});
it.each(['C:\\work\\project\\file.zip', 'C:/work/project/file.zip', '\\\\server\\share\\project\\file.zip'])('accepts Windows absolute file syntax %s', value => {
  expect(isArtifactSourcePath(value, path.win32)).toBe(true);
});
it.each(['C:file.zip', '\\file.zip', '\\\\?\\C:\\project\\file.zip', '\\\\.\\PhysicalDrive0', 'C:\\project\\file.zip:secret', 'file.zip', 'C:\\project\\file\0.zip'])('refuses ambiguous/device/stream Windows syntax %s', value => {
  expect(isArtifactSourcePath(value, path.win32)).toBe(false);
});

import { freezeHandoffArtifact } from './handoff-artifact-files';
import { appLog } from './log-service';
import { randomUUID } from 'crypto';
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
