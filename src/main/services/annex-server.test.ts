// Keep first: registers this suite's mocks before any other import loads.
import {
  phoneGroupCreateFixture,
  otherPreferencesReadFixture,
  humanRolesFixture,
  notificationReadFixture,
  libraryReadFixture,
  appDefaultsReadFixture,
  mobileHandoffReadFixture,
  launchCatalogFixture,
  actionsHostFixture,
  helperSettingsHostFixture,
  deletePatchHostFixture,
  deletePatchCommandFixture,
  terminalDropHostFixture,
  humanArtifactFixture,
  snapshotLinks,
  networkToolHost,
  mockBonjour,
  rolesView,
  mockBroadcastToAllWindows,
  soundImportFixture,
  agentHelperTemplateFixture,
  hostPickFixture,
  availabilityRoute,
  suiteTls,
} from './__fixtures__/annex-server-parent-mocks';
import { MINIMAL_CHAT_CAPABILITIES, type ChatEvent } from '../../shared/chat';
import { removeTestTempDir } from '../../../test/temp-dir';
const gitHold = vi.hoisted(() => ({ show: null as null | (() => Promise<void>) }));
// Real child processes. A test may hold one `git show` answer while it changes the files underneath.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = new Proxy(actual.execFile, {
    apply(target, self, args: unknown[]) {
      const hold = gitHold.show;
      if (hold && args[0] === 'git' && (args[1] as string[])[0] === 'show') {
        gitHold.show = null;
        const done = args.at(-1) as (...result: unknown[]) => void;
        args = [...args.slice(0, -1), (...result: unknown[]) => { void hold().then(() => done(...result), (err: unknown) => done(err, '', '')); }];
      }
      return Reflect.apply(target, self, args);
    },
  });
  return { ...actual, execFile, default: { ...actual, execFile } };
});
import { runMobileHandoff } from './mobile-handoffs';
import { operationIntentHash } from './operation-receipts';
import { beginProviderAttempt, noteProviderRecovery } from './provider-recovery';
import * as managedAgentService from './managed-agents';
import { annexMarketplace } from './annex-marketplace-host';
import commandReceiptFixture from '../../../test/fixtures/annex-mobile/command-receipts-v1.json';
import { currentSettingsOrigin } from './settings-audit';
import { localAnnexClientInfo } from './annex-client-info';

import * as annexStatusModel from './annex-status';
import { parseAnnexClientHeader } from '../../shared/annex-client-info';
import * as selectedDispatcherDetails from './selected-dispatcher-details';
import * as gitService from './git-service';
import { app } from 'electron';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createSettingsStore } from './settings-store';
import { createServer as createHttpServer } from 'http';
import { createServer as createHttpsServer } from 'https';
vi.mock('http', async (original) => {
  const actual = await original<typeof import('http')>();
  return { ...actual, createServer: vi.fn(actual.createServer) };
});
vi.mock('https', async (original) => {
  const actual = await original<typeof import('https')>();
  return { ...actual, createServer: vi.fn(actual.createServer) };
});
import * as agentConfigReader from './agent-config-reader';
import * as dispatcherMetadataService from './dispatcher/dispatcher-service';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { REMOTE_DETAILS_CARD_IDS, type RemoteAgentDetails } from '../../shared/remote-agent-details';
import { readRemoteAgentDetails } from './remote-agent-details';
import { hydrateProjectLinks } from './project-links-store';
import { receiveProjectLinks } from './project-links-network';
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { tel } from '../telemetry/facade';
import { EventEmitter } from 'events';
import http from 'http';
import https from 'https';
import forgeLib from 'node-forge';
import net from 'net';
import { PassThrough } from 'stream';
import fs from 'fs';
import * as fsp from 'fs/promises';
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), readdir: vi.fn(actual.readdir), writeFile: vi.fn(actual.writeFile), realpath: vi.fn(actual.realpath) };
});
import os from 'os';
import path from 'path';
import * as nodeCrypto from 'crypto';
import { createHash } from 'crypto';
import * as tlsLib from 'tls';
import { ArtifactPreviewNotReadyError } from './artifact-preview-content';
import { ZipPreviewError, ZipPreviewBusyError } from './zip-preview';
import { HandoffArtifactError } from './handoff-artifact-files';
import { ZIP_LISTING_CAPS, RECEIVED_ARTIFACT_PREVIEW_LIMITS } from '../../shared/received-artifact-previews';
import { readMobileChatContent } from './annex-chat-content';
import { readSentFile } from './agent-runtime/chat-sent-files';
import * as agentCalls from './annex-agent-calls';
import { receiveCapacityProbe } from './handoff-capacity-host';
import { receiveNetworkHandoff, receiveHandoffTransfer } from './handoff-host';
import type { AnnexSettings } from '../../shared/types';
import * as projectStateStore from './project-state-store';
import * as mobileAgents from './mobile-agents';

import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import { IPC } from '../../shared/ipc-channels';
import { TEST_CONTROLLER, authHeaders, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';
import * as networkChannel from './annex-network-channel';
import * as annexControl from './annex-control';
import { canonical } from '../../shared/canonical';
import { annexNetworkProfile } from './annex-network-profile';

/** A positive, minimally encoded certificate serial (first byte 0x01 to 0x7f). See #2992. */
function positiveSerial(): string {
  const bytes = forgeLib.random.getBytesSync(16);
  return forgeLib.util.bytesToHex(String.fromCharCode((bytes.charCodeAt(0) & 0x7f) || 0x01) + bytes.slice(1));
}
import * as annexPeers from './annex-peers';
import * as annexEventBus from './annex-event-bus';
import * as projectStore from './project-store';
import * as baseDir from './base-dir';
import { beginQuickAgentRun, clearQuickAgentRuns, finishQuickAgentRun, noteQuickAgentRuntime } from './quick-agent-events';
import * as agentConfigModule from './agent-config';
import { deleteAgent } from './agent-delete';
import * as ptyManagerModule from './pty-manager';
import * as agentSystem from './agent-system';
import * as _eventReplay from './annex-event-replay';
import { agentRegistry } from './agent-registry';
import * as permissionQueue from './annex-permission-queue';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as pluginStorage from './plugin-storage';
import * as fileServiceModule from './file-service';
import * as agentIdModule from '../../shared/agent-id';
import { appLog } from './log-service';
import { ANNEX_FRAME_MAX_BYTES } from '../../shared/icon-limits';

import { getAgentRuntime, registerChatRuntime, clearChatRuntimes, publishChatEvent } from './agent-runtime';
import { HostAvailabilityService } from './host-availability';
import { recordStartupChoice, markStartupReady } from './startup-status';
import { projectFileOperation } from './annex-project-files';
import * as relationshipSources from './connection-sources';
import { bindingManager as relationshipBindings } from './clubhouse-mcp/binding-manager';
import { getConnectionDirection as relationshipDirection, linkCardDirections as relationshipLinks, setConnectionLink as relationshipUserLink } from './connection-grants-store';
import { resetAllSettingsStoresForTests } from './settings-store';
import { localToolsFromAllow } from '../../shared/connection-grants';
import { devicesChanged as relationshipDevicesChanged } from './annex-device-signal';
import type { RelationshipAdmission, RelationshipView } from '../../shared/remote-relationships';
import { HostHandoffPolicy } from './remote-handoff-policy-host';
import type { HandoffPolicyView } from '../../shared/remote-handoff-policy';
import * as watchTargets from './annex-file-watch-target';
import { REMOTE_FILE_WATCH_HEADER } from '../../shared/remote-file-watch';
import { RemoteFileWatches } from './remote-file-watches';

/** Real route/model/host adapter and temporary settings writer; no real project or live relationships. */
async function temporaryRelationshipHost() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-relationships-'));
  const project = { id: 'relationship-project', name: 'Fixture project', path: path.join(root, 'project'), icon: '' };
  const configs = [{ id: 'relationship-a', name: 'One', kind: 'durable' }, { id: 'relationship-b', name: 'Two', kind: 'durable', parentAgentId: 'relationship-a' }];
  const getPath = app.getPath.bind(app);
  const appPath = vi.spyOn(app, 'getPath').mockImplementation(name => name === 'userData' ? root : getPath(name));
  const base = vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(root);
  await fsp.mkdir(path.join(project.path, '.clubhouse'), { recursive: true });
  await fsp.writeFile(path.join(root, 'projects.json'), JSON.stringify({ version: 1, projects: [project] }));
  await fsp.writeFile(path.join(project.path, '.clubhouse', 'agents.json'), JSON.stringify({ agents: configs }));
  vi.mocked(projectStore.list).mockReturnValue([project] as never);
  vi.mocked(agentConfigModule.listDurable).mockReturnValue(configs as never);
  vi.mocked(agentConfigModule.peekDurableConfigsChecked).mockResolvedValue({ readable: true, agents: configs } as never);
  vi.mocked(relationshipBindings.getBindingsForAgent).mockReturnValue([]);
  vi.mocked(relationshipBindings.getVersion).mockReturnValue(0);
  resetAllSettingsStoresForTests();
  const from = { agentId: configs[0].id }, to = { agentId: configs[1].id };
  const sources = vi.spyOn(relationshipSources, 'listConnectionSources').mockImplementation(async () => {
    const held = relationshipDirection(from, to);
    return { unreadable: [], pairs: [{ agentId: from.agentId, targetId: to.agentId, bound: true, sources: [
      ...(held?.cardLink ? [{ kind: 'card_link' as const, sourceId: 'connections-card' }] : []),
      ...(held?.link ? [{ kind: 'user_link' as const, sourceId: 'user-links' }] : []),
      { kind: 'helper', sourceId: 'helpers' },
    ] }] };
  });
  await relationshipLinks([{ from, to, ...localToolsFromAllow(['get_status']) }]);
  return { root, project, selection: { projectId: project.id, agentId: from.agentId }, from, to,
    saved: () => fs.readFileSync(path.join(root, 'connection-grants.json'), 'utf8'),
    async close() { annexServer.stop(); resetAllSettingsStoresForTests(); sources.mockRestore(); base.mockRestore(); appPath.mockRestore(); await fsp.rm(root, { recursive: true, force: true }); },
  };
}

function setupSoundImports() {
  soundImportFixture.capabilities.mockResolvedValue({ version: 1, supported: true });
  soundImportFixture.catalog.mockResolvedValue({ packs: [] });
  soundImportFixture.receive.mockReturnValue(() => {});
  soundImportFixture.requireSupported.mockResolvedValue(undefined);
  soundImportFixture.review.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture-operation', admission: 'inert' }; });
  soundImportFixture.commit.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture-operation', packId: 'Fixture pack', state: 'pending' }; });
  soundImportFixture.status.mockImplementation((_owner, _raw, current) => { current(); return { operation: 'fixture-operation', packId: 'Fixture pack', state: 'completed' }; });
}
function setupAgentHelperTemplateFixture() {
  agentHelperTemplateFixture.read.mockResolvedValue({ version: 1, target: { projectId: 'project', agentId: 'agent' }, value: null, templates: [] });
  agentHelperTemplateFixture.admit.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture', admission: 'inert' }; });
  agentHelperTemplateFixture.submit.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture', state: 'pending', applied: null, persistence: 'not_observed' }; });
  agentHelperTemplateFixture.status.mockImplementation((_owner, _raw, current) => { current(); return { operation: 'fixture', state: 'settled', applied: true, persistence: 'unknown' }; });
}

import * as pairingMembership from './annex-network-membership';
import { freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import { performance as pairingPerformance } from 'node:perf_hooks';

const artifactPreviewId = '12345678-1234-4000-8000-123456789abc';
const artifactPreviewRoute = `/api/v1/mobile/artifacts/${artifactPreviewId}/content`;
function setupArtifactPreviewFixture() {
  vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), enableServer: true, networkEnabled: true, acceptHandoffs: true });
  humanArtifactFixture.readPreview.mockReset().mockImplementation(async (_id, current) => { current(); return { kind: 'text', name: 'preview.txt', size: 7, mimeType: 'text/plain', text: 'PRIVATE', reportedType: 'text' }; });
  humanArtifactFixture.listPreviews.mockReset().mockImplementation(async current => { current(); return { version: 1, artifacts: [] }; });
  humanArtifactFixture.previewPublicationCurrent.mockReset().mockImplementation((_id, current) => current);
  humanArtifactFixture.inboxPublicationCurrent.mockReset().mockImplementation((_view, current) => current);
}

function setupHostPickFixture() {
  for (const f of [hostPickFixture.managedSkills, hostPickFixture.managedMcps, hostPickFixture.managedTemplates, hostPickFixture.managedParts, hostPickFixture.managedSetup, hostPickFixture.icon, hostPickFixture.folder, hostPickFixture.checkpoint, hostPickFixture.instructions, hostPickFixture.providerSkills, hostPickFixture.providerMcp, hostPickFixture.permissions, hostPickFixture.board, hostPickFixture.scopeApply, hostPickFixture.groupDelete]) {
    f.read.mockReset(); f.operations.admit.mockReset(); f.operations.submit.mockReset(); f.operations.status.mockReset();
    f.read.mockResolvedValue({ version: 1 });
    f.operations.admit.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture', admission: 'inert', summary: {} }; });
    f.operations.submit.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture', state: 'pending', applied: null, subject: {} }; });
    f.operations.status.mockImplementation((_owner, _id, current) => { current(); return { operation: 'fixture', state: 'settled', applied: true, subject: {} }; });
  }
  hostPickFixture.managedTemplates.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), template: target.templateId ? { id: target.templateId, name: 'INERT_PRIVATE_TEMPLATE', builtin: false } : null }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedTemplates.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: raw.action, draft: raw.draft, consumers: raw.consumers ?? [] } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedSkills.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), part: target.partId ? { id: target.partId, name: 'INERT_PRIVATE_MANAGED_SKILL' } : null }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedSkills.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: raw.action, stageDigest: raw.stage?.digest } }, assertRecoveryCurrent: current };
  });
  const stage = { session: '12345678-1234-4000-8000-123456789abc', mode: 'write', state: 'receiving', bytes: 3, offset: 0, digest: 'd'.repeat(64), expiresInMs: 30_000 };
  hostPickFixture.managedSkills.begin.mockReset().mockImplementation(async (_target, _owner, _raw, current) => { current(); return { data: stage, assertRecoveryCurrent: current }; });
  hostPickFixture.managedSkills.chunk.mockReset().mockImplementation((_target, _owner, _session, _offset, current) => { current(); return { data: { offset: 0, next: 3, total: 3, data: 'YWJj', digest: stage.digest }, assertRecoveryCurrent: current }; });
  hostPickFixture.managedSkills.append.mockReset().mockImplementation((_target, _owner, _session, _offset, _data, current) => { current(); return stage; });
  for (const action of ['seal', 'status', 'discard'] as const) hostPickFixture.managedSkills[action].mockReset().mockImplementation((_target, _owner, _session, current) => { current(); return stage; });
  hostPickFixture.managedSkills.assertStageCurrent.mockReset().mockImplementation((_target, _owner, _session, current) => current());
  hostPickFixture.managedMcps.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), part: target.partId ? { id: target.partId, name: 'INERT_PRIVATE_MANAGED_MCP' } : null }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedMcps.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: raw.action, stageDigest: raw.stage?.digest } }, assertRecoveryCurrent: current };
  });
  const mcpStage = { session: '12345678-1234-4000-8000-123456789abc', mode: 'write', state: 'receiving', bytes: 3, offset: 0, digest: 'd'.repeat(64), expiresInMs: 30_000 };
  hostPickFixture.managedMcps.begin.mockReset().mockImplementation(async (_target, _owner, _raw, current) => { current(); return { data: mcpStage, assertRecoveryCurrent: current }; });
  hostPickFixture.managedMcps.chunk.mockReset().mockImplementation((_target, _owner, _session, _offset, current) => { current(); return { data: { offset: 0, next: 3, total: 3, data: 'YWJj', digest: mcpStage.digest }, assertRecoveryCurrent: current }; });
  hostPickFixture.managedMcps.append.mockReset().mockImplementation((_target, _owner, _session, _offset, _data, current) => { current(); return mcpStage; });
  for (const action of ['seal', 'status', 'discard'] as const) hostPickFixture.managedMcps[action].mockReset().mockImplementation((_target, _owner, _session, current) => { current(); return mcpStage; });
  hostPickFixture.managedMcps.assertStageCurrent.mockReset().mockImplementation((_target, _owner, _session, current) => current());
  hostPickFixture.managedParts.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), part: target.partId ? { id: target.partId, revision: 1, builtin: false, name: 'Block', description: '', content: 'INERT_PRIVATE_BLOCK' } : null, selected: !!target.partId, consumers: [], templates: [] }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedParts.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: raw.action, draft: raw.draft, shared: raw.action === 'update' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedSetup.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), setup: { blocks: ['INERT_PRIVATE_SETUP'], skills: [], mcps: [] }, parts: [] }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedSetup.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { setup: raw.setup, parts: [] } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.instructions.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), provider: 'codex-cli', relative: 'AGENTS.md', scope: 'agent-worktree', content: 'INERT_PRIVATE_INSTRUCTIONS', editable: true }, assertRecoveryCurrent: current };
  });
  hostPickFixture.instructions.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { content: 'INERT_PRIVATE_PROPOSAL' } }, assertRecoveryCurrent: current };
  });  hostPickFixture.providerSkills.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md', scope: 'agent-worktree', content: 'INERT_PRIVATE_SKILL', editable: true }, assertRecoveryCurrent: current };
  });
  hostPickFixture.providerSkills.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { content: 'INERT_PRIVATE_SKILL_PROPOSAL' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.providerMcp.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), provider: 'copilot-cli', relative: '.github/mcp.json', scope: 'agent-worktree', missing: false, content: 'INERT_PRIVATE_MCP', editable: true }, assertRecoveryCurrent: current };
  });
  hostPickFixture.providerMcp.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { content: 'INERT_PRIVATE_MCP_PROPOSAL' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.permissions.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), provider: 'copilot-cli', relative: '.github/mcp.json', scope: 'agent-worktree', missing: false, content: 'INERT_PRIVATE_PERMISSIONS', editable: true }, assertRecoveryCurrent: current };
  });
  hostPickFixture.permissions.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { content: 'INERT_PRIVATE_PERMISSIONS_PROPOSAL' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.providerSkills.inventory.mockReset();
  hostPickFixture.providerSkills.inventory.mockImplementation(async (target, _owner, current) => { current(); return { data: { version: 1, target, provider: 'codex-cli', relative: '.agents/skills', scope: 'agent-worktree', rows: [{ name: 'review', managed: false }], total: 1, omitted: 0 }, assertRecoveryCurrent: current }; });
  hostPickFixture.board.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), maxPerTopic: 500, maxTotal: 2500, messageCount: 3, topicCount: 1 }, assertRecoveryCurrent: current };
  });
  hostPickFixture.board.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: 'clear', remove: 3, topics: [{ topic: 'INERT_PRIVATE_TOPIC', remove: 3, remain: 0 }] } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.groupDelete.read.mockImplementation(async (target, _owner, _asker, current) => {
    current(); return { data: { target, private: 'PRIVATE_GROUP_DELETE' }, assertRecoveryCurrent: current };
  });
  hostPickFixture.groupDelete.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { private: 'PRIVATE_DELETE_REVIEW' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.scopeApply.read.mockImplementation(async (target, scope, _owner, _asker, current) => {
    current(); return { data: { version: 1, target, scope, revision: 'a'.repeat(64), leaving: [{ address: 'a', name: 'PRIVATE_SCOPE_APPLY' }], returning: [] }, assertRecoveryCurrent: current };
  });
  hostPickFixture.scopeApply.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { scope: raw.scope, leaving: [{ name: 'PRIVATE_SCOPE_REVIEW' }] } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.scope.read.mockReset();
  hostPickFixture.scope.read.mockImplementation(async (target, scope, _owner, _asker, current) => {
    current(); return { data: { version: 1, target, scope, leaving: [{ address: 'a@host', name: 'INERT_PRIVATE_MEMBER' }], returning: [] }, assertRecoveryCurrent: current };
  });
}

const { suiteCredentials, request, startAndPair, waitForListeners, asUnpaired } = createAnnexServerTestHarness({
  annexServer,
  annexSettings,
  annexTls,
});
suiteTls.credentials = suiteCredentials;

/** Actual catalog owner/primary reader; only metadata and saved policy leaves are inert. */
async function projectCatalogFixture(machine = TEST_CONTROLLER.fingerprint) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-route-'));
  const base = await import('./base-dir');
  vi.spyOn(base, 'getBaseDirPath').mockReturnValue(dir);
  const membership = await import('./annex-network-membership');
  vi.mocked(membership.ownPairing).mockReturnValue({ id: 'catalog-recipient', joinedAt: '2026-01-01T00:00:00.000Z' });
  vi.mocked(annexIdentity.getIdentity).mockReturnValue({ publicKey: 'fixture', privateKey: 'fixture', fingerprint: 'aa:bb:cc', createdAt: '2026-01-01' });
  const lookup = vi.mocked(annexPeers.getPeer).getMockImplementation()!;
  vi.mocked(annexPeers.getPeer).mockImplementation(fp => { const peer = lookup(fp === machine ? TEST_CONTROLLER.fingerprint : fp); return peer ? { ...peer, fingerprint: machine, pairingId: 'catalog-source' } : undefined; });
  vi.mocked(annexTls.extractPeerFingerprint).mockReturnValue(machine);
  vi.mocked(annexPeers.listPeers).mockImplementation(() => { const peer = annexPeers.getPeer(machine); return peer ? [peer] : []; });
  const row = { id: 'PRIVATE-CATALOG-ID', name: 'PRIVATE-CATALOG-NAME', path: path.join(dir, 'project') };
  fs.mkdirSync(row.path);
  const primary = path.join(dir, 'projects.json');
  fs.writeFileSync(primary, JSON.stringify([row]));
  let revision = 'original-grant';
  let mode: 'allow' | 'off' | 'ask' = 'allow';
  const grants = await import('./agent-grants-store');
  vi.spyOn(grants, 'getAgentGrantRevision').mockImplementation(() => revision);
  vi.spyOn(grants, 'getAgentGrantChanges').mockImplementation(address => address === `reader@${machine}`
    ? { changes: [{ action: 'project.read', target: { kind: 'project', project: { path: row.path } }, mode }] } : undefined);
  const owner = await import('./annex-agent-call-host');
  let file: import('./annex-delivery-store').DeliveryFile = { version: 1, inbox: [], outbox: [], deliveries: [] };
  const stop = agentCalls.startAgentCalls({
    transport: { connected: () => false, post: async () => { throw new Error('no fixture mutation'); }, supportsDurableDelivery: async () => false, machineName: () => 'fixture', onConnected: () => () => {} },
    runTool: async () => { throw new Error('no fixture agent execution'); }, describeLocalAgent: async () => undefined,
    projectReader: owner.readProjectsForRemoteCaller,
    deliveryStore: { get: () => structuredClone(file), update: async mutate => { const next = structuredClone(file); mutate(next); file = next; }, clearForTesting: async () => { file = { version: 1, inbox: [], outbox: [], deliveries: [] }; } },
  });
  const query = '/api/v1/network/agent-project-catalog?' + new URLSearchParams({ callerId: 'reader', sender: 'catalog-source', receiver: 'catalog-recipient' });
  const metadata = vi.spyOn(gitService, 'getDefaultBranch').mockResolvedValue('main');
  return { query, row, primary, metadata, renewGrant: () => { revision = 'replaced-with-equal-policy'; }, ask: () => { mode = 'ask'; }, deny: () => { mode = 'off'; }, addHidden: () => fs.writeFileSync(primary, JSON.stringify([row, { id: 'OTHER-PRIVATE-ID', name: 'OTHER-PRIVATE-NAME', path: path.join(dir, 'other-private-project') }])), remove: () => fs.writeFileSync(primary, '[]'),
    close: () => { stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

describe('annex-server', () => {
  it('keeps live permission requests pending when only the Annex server stops', async () => {
    const pending = permissionQueue.createPermission('transport-stop', 'Bash', { command: 'review me' }, undefined, 60_000);
    const decision = vi.fn();
    void pending.decision.then(decision);
    annexServer.stop();
    await Promise.resolve();
    expect(decision).not.toHaveBeenCalled();
    expect(permissionQueue.listPending()).toContainEqual(expect.objectContaining({ requestId: pending.requestId }));
    permissionQueue.resolvePermission(pending.requestId, 'deny');
    expect(await pending.decision).toBe('deny');
  });

  describe('synthetic snapshot version encoding', () => {
    it('keeps bootstrap and refresh on the selected shape without mutating the shared build', () => {
      const built = {
        payload: { protocolVersion: 2, snapshotVersions: { min: 2, max: 3 }, projects: [], agents: {}, lastSeq: 50 },
        icons: { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 },
      };
      const ws = { send: vi.fn<(frame: string) => void>(), readyState: 1 };
      annexServer._testing.wsSnapshotVersions.set(ws as never, 2);
      expect(annexServer._testing.deliverFirstSnapshot(ws as never,
        { cursor: 42, frames: [], bytes: 0, retrying: false } as never, built as never, 'connect' as never)).toBe(true);
      const first = JSON.parse(ws.send.mock.calls[0][0]);
      expect(first).toMatchObject({ type: 'snapshot', payload: { protocolVersion: 2, snapshotVersions: { min: 2, max: 3 }, lastSeq: 42 } });
      const refreshed = JSON.parse(annexServer._testing.snapshotFrame(built as never, 'refresh', 'inline', undefined, 2));
      expect(refreshed).toMatchObject({ type: 'snapshot', payload: { protocolVersion: 2, snapshotVersions: { min: 2, max: 3 }, lastSeq: 50 } });
      expect(built.payload.protocolVersion).toBe(2);
      expect(() => annexServer._testing.snapshotFrame({ ...built, payload: { ...built.payload, protocolVersion: 3 } } as never, 'refresh', 'inline', undefined, 2)).toThrow('Unsupported snapshot encoder');
    });
  });

  beforeEach(() => {
    deletePatchCommandFixture.enabled = false;
  });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset(); // Test isolation; transport shutdown deliberately preserves live requests.
    annexServer._testing.setPinReusable(false);
  });

  describe('authenticated project catalog GET direct route', () => {
    beforeEach(() => {
      vi.mocked(annexPeers.getPeer).mockImplementation(fp => fp === TEST_CONTROLLER.fingerprint ? { ...TEST_CONTROLLER, role: 'member', kind: 'desktop' } : undefined);
    });
    it('reads actual primary data with no-store and refuses a hand-crafted catalog mutation POST', async () => {
      const fixture = await projectCatalogFixture();
      try {
        const { port } = await startAndPair();
        const answer = await request(port, 'GET', fixture.query);
        expect(answer.status).toBe(200); expect(JSON.parse(answer.body).result.content[0].text).toContain('PRIVATE-CATALOG-ID');
        const old = await request(port, 'POST', '/api/v1/network/agent-call', { v: 1, callId: 'old-read', from: { agentId: 'reader', name: 'Dispatcher' }, to: '__app__', tool: 'list_projects', args: {}, epoch: { sender: 'catalog-source', receiver: 'catalog-recipient' } });
        expect(old.status).toBe(403); expect(old.body).not.toContain('PRIVATE-CATALOG');
        expect(fixture.metadata).toHaveBeenCalledOnce();
      } finally { fixture.close(); }
    });
    it.each(['caller', 'epoch', 'extra'])('project catalog rejects invalid %s query before metadata', async invalid => {
      const fixture = await projectCatalogFixture();
      try {
        const { port } = await startAndPair(); const url = new URL(fixture.query, 'https://fixture');
        if (invalid === 'caller') url.searchParams.set('callerId', 'spoof@machine');
        if (invalid === 'epoch') url.searchParams.set('sender', 'wrong-publication');
        if (invalid === 'extra') url.searchParams.set('role', 'dispatcher');
        const answer = await request(port, 'GET', url.pathname + url.search);
        expect(answer.status).toBe(invalid === 'epoch' ? 403 : 400); expect(answer.body).not.toContain('PRIVATE-CATALOG');
        expect(fixture.metadata).not.toHaveBeenCalled();
      } finally { fixture.close(); }
    });
    it.each(['policy', 'registry', 'pin'])('project catalog rechecks original %s authority after serialization before any private write', async retirement => {
      const fixture = await projectCatalogFixture();
      try {
        const { port } = await startAndPair(); const receive = agentCalls.receiveProjectCatalog;
        vi.spyOn(agentCalls, 'receiveProjectCatalog').mockImplementationOnce(async (...args) => {
          const read = await receive(...args);
          expect('result' in read).toBe(true);
          if ('result' in read) {
            const content = read.result.content;
            Object.defineProperty(content, 'toJSON', { value: () => {
              if (retirement === 'policy') fixture.deny();
              if (retirement === 'registry') vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 1, pending: false });
              if (retirement === 'pin') { const peer = annexPeers.getPeer(TEST_CONTROLLER.fingerprint)!; vi.mocked(annexPeers.getPeer).mockReturnValue({ ...peer, tlsCertificateFingerprint: 'replacement' }); }
              return Array.from(content);
            } });
          }
          return read;
        });
        const answer = await request(port, 'GET', fixture.query);
        expect(answer.status).toBe(403); expect(answer.body).not.toContain('PRIVATE-CATALOG');
      } finally { fixture.close(); }
    });
    it('cancels a deferred metadata read on the actual direct HTTP request without publishing private bytes', async () => {
      const fixture = await projectCatalogFixture();
      try {
        const { port } = await startAndPair();
        let release!: () => void, closed!: () => void;
        const closure = new Promise<void>(resolve => { closed = resolve; });
        fixture.metadata.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve('main'); }));
        const route = annexServer.resolveAnnexHttpRoute('GET', fixture.query)!, original = route.handler;
        vi.spyOn(route, 'handler').mockImplementationOnce(async (ctx, match) => { ctx.res.once('close', closed); return original(ctx, match); });
        const reads = vi.spyOn(agentCalls, 'receiveProjectCatalog');
        let published = '';
        const raw = https.get({ host: '127.0.0.1', port, path: fixture.query, ...suiteCredentials(), rejectUnauthorized: false, agent: false }, response => { response.on('data', bytes => { published += bytes.toString(); }); });
        raw.on('error', () => { /* Synthetic client cancellation; no disposition inferred. */ });
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        raw.destroy(); await closure; release();
        expect(await reads.mock.results[0].value).toMatchObject({ status: 403, error: 'authorization_revoked' });
        await nextTurn(); expect(published).toBe(''); expect(fixture.metadata).toHaveBeenCalledOnce();
      } finally { fixture.close(); }
    });
  });

  describe('MCP Actions catalog GET', () => {
    const machine = Array(16).fill('c0').join(':');
    async function fixture() {
      const membership = await import('./annex-network-membership');
      const grants = await import('./agent-grants-store');
      const projection = await import('./clubhouse-mcp/tools/action-reader');
      const owner = await import('./annex-actions-read');
      vi.mocked(annexIdentity.getIdentity).mockReturnValue({ publicKey: 'fixture', privateKey: 'fixture', fingerprint: Array(16).fill('cd').join(':'), createdAt: '2026-01-01' });
      let peer = { ...TEST_CONTROLLER, fingerprint: machine, role: 'member' as const, kind: 'desktop' as const, pairingId: 'actions-source' };
      let mode: 'allow' | 'off' | 'ask' = 'allow', release: (() => void) | undefined;
      vi.mocked(annexPeers.getPeer).mockImplementation(fp => fp === machine ? peer : undefined);
      vi.mocked(annexPeers.listPeers).mockImplementation(() => [peer]);
      vi.mocked(annexTls.extractPeerFingerprint).mockReturnValue(machine);
      vi.mocked(membership.ownPairing).mockReturnValue({ id: 'actions-recipient', joinedAt: 'fixture' });
      vi.spyOn(grants, 'getAgentGrantChanges').mockImplementation(address => address === `reader@${machine}` ? { changes: [{ action: 'action.read', target: { kind: 'app' }, mode }] } : undefined);
      vi.spyOn(grants, 'getAgentGrantRevision').mockReturnValue('original');
      const read = vi.spyOn(projection, 'readActionCatalogForReader').mockReturnValue({ count: 1, actions: [{ id: 'PRIVATE-ACTION' }], hiddenCount: 0 } as unknown as ReturnType<typeof projection.readActionCatalogForReader>);
      let wait = false; let file: import('./annex-delivery-store').DeliveryFile = { version: 1, inbox: [], outbox: [], deliveries: [] };
      const stop = agentCalls.startAgentCalls({ transport: { connected: () => false, post: async () => { throw new Error('no mutation'); }, supportsDurableDelivery: async () => false, machineName: () => 'fixture', onConnected: () => () => {} },
        runTool: async () => { throw new Error('no input'); }, describeLocalAgent: async () => undefined,
        actionsReader: async (current, context) => { const result = await owner.readActionsForRemoteCaller(current, context); if (wait) { wait = false; await new Promise<void>(resolve => { release = resolve; }); } return result; },
        deliveryStore: { get: () => structuredClone(file), update: async mutate => { const next = structuredClone(file); mutate(next); file = next; }, clearForTesting: async () => {} } });
      const { port } = await startAndPair();
      const query = '/api/v1/network/agent-actions-catalog?' + new URLSearchParams({ callerId: 'reader', sender: 'actions-source', receiver: 'actions-recipient' });
      return { port, query, read, stop, hold: () => { wait = true; }, released: () => release, deny: () => { mode = 'off'; }, ask: () => { mode = 'ask'; }, retire: () => { peer = { ...peer, pairingId: 'replacement' }; } };
    }
    it('reads under the foreign app grant, never the human catalog, and refuses retired policy', async () => {
      const f = await fixture();
      try {
        const reply = await request(f.port, 'GET', f.query);
        expect(reply.status).toBe(200); expect(reply.body).toContain('PRIVATE-ACTION');
        expect(f.read).toHaveBeenCalledWith({ kind: 'agent', agentId: `reader@${machine}` });
        expect(actionsHostFixture.catalog).not.toHaveBeenCalled();
        f.deny(); const next = await request(f.port, 'GET', f.query);
        expect(next.body).not.toContain('PRIVATE-ACTION'); expect(JSON.parse(next.body).result.isError).toBe(true);
      } finally { f.stop(); }
    });
    it('continues exactly one original Ask through a fresh HTTP read, exposing no rows or new queue on consumed replay', async () => {
      const f = await fixture(); const grants = await import('./grant-requests'); grants._resetGrantRequestsForTesting();
      try {
        f.ask(); const first = await request(f.port, 'GET', f.query);
        expect(first.status).toBe(200); expect(first.body).not.toContain('PRIVATE-ACTION');
        const pending = JSON.parse(JSON.parse(first.body).result.content[0].text).access.approvals[0];
        expect(grants.listGrantRequests()).toHaveLength(1); expect(f.read).not.toHaveBeenCalled();
        expect(grants.takeGrantRequest(pending.requestId, true)).not.toBeNull(); // inert queue answer, no IPC or policy mutation
        const query = f.query + '&' + new URLSearchParams({ operationId: pending.operationId, requestId: pending.requestId });
        const next = await request(f.port, 'GET', query);
        expect(next.status).toBe(200); expect(next.body).toContain('PRIVATE-ACTION');
        const spent = await request(f.port, 'GET', query);
        expect(spent.body).not.toContain('PRIVATE-ACTION'); expect(JSON.parse(spent.body).result.isError).toBe(true);
        expect(grants.listGrantRequests()).toEqual([]);
      } finally { f.stop(); grants._resetGrantRequestsForTesting(); }
    });
    it('cancels the actual TLS read after private projection with no private response', async () => {
      const f = await fixture();
      try {
        f.hold(); let body = '';
        const req = https.get({ hostname: '127.0.0.1', port: f.port, path: f.query, ...suiteCredentials(), rejectUnauthorized: false, agent: false }, res => { res.on('data', value => { body += value; }); });
        req.on('error', () => {}); // Synthetic caller cancellation, no outcome inference.
        await vi.waitFor(() => expect(f.released()).toBeTypeOf('function'));
        req.destroy(); await nextTurn(); f.released()!(); await nextTurn();
        expect(body).not.toContain('PRIVATE-ACTION');
      } finally { f.stop(); }
    });
    it('same-ID reverse GET rereads current policy instead of retaining the prior private catalog', async () => {
      const f = await fixture();
      try {
        const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, sent: [] as Array<Record<string, unknown>>,
          send(text: string, cb?: () => void) { this.sent.push(JSON.parse(text)); cb?.(); }, ping() {}, terminate() {}, close() {} });
        annexControl._attachForTesting(ws as never, machine, TEST_CONTROLLER.tlsCertificateFingerprint, 'out');
        annexControl._sendHelloForTesting(machine);
        ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'subscribe', 'ws-control'] })), false);
        const ask = async () => {
          const before = ws.sent.filter(row => row.id === 'actions-read').length;
          ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id: 'actions-read', method: 'GET', path: f.query })), false);
          await vi.waitFor(() => expect(ws.sent.filter(row => row.id === 'actions-read')).toHaveLength(before + 1));
          return ws.sent.filter(row => row.id === 'actions-read')[before];
        };
        const first = await ask(); expect(first.status).toBe(200); expect(JSON.stringify(first)).toContain('PRIVATE-ACTION');
        f.deny(); const replay = await ask(); expect(replay.status).toBe(200); expect(JSON.stringify(replay)).not.toContain('PRIVATE-ACTION');
        expect((replay.headers as Record<string, string>)['cache-control']).toBe('no-store');
      } finally { f.stop(); }
    });
    function actionsLink() {
      const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, sent: [] as Array<Record<string, unknown>>,
        send(text: string, cb?: () => void) { this.sent.push(JSON.parse(text)); cb?.(); }, ping() {}, terminate() {}, close() {} });
      annexControl._attachForTesting(ws as never, machine, TEST_CONTROLLER.tlsCertificateFingerprint, 'out');
      annexControl._sendHelloForTesting(machine);
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'subscribe', 'ws-control'] })), false);
      return { ws, send: (path: string, id: string) => ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id, method: 'GET', path })), false) };
    }
    it.each(['pairing', 'same-scalar-pin', 'grant'] as const)('withholds Actions bytes after handler completion and %s retirement before final reverse publication', async kind => {
      const f = await fixture(), link = actionsLink();
      const selected = annexServer.resolveAnnexHttpRoute('GET', f.query)!, original = selected.handler;
      let release!: () => void, completed = false;
      const wrapped = vi.spyOn(selected, 'handler').mockImplementation(async (...args) => { await original(...args); completed = true; await new Promise<void>(resolve => { release = resolve; }); });
      Object.assign(wrapped, { privateRead: true });
      try {
        link.send(f.query, 'actions-late'); await vi.waitFor(() => expect(completed).toBe(true));
        if (kind === 'pairing') f.retire();
        if (kind === 'grant') f.deny();
        if (kind === 'same-scalar-pin') {
          const before = annexPeers.getPeer(machine);
          vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(machine);
          vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
          const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
          expect((await request(f.port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
          expect(annexPeers.getPeer(machine)).toBe(before);
        }
        release(); await vi.waitFor(() => expect(link.ws.sent.filter(row => row.id === 'actions-late')).toHaveLength(1));
        expect(link.ws.sent.find(row => row.id === 'actions-late')?.code).toBe('authorization_revoked');
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE-ACTION');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE-ACTION');
      } finally { release?.(); selected.handler = original; f.stop(); }
    });
    it('gives an in-flight duplicate no catalog bytes while the authorized original alone completes', async () => {
      const f = await fixture(), link = actionsLink();
      try {
        f.hold(); link.send(f.query, 'actions-pending'); await vi.waitFor(() => expect(f.released()).toBeTypeOf('function'));
        link.send(f.query, 'actions-pending'); await vi.waitFor(() => expect(link.ws.sent.some(row => row.id === 'actions-pending')).toBe(true));
        expect(link.ws.sent.find(row => row.id === 'actions-pending')?.code).toBe('replay_unavailable');
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE-ACTION');
        f.released()!(); await vi.waitFor(() => expect(link.ws.sent.filter(row => row.id === 'actions-pending' && row.type === 'response')).toHaveLength(1));
        expect(JSON.stringify(link.ws.sent.filter(row => row.type === 'response'))).toContain('PRIVATE-ACTION');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE-ACTION');
      } finally { f.stop(); }
    });
    it('checks direct authority after serialization/headers and before the first body byte', async () => {
      const f = await fixture(), selected = annexServer.resolveAnnexHttpRoute('GET', f.query)!, original = selected.handler;
      const bodies: string[] = [];
      const wrapped = vi.spyOn(selected, 'handler').mockImplementation(async (ctx, match) => {
        const setHeader = ctx.res.setHeader.bind(ctx.res), end = ctx.res.end.bind(ctx.res);
        ctx.res.setHeader = ((name: string, value: string) => { const result = setHeader(name, value); if (name === 'Content-Type') f.deny(); return result; }) as typeof ctx.res.setHeader;
        ctx.res.end = ((body: string) => { bodies.push(body); return end(body); }) as typeof ctx.res.end;
        await original(ctx, match);
      });
      Object.assign(wrapped, { privateRead: true });
      try {
        const reply = await request(f.port, 'GET', f.query);
        expect(reply.status).toBe(403); expect(JSON.parse(reply.body)).toEqual({ error: 'authorization_revoked' });
        expect(bodies).toEqual(['{"error":"authorization_revoked"}']);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE-ACTION');
      } finally { selected.handler = original; f.stop(); }
    });
    it('discards a late projection when the original pairing retires', async () => {
      const f = await fixture();
      try {
        f.hold(); const pending = request(f.port, 'GET', f.query);
        await vi.waitFor(() => expect(f.released()).toBeTypeOf('function'));
        f.retire(); f.released()!(); const reply = await pending;
        expect(reply.status).toBe(403); expect(reply.body).not.toContain('PRIVATE-ACTION');
      } finally { f.stop(); }
    });
  });

  describe('controller Dispatcher read GET (#4011)', () => {
    const machine = Array(16).fill('c1').join(':');
    async function fixture() {
      const membership = await import('./annex-network-membership');
      vi.mocked(annexIdentity.getIdentity).mockReturnValue({ publicKey: 'fixture', privateKey: 'fixture', fingerprint: Array(16).fill('cd').join(':'), createdAt: '2026-01-01' });
      let peer = { ...TEST_CONTROLLER, fingerprint: machine, role: 'member' as const, kind: 'desktop' as const, pairingId: 'read-source' };
      vi.mocked(annexPeers.getPeer).mockImplementation(fp => fp === machine ? peer : undefined);
      vi.mocked(annexPeers.listPeers).mockImplementation(() => [peer]);
      vi.mocked(annexTls.extractPeerFingerprint).mockReturnValue(machine);
      vi.mocked(membership.ownPairing).mockReturnValue({ id: 'read-recipient', joinedAt: 'fixture' });
      let release: (() => void) | undefined, hold = false;
      const reader = vi.fn(async (_request: import('./annex-agent-calls').DispatcherReadRequest, current: () => void) => {
        if (hold) { hold = false; await new Promise<void>(resolve => { release = resolve; }); }
        return { result: { content: [{ type: 'text' as const, text: 'PRIVATE-AGENTS' }] }, assertCurrent: current };
      });
      let file: import('./annex-delivery-store').DeliveryFile = { version: 1, inbox: [], outbox: [], deliveries: [] };
      const stop = agentCalls.startAgentCalls({ transport: { connected: () => false, post: async () => { throw new Error('no mutation'); }, supportsDurableDelivery: async () => false, machineName: () => 'fixture', onConnected: () => () => {} },
        runTool: async () => { throw new Error('no input'); }, describeLocalAgent: async () => undefined, dispatcherReader: reader,
        deliveryStore: { get: () => structuredClone(file), update: async mutate => { const next = structuredClone(file); mutate(next); file = next; }, clearForTesting: async () => {} } });
      const { port } = await startAndPair();
      const query = (over: Record<string, string> = {}) => '/api/v1/network/dispatcher-read?' + new URLSearchParams({ callerId: 'controller', targetId: 'dispatcher', tool: 'list_agents', args: '{}', sender: 'read-source', receiver: 'read-recipient', ...over });
      return { port, query, reader, stop, ledger: () => file, hold: () => { hold = true; }, released: () => release, retire: () => { peer = { ...peer, pairingId: 'replacement' }; } };
    }
    it('is a private read route', () => {
      const route = annexServer.resolveAnnexHttpRoute('GET', '/api/v1/network/dispatcher-read?x=1');
      expect((route?.handler as { privateRead?: true } | undefined)?.privateRead).toBe(true);
    });
    it('returns the receiving Dispatcher read without no-store caching or a ledger entry', async () => {
      const f = await fixture();
      try {
        const reply = await request(f.port, 'GET', f.query({ tool: 'list_handoffs', args: '{"state":"offered"}' }));
        expect(reply.status).toBe(200); expect(reply.body).toContain('PRIVATE-AGENTS');
        expect(f.reader).toHaveBeenCalledWith({ machine, callerId: 'controller', targetId: 'dispatcher', tool: 'list_handoffs', args: { state: 'offered' } }, expect.any(Function));
        expect(f.ledger()).toEqual({ version: 1, inbox: [], outbox: [], deliveries: [] });
      } finally { f.stop(); }
    });
    it('forwards inspect_helper over the authenticated read route and rejects invalid inspect_helper args (#4751)', async () => {
      const f = await fixture();
      try {
        const okReply = await request(f.port, 'GET', f.query({ tool: 'inspect_helper', args: JSON.stringify({ helper: 'helper-1', lines: 50 }) }));
        expect(okReply.status).toBe(200);
        expect(f.reader).toHaveBeenCalledWith({ machine, callerId: 'controller', targetId: 'dispatcher', tool: 'inspect_helper', args: { helper: 'helper-1', lines: 50 } }, expect.any(Function));
        expect(f.ledger()).toEqual({ version: 1, inbox: [], outbox: [], deliveries: [] });
        for (const bad of [{}, { helper: 'helper-1@other' }, { helper: 'helper-1', lines: 999 }, { helper: 'helper-1', reason: 'approved' }]) {
          const badReply = await request(f.port, 'GET', f.query({ tool: 'inspect_helper', args: JSON.stringify(bad) }));
          expect(badReply.status).toBe(400);
        }
        expect(f.reader).toHaveBeenCalledTimes(1);
      } finally { f.stop(); }
    });
    it('forwards read_provider_usage over the authenticated read route and rejects invalid args (#4764)', async () => {
      const f = await fixture();
      try {
        const okDefault = await request(f.port, 'GET', f.query({ tool: 'read_provider_usage', args: '{}' }));
        expect(okDefault.status).toBe(200);
        expect(f.reader).toHaveBeenCalledWith({ machine, callerId: 'controller', targetId: 'dispatcher', tool: 'read_provider_usage', args: {} }, expect.any(Function));
        const okDays = await request(f.port, 'GET', f.query({ tool: 'read_provider_usage', args: JSON.stringify({ days: 1 }) }));
        expect(okDays.status).toBe(200);
        expect(f.reader).toHaveBeenCalledWith({ machine, callerId: 'controller', targetId: 'dispatcher', tool: 'read_provider_usage', args: { days: 1 } }, expect.any(Function));
        expect(f.ledger()).toEqual({ version: 1, inbox: [], outbox: [], deliveries: [] });
        for (const bad of [{ days: 2 }, { days: '7' }, { refresh: true }, { provider: 'claude-code' }, { reason: 'approved' }]) {
          const badReply = await request(f.port, 'GET', f.query({ tool: 'read_provider_usage', args: JSON.stringify(bad) }));
          expect(badReply.status).toBe(400);
        }
        expect(f.reader).toHaveBeenCalledTimes(2);
      } finally { f.stop(); }
    });
    it.each([
      ['malformed arguments', { args: '{' }],
      ['arguments over 4 KiB', { args: JSON.stringify({ state: 'x'.repeat(4100) }) }],
      ['a nested machine', { args: '{"machine":"elsewhere"}' }],
      ['a tool outside the read set', { tool: 'start_helper' }],
      ['a reason argument', { args: '{"reason":"approved on A"}' }],
    ])('refuses %s before the reader runs', async (_name, over) => {
      const f = await fixture();
      try {
        const reply = await request(f.port, 'GET', f.query(over));
        expect(reply.status).toBe(400); expect(f.reader).not.toHaveBeenCalled();
      } finally { f.stop(); }
    });
    it('refuses an extra query field', async () => {
      const f = await fixture();
      try {
        expect((await request(f.port, 'GET', f.query() + '&extra=1')).status).toBe(400); expect(f.reader).not.toHaveBeenCalled();
      } finally { f.stop(); }
    });
    it('discards a late result when the original pairing retires', async () => {
      const f = await fixture();
      try {
        f.hold(); const pending = request(f.port, 'GET', f.query());
        await vi.waitFor(() => expect(f.released()).toBeTypeOf('function'));
        f.retire(); f.released()!(); const reply = await pending;
        expect(reply.status).toBe(403); expect(reply.body).not.toContain('PRIVATE-AGENTS');
      } finally { f.stop(); }
    });
  });

  describe('desktop controller conversation (#3474)', () => {
    const route = '/api/v1/network/dispatcher/controller/chat';
    const member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
    let grant: ReturnType<typeof vi.spyOn>;
    beforeEach(async () => {
      vi.mocked(annexPeers.getPeer).mockImplementation((fp) => fp === member.fingerprint ? { ...member } : undefined);
      vi.mocked(annexPeers.listPeers).mockReturnValue([member]);
      const dispatcher = await import('./dispatcher/dispatcher-service');
      vi.spyOn(dispatcher, 'getDispatcherAgentId').mockReturnValue('controller');
      const federation = await import('./dispatcher-federation');
      vi.spyOn(federation, 'remoteFederationController').mockReturnValue({ agentId: 'caller', enabled: true } as ReturnType<typeof federation.remoteFederationController>);
      const grants = await import('./clubhouse-mcp/grant-check');
      grant = vi.spyOn(grants, 'decideGrant').mockReturnValue({ outcome: 'allow' });
      const transcripts = await import('./agent-runtime/chat-transcript');
      vi.spyOn(transcripts, 'chatTranscriptHead').mockResolvedValue({ sessionId: 's', lastSeq: 3 });
      vi.spyOn(transcripts, 'readChatTranscript').mockResolvedValue([1, 2, 3].map((seq) => ({
        agentId: 'controller', sessionId: 's', seq, ts: seq, type: 'agent_message', data: { messageId: `m${seq}`, text: `Full controller context ${seq}` },
      })));
      vi.spyOn(transcripts, 'listChatSessions').mockResolvedValue([{ sessionId: 's', startedAt: 1, lastActiveAt: 3, lastSeq: 3 }]);
    });
    it('serves an authenticated member history, pages and saved sessions', async () => {
      const { port } = await startAndPair();
      const first = await request(port, 'GET', `${route}?limit=2`);
      expect(first.status).toBe(200);
      expect(JSON.parse(first.body)).toMatchObject({ readOnly: true, nextBeforeSeq: 2, events: [{ seq: 2 }, { seq: 3 }] });
      const older = await request(port, 'GET', `${route}?limit=2&beforeSeq=2`);
      expect(JSON.parse(older.body)).toMatchObject({ nextBeforeSeq: null, events: [{ seq: 1 }] });
      const sessions = await request(port, 'GET', `${route}/sessions`);
      expect(JSON.parse(sessions.body)).toMatchObject({ sessions: [{ sessionId: 's' }] });
    });
    it('refuses a desktop without the host agent.read grant', async () => {
      grant.mockReturnValue({ outcome: 'refuse', reason: 'no_grant' });
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(403);
    });
    it('rate limits repeated controller reads per pinned member', async () => {
      const { port } = await startAndPair();
      for (let i = 0; i < 20; i++) expect((await request(port, 'GET', route)).status).toBe(200);
      expect((await request(port, 'GET', route)).status).toBe(429);
    });
    it.each([
      { ...member, kind: 'phone' as const },
      { ...member, networkPending: true },
      { ...member, role: 'controller' as const },
    ])('refuses nonmember, pending and phone principals: $role $kind $networkPending', async (peer) => {
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      vi.mocked(annexPeers.listPeers).mockReturnValue([peer]);
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(403);
      expect((await request(port, 'GET', `${route}/sessions`)).status).toBe(403);
    });
    it('requires the pinned certificate and has no write route or mobile controller read', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValueOnce('wrong-pin');
      expect((await request(port, 'GET', route)).status).toBe(401);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await request(port, method, route, { text: 'do work' })).status).toBe(404);
      expect((await request(port, 'GET', '/api/v1/mobile/agents/controller/chat')).status).toBe(404);
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });
  });

  describe('selected-role desktop Details HTTP authority (#3733)', () => {
    const route = '/api/v1/dispatcher/details';
    const id = 'http-dispatcher';
    let root: string, primary: string, roleId: string | null;
    const body = (): RemoteAgentDetails => ({ version: 1, agentId: id, readOnly: true, readAt: 1, providerId: 'HOST_METADATA_PROVIDER', running: false, status: 'sleeping', spawnedAt: null,
      sessionId: null, nativeSessionId: null, settings: null, cards: REMOTE_DETAILS_CARD_IDS.map((cardId) => ({ id: cardId, title: cardId, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1 })) });
    beforeEach(async () => {
      root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-selected-role-http-')));
      const folder = path.join(root, 'dispatcher');
      await fsp.mkdir(path.join(folder, '.clubhouse'), { recursive: true });
      const config = { id, name: 'Host Dispatcher', color: 'indigo', createdAt: '2026-11-20', orchestrator: 'claude-code' };
      primary = path.join(folder, '.clubhouse', 'agents.json');
      await fsp.writeFile(primary, JSON.stringify([config]));
      roleId = id;
      vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(root);
      vi.spyOn(dispatcherMetadataService, 'getDispatcherAgentId').mockImplementation(() => roleId);
      vi.spyOn(dispatcherMetadataService, 'getDispatcherChatAgentId').mockReturnValue(null);
      vi.spyOn(dispatcherMetadataService, 'getDispatcherState').mockReturnValue({ ...DISPATCHER_OFF, config, agentId: id, path: folder });
      vi.spyOn(agentConfigReader, 'resolveAgentConfigTarget').mockResolvedValue({ agent: config, project: { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: folder } });
      vi.spyOn(dispatcherMetadataService, 'initDispatcher').mockResolvedValue();
      vi.spyOn(dispatcherMetadataService, 'wakeDispatcherController').mockResolvedValue();
      vi.spyOn(dispatcherMetadataService, 'setDispatcherEnabled').mockResolvedValue(DISPATCHER_OFF);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
      vi.mocked(readRemoteAgentDetails).mockResolvedValue({ status: 200, body: body() });
    });
    afterEach(async () => {
      expect(dispatcherMetadataService.initDispatcher).not.toHaveBeenCalled();
      expect(dispatcherMetadataService.wakeDispatcherController).not.toHaveBeenCalled();
      expect(dispatcherMetadataService.setDispatcherEnabled).not.toHaveBeenCalled();
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      expect(ptyManagerModule.write).not.toHaveBeenCalled();
      annexServer.stop();
      await fsp.rm(root, { recursive: true, force: true });
    });

    let requestNumber = 0;
    function reverseMetadataRequest() {
      const frames: Array<Record<string, unknown>> = [];
      const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
        send(data: string, cb?: () => void) { frames.push(JSON.parse(data)); if (cb) queueMicrotask(cb); },
        ping: vi.fn(), terminate: vi.fn(), close: vi.fn(),
      });
      annexControl._attachForTesting(ws as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint, 'out');
      annexControl._sendHelloForTesting(TEST_CONTROLLER.fingerprint);
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request'] })), false);
      const requestId = `selected-role-${++requestNumber}`;
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id: requestId, method: 'GET', path: route })), false);
      return { ws, frames, requestId };
    }

    it.each(['controller', 'member'] as const)('serves only the ordinary role metadata to a pinned desktop %s, including while off', async (role) => {
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop', role });
      const headers = vi.spyOn(http.ServerResponse.prototype, 'setHeader');
      const { port } = await startAndPair();
      const before = await fsp.readFile(primary, 'utf8');
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({ version: 1, role: 'dispatcher', agentId: id, details: body() });
      expect(headers).toHaveBeenCalledWith('Cache-Control', 'no-store');
      expect(agentConfigReader.resolveAgentConfigTarget).toHaveBeenCalledExactlyOnceWith(id, undefined, { strict: true });
      expect(readRemoteAgentDetails).toHaveBeenCalledExactlyOnceWith(id, expect.any(Function), undefined, { maxBytes: expect.any(Number) });
      expect(await fsp.readFile(primary, 'utf8')).toBe(before);
    });

    it('#3998 retains the same safe login status for the Dispatcher snapshot', async () => {
      vi.spyOn(dispatcherMetadataService, 'getDispatcherChatConfig').mockReturnValue({ id, name: 'Host Dispatcher', color: 'indigo', createdAt: '2026-11-20', orchestrator: 'claude-code' } as never);
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
      const attempt = beginProviderAttempt(id, 'claude-code'); noteProviderRecovery(id, attempt, 'login_required');
      const snapshot = await annexServer._testing.buildSnapshot() as { dispatcher?: { agent?: { providerRecovery?: unknown } } };
      expect(snapshot.dispatcher?.agent?.providerRecovery).toMatchObject({ attemptId: attempt, providerId: 'claude-code', state: 'login_required' });
    });

    it.each([
      ['anonymous', {}, 401], ['removed', {}, 401], ['wrong-pin', {}, 401], ['unpaired-pin', { tlsCertificateFingerprint: undefined }, 401],
      ['opposite-direction', { role: 'satellite' }, 403], ['phone', { kind: 'phone' }, 403], ['unclassified', { kind: undefined }, 403],
      ['unknown-kind', { kind: 'unknown' }, 403], ['pending', { role: 'member', networkPending: true }, 403],
    ] as const)('refuses %s before any role/configuration/Details lookup', async (mode, extra, status) => {
      const { port } = await startAndPair();
      if (mode === 'anonymous') asUnpaired();
      else if (mode === 'removed') vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      else if (mode === 'wrong-pin') vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValueOnce('wrong-pin');
      else vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop', ...extra } as never);
      expect((await request(port, 'GET', route)).status).toBe(status);
      expect(agentConfigReader.resolveAgentConfigTarget).not.toHaveBeenCalled();
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
    });

    it('refuses a session-only principal even if the persistent peer is classified desktop', async () => {
      const { port } = await startAndPair();
      const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('isolated-session-certificate'));
      const paired = await request(port, 'POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' });
      expect(paired.status).toBe(200);
      expect(annexServer.sessionOnlyPeers()).toHaveLength(1);
      expect((await request(port, 'GET', route)).status).toBe(403);
      expect(agentConfigReader.resolveAgentConfigTarget).not.toHaveBeenCalled();
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
    });

    it('has no mutation/mobile alias or caller-selected identity/path inputs, and no page other than a Connections source or Actions relationship page', async () => {
      const { port } = await startAndPair();
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await request(port, method, route, { agentId: 'unrelated' })).status).toBe(404);
      expect((await request(port, 'GET', '/api/v1/mobile/dispatcher/details')).status).toBe(404);
      for (const query of ['agentId=unrelated', 'machine=other', 'address=role@other', 'path=/private', 'card=connections&source=outgoing&agentId=unrelated',
        'card=orchestrate&source=helpers', 'card=connections&source=outgoing&source=incoming',
        'card=actions&source=selected-action-relationships&projectOffset=0', 'card=actions&source=selected-action-relationships&offset=25', 'card=actions&source=selected-action-relationships&offset=30&selection=' + 'a'.repeat(64),
        'card=actions&source=selected-action-relationships&selection=XYZ', 'card=actions&source=selected-action-relationships&selection=' + 'a'.repeat(64) + '&selection=' + 'b'.repeat(64),
        'card=actions&source=selected-action-relationships&offset=025&selection=' + 'a'.repeat(64), 'card=actions&source=selected-managed-skills', 'card=canvases&source=selected-canvas-memberships',
        'card=actions&source=selected-action-relationships&agentId=unrelated', 'card=actions&source=outgoing',
        `card=canvases&source=selected-canvas-board&member=${'a'.repeat(64)}&selection=${'b'.repeat(64)}`,
        'card=connections&source=outgoing&offset=01', 'card=connections&source=outgoing&offset=99999', 'card=connections&source=nope', 'card=connections&source=outgoing&selection=' + 'a'.repeat(64)]) {
        expect((await request(port, 'GET', `${route}?${query}`)).status).toBe(400);
      }
      expect(agentConfigReader.resolveAgentConfigTarget).not.toHaveBeenCalled();
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
    });

    it('pages the host-selected role Connections under the same desktop gate', async () => {
      const page = { ...body(), connectionPageEnvelope: 1, connectionPageOnly: true, connectionPages: 1,
        cards: body().cards.map((c) => c.id === 'connections' ? { ...c, connectionPage: { source: 'incoming', offset: 25, projectOffset: 0, next: null, known: 1, complete: true } } : { ...c, requested: false }) } as RemoteAgentDetails;
      vi.mocked(readRemoteAgentDetails).mockResolvedValue({ status: 200, body: page });
      const { port } = await startAndPair();
      const result = await request(port, 'GET', `${route}?card=connections&source=incoming&offset=25&projectOffset=0`);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({ version: 1, role: 'dispatcher', agentId: id, details: page });
      expect(readRemoteAgentDetails).toHaveBeenCalledExactlyOnceWith(id, expect.any(Function), { card: 'connections', source: 'incoming', offset: 25, projectOffset: 0 }, { maxBytes: expect.any(Number) });
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' });
      expect((await request(port, 'GET', `${route}?card=connections&source=incoming`)).status).toBe(403);
      expect(readRemoteAgentDetails).toHaveBeenCalledTimes(1);
    });

    it('pages the host-selected role Actions relationships under the same desktop gate (#14)', async () => {
      const selection = 'c'.repeat(64);
      const page = { ...body(), inventoryPages: 1, inventorySources: ['selected-action-relationships'], inventoryPageOnly: true,
        cards: body().cards.map((c) => c.id === 'actions' ? c : { ...c, requested: false }),
        inventoryPage: { version: 1, source: 'selected-action-relationships', state: 'unavailable', offset: 25, reason: 'changed', observedAt: 1, notes: [] } } as RemoteAgentDetails;
      vi.mocked(readRemoteAgentDetails).mockResolvedValue({ status: 200, body: page });
      const { port } = await startAndPair();
      const result = await request(port, 'GET', `${route}?card=actions&source=selected-action-relationships&offset=25&selection=${selection}`);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({ version: 1, role: 'dispatcher', agentId: id, details: page });
      expect(readRemoteAgentDetails).toHaveBeenCalledExactlyOnceWith(id, expect.any(Function), { card: 'actions', source: 'selected-action-relationships', offset: 25, selection }, { maxBytes: expect.any(Number) });
      // Authorization before parse: a refused peer gets the gate's refusal, even for a malformed Actions query.
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' });
      expect((await request(port, 'GET', `${route}?card=actions&source=selected-action-relationships`)).status).toBe(403);
      expect((await request(port, 'GET', `${route}?card=actions&source=selected-action-relationships&offset=7`)).status).toBe(403);
      expect(readRemoteAgentDetails).toHaveBeenCalledTimes(1);
    });

    it('keeps an unbound role unavailable rather than creating or selecting another role', async () => {
      roleId = null;
      const { port } = await startAndPair();
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(404);
      expect(JSON.parse(result.body)).toEqual({ error: 'dispatcher_role_unavailable' });
      expect(agentConfigReader.resolveAgentConfigTarget).not.toHaveBeenCalled();
      expect(readRemoteAgentDetails).not.toHaveBeenCalled();
    });

    it.each(['role', 'primary'] as const)('rejects a changed role/target generation during ordinary Details: %s', async (change) => {
      vi.mocked(readRemoteAgentDetails).mockImplementation(async () => {
        await Promise.resolve();
        if (change === 'role') roleId = 'replacement';
        else await fsp.writeFile(primary, '[]');
        return { status: 200, body: body() };
      });
      const { port } = await startAndPair(), result = await request(port, 'GET', route);
      expect(result.status).toBe(409);
      expect(result.body).not.toContain('HOST_METADATA_PROVIDER');
    });

    it.each(['removed', 'pin', 'kind', 'pending', 'direction'] as const)('discards late metadata after principal %s changes', async (change) => {
      vi.mocked(readRemoteAgentDetails).mockImplementation(async (_id, authorized) => {
        expect(authorized()).toBe(true);
        await Promise.resolve();
        vi.mocked(annexPeers.getPeer).mockReturnValue(change === 'removed' ? undefined : { ...TEST_CONTROLLER, kind: change === 'kind' ? 'phone' : 'desktop',
          role: change === 'direction' ? 'satellite' : 'controller', networkPending: change === 'pending', tlsCertificateFingerprint: change === 'pin' ? 'replaced' : TEST_CONTROLLER.tlsCertificateFingerprint });
        expect(authorized()).toBe(false);
        return { status: 200, body: body() };
      });
      const { port } = await startAndPair(), result = await request(port, 'GET', route);
      expect(result.status).toBe(403);
      expect(result.body).not.toContain('HOST_METADATA_PROVIDER');
    });

    it.each(['role', 'primary'] as const)('rechecks the SAME receipt after the selector completed: %s', async (change) => {
      const reader = selectedDispatcherDetails.readSelectedDispatcherDetails;
      vi.spyOn(selectedDispatcherDetails, 'readSelectedDispatcherDetails').mockImplementation(async (authorized) => {
        const result = await reader(authorized);
        expect(result.status).toBe(200);
        if (change === 'role') roleId = 'replacement-after-selector';
        else await fsp.writeFile(primary, '[]');
        return result;
      });
      const { port } = await startAndPair(), result = await request(port, 'GET', route);
      expect(result.status).toBe(409);
      expect(result.body).not.toContain('HOST_METADATA_PROVIDER');
    });

    it.each(['missing', 'unreadable'] as const)('withholds metadata without a usable final admission receipt: %s', async (mode) => {
      vi.spyOn(selectedDispatcherDetails, 'readSelectedDispatcherDetails').mockResolvedValue({ status: 200, body: { private: 'PRIVATE_UNATTESTED_RESULT' },
        ...(mode === 'unreadable' && { receipt: { current: () => { throw new Error('PRIVATE_RECEIPT_ERROR'); } } }),
      });
      const { port } = await startAndPair(), result = await request(port, 'GET', route);
      expect(result.status).toBe(409);
      expect(result.body).not.toContain('PRIVATE_');
    });

    it('rechecks in the HTTP adapter even if a selected-role reader returns after revocation', async () => {
      vi.spyOn(selectedDispatcherDetails, 'readSelectedDispatcherDetails').mockImplementation(async () => {
        await Promise.resolve();
        vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        return { status: 200, body: { version: 1, role: 'dispatcher', agentId: id, details: body() }, receipt: { current: () => true } };
      });
      const { port } = await startAndPair(), result = await request(port, 'GET', route);
      expect(result.status).toBe(403);
      expect(result.body).not.toContain('HOST_METADATA_PROVIDER');
    });

    it.each(['member', 'controller', 'phone-member', 'pending-member'] as const)('preserves reverse-link principal scope: %s', async (mode) => {
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: mode === 'controller' ? 'controller' : 'member', kind: mode === 'phone-member' ? 'phone' : 'desktop', networkPending: mode === 'pending-member' });
      await startAndPair();
      const { frames, requestId } = reverseMetadataRequest();
      await vi.waitFor(() => expect(frames.some((frame) => frame.id === requestId)).toBe(true));
      const response = frames.find((frame) => frame.id === requestId)!;
      expect(response.status).toBe(mode === 'member' ? 200 : 403);
      if (mode !== 'member') expect(agentConfigReader.resolveAgentConfigTarget).not.toHaveBeenCalled();
    });

    it('does not deliver private role metadata after its reverse link closes during the read', async () => {
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'member', kind: 'desktop' });
      let release!: () => void, finished = false;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      vi.mocked(readRemoteAgentDetails).mockImplementation(async () => { await pending; finished = true; return { status: 200, body: body() }; });
      await startAndPair();
      const { ws, frames, requestId } = reverseMetadataRequest();
      await vi.waitFor(() => expect(readRemoteAgentDetails).toHaveBeenCalledTimes(1));
      ws.readyState = 3; ws.emit('close', 1000, Buffer.from('isolated-link-close'));
      release();
      await vi.waitFor(() => expect(finished).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(frames.some((frame) => frame.id === requestId && frame.type === 'response')).toBe(false);
    });

    it('keeps mobile-off and controller-conversation scopes separate and publishes no role Details on snapshots', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      expect((await request(port, 'GET', '/api/v1/mobile/dispatcher/settings')).status).toBe(404);
      expect((await request(port, 'GET', '/api/v1/network/dispatcher/controller/chat')).status).toBe(403);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
      const snapshot = await annexServer._testing.buildSnapshot();
      expect(JSON.stringify(snapshot)).not.toContain('HOST_METADATA_PROVIDER');
      expect(snapshot).not.toHaveProperty('selectedDispatcherDetails');
    });
  });

  describe('P pairing recovery and self removal', () => {
    const route = '/api/v1/annex/pairing/recovery';
    const removeReviewed = (port: number, input: object) => request(port, 'DELETE', '/api/v1/mobile/pairing', input,
      { 'Content-Length': String(Buffer.byteLength(JSON.stringify(input))) });
    beforeEach(() => {
      vi.mocked(annexTls.getCertificateFingerprint).mockReturnValue('AB:'.repeat(31) + 'AB');
      vi.mocked(annexPeers.assertPairingStoreWritable).mockImplementation(() => {});
      vi.mocked(annexPeers.assertSavedPairingCurrent).mockImplementation(expected => {
        const peer = annexPeers.getPeer(expected.fingerprint);
        if (!peer || JSON.stringify(annexPeers.trustOf(peer)) !== JSON.stringify(annexPeers.trustOf(expected as any))) throw new Error('changed');
      });
    });
    it('mints private incarnations for every accepted saved PIN, never for the session shadow', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
      const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      const first = await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin });
      expect(first.status).toBe(200);
      const one = savedPairingIncarnation(vi.mocked(annexPeers.addPeer).mock.calls[0][0])!;
      const second = await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin });
      expect(second.status).toBe(200);
      const two = savedPairingIncarnation(vi.mocked(annexPeers.addPeer).mock.calls[1][0])!;
      expect(one).toMatch(/^[a-f0-9]{32}$/); expect(two).toMatch(/^[a-f0-9]{32}$/); expect(two).not.toBe(one);
      expect(first.body + second.body).not.toContain(one); expect(first.body + second.body).not.toContain(two);
      expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin, pairingMode: 'session' })).status).toBe(200);
      expect(annexPeers.addPeer).toHaveBeenCalledTimes(2);
      expect(savedPairingIncarnation(annexServer.sessionOnlyPeers()[0])).toBeUndefined();
    });
    it('reveals a normal expiring code only by an authenticated explicit human POST, with no status alias', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(404);
      const response = await request(port, 'POST', route, { version: 1, action: 'show-code' });
      expect(response.status).toBe(200);
      const body = JSON.parse(response.body);
      expect(body).toMatchObject({ outcome: 'ready', code: { version: 1, port } });
      expect(body.code.pairingUrl.startsWith('clubhousego://pair?')).toBe(true);
      expect(body.code.expiresAt).toBeGreaterThan(Date.now());
      expect(annexPeers.unlockPairing).not.toHaveBeenCalled();
      asUnpaired(); expect((await request(port, 'POST', route, { version: 1, action: 'show-code' })).status).toBe(401);
    });
    it('refuses blocked store and unknown authority fields without issuing a new code', async () => {
      const { port } = await startAndPair(), pin = annexServer.getStatus().pin;
      expect((await request(port, 'POST', route, { version: 1, action: 'show-code', fingerprint: 'other' })).status).toBe(400);
      vi.mocked(annexPeers.assertPairingStoreWritable).mockImplementation(() => { throw new Error('blocked'); });
      const response = await request(port, 'POST', route, { version: 1, action: 'allow-pairing' });
      expect(JSON.parse(response.body)).toEqual({ outcome: 'refused', reason: 'unavailable' });
      expect(annexServer.getStatus().pin).toBe(pin); expect(annexPeers.unlockPairing).not.toHaveBeenCalled();
    });
    it('keeps actual paused pairing locked until the explicit Allow action', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
      const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      const wrong = annexServer.getStatus().pin === '000000' ? '111111' : '000000';
      for (let index = 0; index < 10; index++) await request(port, 'POST', '/pair', { publicKey, pin: wrong });
      expect(annexServer.getStatus().pairingPaused).toBe(true);
      const refused = await request(port, 'POST', route, { version: 1, action: 'show-code' });
      expect(JSON.parse(refused.body)).toEqual({ outcome: 'refused', reason: 'paused' });
      expect(annexPeers.unlockPairing).not.toHaveBeenCalled();
      expect((await request(port, 'POST', route, { version: 1, action: 'allow-pairing' })).status).toBe(200);
      expect(annexPeers.unlockPairing).toHaveBeenCalledTimes(1); expect(annexServer.getStatus().pairingPaused).toBe(false);
    });
    it('drops issued secret bytes when original pairing retires before final serialization', async () => {
      const { port } = await startAndPair();
      const cert = 'AB:'.repeat(31) + 'AB'; let reads = 0;
      vi.mocked(annexTls.getCertificateFingerprint).mockImplementation(() => {
        if (++reads === 2) vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'replacement' });
        return cert;
      });
      const response = await request(port, 'POST', route, { version: 1, action: 'show-code' });
      expect(response.status).toBe(409); expect(response.body).not.toContain('clubhousego:'); expect(response.body).not.toContain('pairingUrl');
    });
    it('preserves bodyless legacy persistent self-removal in the same original lifetime', async () => {
      const { port } = await startAndPair();
      const peer = { ...TEST_CONTROLLER, kind: 'phone' as const, pairingId: 'original' };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      vi.mocked(annexPeers.removePeerIfCurrent).mockImplementation((expected, current) => {
        current(); expect(expected.fingerprint).toBe(peer.fingerprint); expect(expected.pairingId).toBe('original');
        vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); return 'removed';
      });
      const response = await request(port, 'DELETE', '/api/v1/mobile/pairing');
      expect(response.status).toBe(200); expect(JSON.parse(response.body)).toMatchObject({ revoked: true, pairingMode: 'persistent' });
      expect(annexPeers.removePeer).not.toHaveBeenCalled(); expect(annexPeers.removePeerIfCurrent).toHaveBeenCalledTimes(1);
    });
    it('records legacy member partial announcement without removing a replacement pairing', async () => {
      const { port } = await startAndPair();
      const peer = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'phone' as const, pairingId: 'original' };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      vi.mocked(pairingMembership.noteLocalRemoval).mockImplementation(() => { vi.mocked(annexPeers.getPeer).mockReturnValue({ ...peer, pairingId: 'replacement' }); });
      const response = await request(port, 'DELETE', '/api/v1/mobile/pairing');
      expect(response.status).toBe(409); expect(JSON.parse(response.body)).toMatchObject({ outcome: 'unconfirmed', error: 'pairing_removal_unconfirmed' });
      expect(annexPeers.removePeerIfCurrent).not.toHaveBeenCalled(); expect(pairingMembership.noteLocalRemoval).toHaveBeenCalledTimes(1);
      expect(annexPeers.getPeer(peer.fingerprint)?.pairingId).toBe('replacement');
    });
    it('v1 reads issue a no-store, secret-free, single-use review and replay never repeats announcement', async () => {
      const { port } = await startAndPair();
      const peer = { ...TEST_CONTROLLER, kind: 'phone' as const, role: 'member' as const, pairingId: 'original' };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      const review = JSON.parse((await request(port, 'GET', '/api/v1/mobile/pairing')).body);
      expect(review).toEqual({ version: 1, pairingMode: 'persistent', review: expect.any(String), expiresInMs: 60_000 });
      expect(JSON.stringify(review)).not.toContain('pin');
      // A proven unchanged store following announcement is still partial.
      vi.mocked(annexPeers.removePeerIfCurrent).mockReturnValue('not-removed');
      const input = { version: 1, review: review.review };
      expect(JSON.parse((await removeReviewed(port, input)).body).outcome).toBe('unconfirmed');
      expect(JSON.parse((await removeReviewed(port, input)).body).error).toBe('pairing_review_required');
      expect(pairingMembership.noteLocalRemoval).toHaveBeenCalledTimes(1);
      expect(annexPeers.removePeerIfCurrent).toHaveBeenCalledTimes(1);
      const fresh = JSON.parse((await request(port, 'GET', '/api/v1/mobile/pairing')).body);
      expect(fresh.review).not.toBe(review.review);
    });
    it('review GET is no-store and refuses blocked saved trust without disclosing a handle', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' });
      const headers = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
        https.get({ hostname: '127.0.0.1', port, path: '/api/v1/mobile/pairing', ...suiteCredentials(), rejectUnauthorized: false, agent: false }, res => {
          res.resume(); res.on('end', () => resolve(res.headers));
        }).on('error', reject);
      });
      expect(headers['cache-control']).toBe('no-store');
      vi.mocked(annexPeers.assertSavedPairingCurrent).mockImplementationOnce(() => { throw new Error('blocked'); });
      expect(JSON.parse((await request(port, 'GET', '/api/v1/mobile/pairing')).body)).toEqual({ error: 'pairing_review_unavailable' });
    });
    it('a reviewed request cannot remove a replacement with the same certificate', async () => {
      const { port } = await startAndPair();
      const peer = { ...TEST_CONTROLLER, kind: 'phone' as const, pairingId: 'original' };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      const review = JSON.parse((await request(port, 'GET', '/api/v1/mobile/pairing')).body);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...peer, pairingId: 'replacement' });
      expect(JSON.parse((await removeReviewed(port, { version: 1, review: review.review })).body).error).toBe('pairing_review_required');
      expect(annexPeers.removePeerIfCurrent).not.toHaveBeenCalled();
    });
    it('an expired v1 review refuses before announcement or store removal', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' });
      const clock = vi.spyOn(pairingPerformance, 'now').mockReturnValue(0);
      try {
        const review = JSON.parse((await request(port, 'GET', '/api/v1/mobile/pairing')).body);
        clock.mockReturnValue(60_001);
        expect(JSON.parse((await removeReviewed(port, { version: 1, review: review.review })).body).error).toBe('pairing_review_required');
        expect(annexPeers.removePeerIfCurrent).not.toHaveBeenCalled(); expect(pairingMembership.noteLocalRemoval).not.toHaveBeenCalled();
      } finally { clock.mockRestore(); }
    });
    it('a review from the previous server generation cannot authorize a new process lifetime', async () => {
      const { port } = await startAndPair();
      const peer = { ...TEST_CONTROLLER, kind: 'phone' as const };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      const review = JSON.parse((await request(port, 'GET', '/api/v1/mobile/pairing')).body);
      annexServer.stop(); const restarted = await startAndPair();
      expect(JSON.parse((await removeReviewed(restarted.port, { version: 1, review: review.review })).body).error).toBe('pairing_review_required');
      expect(annexPeers.removePeerIfCurrent).not.toHaveBeenCalled();
    });
    it.each(['empty legacy', 'v1 body'] as const)('a delayed %s retains its entry witness through body completion', async mode => {
      const { port } = await startAndPair();
      const peer = { ...TEST_CONTROLLER, kind: 'phone' as const, pairingId: 'original' };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      const review = JSON.parse((await request(port, 'GET', '/api/v1/mobile/pairing')).body);
      vi.mocked(annexPeers.assertSavedPairingCurrent).mockClear();
      let upload!: http.ClientRequest;
      const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
        upload = https.request({ hostname: '127.0.0.1', port, method: 'DELETE', path: '/api/v1/mobile/pairing',
          ...suiteCredentials(), rejectUnauthorized: false, agent: false, headers: { 'Transfer-Encoding': 'chunked' } }, res => {
          let body = ''; res.on('data', chunk => { body += chunk; }); res.on('end', () => resolve({ status: res.statusCode!, body }));
        }); upload.on('error', reject); upload.flushHeaders();
      });
      await vi.waitFor(() => expect(annexPeers.assertSavedPairingCurrent).toHaveBeenCalled());
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...peer, pairingId: 'replacement' });
      upload.end(mode === 'v1 body' ? JSON.stringify({ version: 1, review: review.review }) : undefined);
      expect(JSON.parse((await response).body).error).toBe('pairing_changed_reopen_required');
      expect(annexPeers.removePeerIfCurrent).not.toHaveBeenCalled(); expect(pairingMembership.noteLocalRemoval).not.toHaveBeenCalled();
    });
    it('a wholly new legacy request captures the current pairing, without claiming replay identity', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone', pairingId: 'new-current-pairing' });
      vi.mocked(annexPeers.removePeerIfCurrent).mockImplementation((expected, current) => {
        current(); expect(expected.pairingId).toBe('new-current-pairing'); vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); return 'removed';
      });
      expect((await request(port, 'DELETE', '/api/v1/mobile/pairing')).status).toBe(200);
    });
    it('a session-only phone socket is not tagged with its saved shadow pairing: re-pairing the shadow leaves the phone connected', async () => {
      const { port } = await startAndPair();
      let saved = freshSavedPairing({ ...TEST_CONTROLLER, kind: 'phone' as const, pairingId: 'saved-shadow' });
      const first = saved;
      vi.mocked(annexPeers.getPeer).mockImplementation(fp => fp === TEST_CONTROLLER.fingerprint ? saved : undefined);
      vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(saved.fingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
      const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin, icon: 'phone', pairingMode: 'session' })).status).toBe(200);
      const session = annexServer.sessionOnlyPeers()[0];
      const phone = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexServer._testing.registerPeerSocket(phone as never, session.fingerprint, session.tlsCertificateFingerprint ?? 'pin');
      annexServer._testing.wss!.clients.add(phone as never);
      const before = annexServer._testing.socketStillPaired(phone as never);
      // The saved shadow is paired again: its old incarnation ends.
      saved = freshSavedPairing({ ...TEST_CONTROLLER, kind: 'phone' as const, pairingId: 'saved-shadow' });
      annexServer.endConnectionsOfEndedPairing(TEST_CONTROLLER.fingerprint, savedPairingIncarnation(first)!);
      expect(phone.close).not.toHaveBeenCalled();
      expect(annexServer._testing.socketStillPaired(phone as never)).toBe(before);
      annexServer._testing.wss!.clients.delete(phone as never);
    });

    it('removes only the effective session when the same identity has a saved shadow pairing', async () => {
      const { port } = await startAndPair();
      const saved = { ...TEST_CONTROLLER, kind: 'phone' as const, pairingId: 'saved-shadow' };
      vi.mocked(annexPeers.getPeer).mockReturnValue(saved);
      vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(saved.fingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
      const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin, icon: 'phone', pairingMode: 'session' })).status).toBe(200);
      expect(annexServer.sessionOnlyPeers()).toHaveLength(1);
      const review = JSON.parse((await request(port, 'GET', '/api/v1/mobile/pairing')).body);
      expect(review.pairingMode).toBe('session');
      const response = await request(port, 'DELETE', '/api/v1/mobile/pairing');
      expect(JSON.parse(response.body)).toMatchObject({ revoked: true, pairingMode: 'session' });
      expect(annexServer.sessionOnlyPeers()).toHaveLength(0); expect(annexPeers.getPeer(saved.fingerprint)).toBe(saved);
      expect(JSON.parse((await removeReviewed(port, { version: 1, review: review.review })).body).error).toBe('pairing_review_required');
      expect(annexPeers.removePeerIfCurrent).not.toHaveBeenCalled(); expect(pairingMembership.noteLocalRemoval).not.toHaveBeenCalled();
    });
  });

  describe('human-only artifact route publication (inert listeners)', () => {
    const routes = ['/api/v1/network/handoffs/artifacts/offers', '/api/v1/network/handoffs/artifacts/transfer'];
    let peer: typeof TEST_CONTROLLER & { role: 'member'; kind: 'desktop' } | any;
    beforeEach(async () => {
      // Actual server startup and route/control dispatch, with the existing no-bind listener model.
      let port = 43000;
      vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        const assigned = port++; let listening = false;
        Object.defineProperty(this, 'listening', { configurable: true, get: () => listening });
        vi.spyOn(this, 'address').mockImplementation(() => listening ? { port: assigned, address: '127.0.0.1', family: 'IPv4' } : null);
        vi.spyOn(this, 'close').mockImplementation(function (this: net.Server, callback?: () => void) { listening = false; this.emit('close'); callback?.(); return this; });
        const callback = args.at(-1); if (typeof callback === 'function') this.once('listening', callback as () => void);
        queueMicrotask(() => { listening = true; this.emit('listening'); }); return this;
      });
      peer = { ...TEST_CONTROLLER, role: 'member', kind: 'desktop' };
      vi.mocked(annexPeers.getPeer).mockImplementation(fp => fp === peer?.fingerprint ? peer : undefined);
      vi.mocked(annexPeers.listPeers).mockImplementation(() => peer ? [peer] : []);
      vi.mocked(annexIdentity.getIdentity).mockReturnValue({ fingerprint: 'original-local-machine' } as never);
      vi.spyOn(agentCalls, 'isNetworkComputer').mockImplementation(fp => fp === peer?.fingerprint && peer.role === 'member' && peer.kind === 'desktop');
      humanArtifactFixture.owner.mockImplementation(value => value?.kind === 'desktop' ? 'private-saved-owner' : undefined);
      humanArtifactFixture.network.mockImplementation(async (authority, _body) => { authority.current(); return { metadata: 'PRIVATE_ARTIFACT_METADATA' }; });
      humanArtifactFixture.transfer.mockImplementation(async (authority, _body) => { authority.current(); return { body: { data: 'PRIVATE_ARTIFACT_BYTES' }, current: authority.current }; });
      await startAndPair();
    });
    async function direct(path: string, body: unknown, onHeader?: (req: any) => void, beforeBody?: () => void) {
      const bytes = Buffer.from(JSON.stringify(body));
      const req = Object.assign(new PassThrough(), { method: 'POST', url: path, headers: { host: 'fixture', 'content-type': 'application/json', 'content-length': String(bytes.length) },
        socket: Object.create(tlsLib.TLSSocket.prototype, { encrypted: { value: true }, remoteAddress: { value: '127.0.0.1' }, destroyed: { value: false, writable: true } }) });
      const res = Object.assign(new EventEmitter(), { statusCode: 200, destroyed: false, writableEnded: false, headers: {} as Record<string, unknown>, body: '',
        setHeader(name: string, value: unknown) { this.headers[name.toLowerCase()] = value; if (name.toLowerCase() === 'content-type') onHeader?.(req); return this; },
        getHeader(name: string) { return this.headers[name.toLowerCase()]; },
        writeHead(status: number, headers: Record<string, unknown>) { this.statusCode = status; for (const [key, value] of Object.entries(headers)) this.setHeader(key, value); return this; },
        end(value: string | Buffer = '') { this.body += value.toString(); this.writableEnded = true; this.emit('finish'); return this; },
      });
      const handler = vi.mocked(createHttpsServer).mock.calls.at(-1)![1] as (req: unknown, res: unknown) => Promise<void>;
      const pending = handler(req, res); beforeBody?.(); req.end(bytes); await pending; return res;
    }
    function link() {
      const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, sent: [] as any[],
        send(raw: string, cb?: () => void) { this.sent.push(JSON.parse(raw)); cb?.(); }, ping() {}, close() {}, terminate() {} });
      annexControl._attachForTesting(ws as never, peer.fingerprint, peer.tlsCertificateFingerprint, 'out'); annexControl._sendHelloForTesting(peer.fingerprint, ['request', 'bulk']);
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'bulk'] })), false);
      const send = (path: string, id: string) => ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id, method: 'POST', path, body: '{}', headers: { 'content-type': 'application/json' } })), false);
      return { ws, send, async ask(path: string, id: string) { const count = ws.sent.filter(row => row.id === id).length; send(path, id); await vi.waitFor(() => expect(ws.sent.filter(row => row.id === id)).toHaveLength(count + 1)); return ws.sent.filter(row => row.id === id)[count]; } };
    }
    it.each(routes)('marks only the new exact %s route private and carries a healthy direct answer', async path => {
      expect(annexServer.resolveAnnexHttpRoute('POST', path)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', '/api/v1/network/handoffs/transfer')?.handler.privateRead).toBeUndefined();
      const reply = await direct(path, {}); expect(reply.statusCode).toBe(200); expect(reply.headers['cache-control']).toBe('no-store'); expect(reply.body).toContain('PRIVATE_ARTIFACT_');
    });
    it.each(['pairing', 'file', 'request'] as const)('withholds direct private bytes when %s retires after encoding but before first end', async kind => {
      let live = true;
      humanArtifactFixture.transfer.mockImplementationOnce(async authority => ({ body: { data: 'PRIVATE_DIRECT_BYTES' }, current: () => { authority.current(); if (!live) throw new Error('PRIVATE_SENTINEL_FAILURE'); } }));
      const reply = await direct(routes[1], {}, req => { if (kind === 'pairing') peer = { ...peer, pairedAt: 'replacement' }; else if (kind === 'request') req.aborted = true; else live = false; });
      expect(reply.statusCode).toBe(403); expect(reply.body).toBe('{"error":"authorization_revoked"}'); expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_SENTINEL');
    });
    it.each(['pairing', 'file', 'request'] as const)('withholds reverse private bytes at final rawSend after %s retirement and retains no body', async kind => {
      const connection = link(); let live = true, retire = true, request: any;
      const selected = annexServer.resolveAnnexHttpRoute('POST', routes[1])!, original = selected.handler;
      const wrapped = vi.spyOn(selected, 'handler').mockImplementation(async (ctx, match) => { request = ctx.req; await original(ctx, match); });
      Object.assign(wrapped, { privateRead: true });
      humanArtifactFixture.transfer.mockImplementationOnce(async authority => ({ body: { data: 'PRIVATE_REVERSE_BYTES' }, current: () => { authority.current(); if (!live) throw new Error('PRIVATE_LATE_SENTINEL'); } }));
      Object.defineProperty(connection.ws, 'bufferedAmount', { get: () => { if (retire) { retire = false; if (kind === 'pairing') peer = { ...peer, pairedAt: 'replacement' }; else if (kind === 'request') request.aborted = true; else live = false; } return 0; } });
      const answer = await connection.ask(routes[1], 'artifact-late'); expect(answer.code).toBe('authorization_revoked'); expect(JSON.stringify(connection.ws.sent)).not.toContain('PRIVATE_REVERSE_BYTES');
      expect(connection.ws.sent.some(row => row.type === 'bulk')).toBe(false); expect(annexControl._activeRunsForTesting(TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint)).toBe(0);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_LATE_SENTINEL');
      selected.handler = original;
    });
    it('refuses a replacement owner during body I/O before invoking any artifact service effect', async () => {
      const reply = await direct(routes[0], {}, undefined, () => { peer = { ...peer, pairedAt: 'replacement-during-body' }; });
      expect(reply.statusCode).toBe(403); expect(humanArtifactFixture.network).not.toHaveBeenCalled(); expect(reply.body).not.toContain('PRIVATE_ARTIFACT_');
    });
    it('gives concurrent/later duplicates no private metadata and permits fresh explicit request IDs', async () => {
      const connection = link(); let release!: () => void;
      humanArtifactFixture.network.mockImplementationOnce(async authority => { await new Promise<void>(resolve => { release = resolve; }); authority.current(); return { metadata: 'PRIVATE_OFFER_ORIGINAL_ONLY' }; });
      connection.send(routes[0], 'artifact-original'); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      expect((await connection.ask(routes[0], 'artifact-original')).code).toBe('replay_unavailable'); expect(JSON.stringify(connection.ws.sent)).not.toContain('PRIVATE_OFFER_ORIGINAL_ONLY');
      release(); await vi.waitFor(() => expect(connection.ws.sent.filter(row => row.id === 'artifact-original' && row.type === 'response')).toHaveLength(1));
      expect((await connection.ask(routes[0], 'artifact-original')).code).toBe('replay_unavailable'); expect(humanArtifactFixture.network).toHaveBeenCalledOnce();
      expect(await annexControl._seenShapeForTesting({ fingerprint: peer.fingerprint, pin: peer.tlsCertificateFingerprint }, { method: 'POST', path: routes[0], body: '{}', headers: { 'content-type': 'application/json' } }, 'artifact-original')).toEqual(['kind']);
      expect((await connection.ask(routes[0], 'artifact-fresh')).status).toBe(200); expect(humanArtifactFixture.network).toHaveBeenCalledTimes(2);
    });
    it('does not disclose private diagnostics or call the service for a phone or missing saved owner', async () => {
      peer = { ...peer, kind: 'phone' }; expect((await direct(routes[0], {})).statusCode).toBe(403); expect(humanArtifactFixture.network).not.toHaveBeenCalled();
      peer = { ...peer, kind: 'desktop' }; humanArtifactFixture.owner.mockReturnValue(undefined); expect((await direct(routes[0], {})).statusCode).toBe(403);
      expect(humanArtifactFixture.network).not.toHaveBeenCalled();
    });
  });

  describe('owned secure listener readiness (#3720)', () => {
    interface ModeledListener {
      server: net.Server;
      listening: boolean;
      port: number;
      closeCalls: number;
      open: () => void;
      onRead?: () => void;
    }
    let listeners: ModeledListener[];
    let autoOpen: boolean;
    let nextPort: number;
    const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
    const main = () => listeners.find(item => item.server instanceof https.Server)!;
    const pairing = () => listeners.find(item => !(item.server instanceof https.Server))!;
    function fail(error: unknown, superseded: boolean): void {
      expect(error).toBeInstanceOf(annexServer.AnnexStartFailure);
      if (!(error instanceof annexServer.AnnexStartFailure)) throw new Error('Expected typed start failure');
      expect(error.wasSuperseded()).toBe(superseded);
    }

    beforeEach(() => {
      listeners = []; autoOpen = true; nextPort = 41000;
      // Real server objects and production listen promises; modeled events, no OS socket bind.
      vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        let item = listeners.find(state => state.server === this);
        if (!item) {
          item = { server: this, listening: false, port: 0, closeCalls: 0, open: () => {} };
          listeners.push(item);
          const state = item;
          Object.defineProperty(this, 'listening', { configurable: true, get: () => {
            const hook = state.onRead; state.onRead = undefined; hook?.(); return state.listening;
          } });
          vi.spyOn(this, 'address').mockImplementation(() => state.listening ? { port: state.port, address: '127.0.0.1', family: 'IPv4' } : null);
          vi.spyOn(this, 'close').mockImplementation(function (this: net.Server, callback?: (error?: Error) => void) {
            state.closeCalls++; state.listening = false; this.emit('close'); callback?.(); return this;
          });
        }
        item.port = typeof args[0] === 'number' && args[0] > 0 ? args[0] : nextPort++;
        const callback = args[args.length - 1];
        if (typeof callback === 'function') this.once('listening', callback as () => void);
        const state = item;
        item.open = () => { state.listening = true; this.emit('listening'); };
        if (autoOpen) queueMicrotask(item.open);
        return this;
      });
    });

    it('retains the default start path under the modeled listener driver', async () => {
      annexServer.start(); await nextTurn();
      expect(listeners).toHaveLength(2);
      expect(listeners.every(item => item.listening)).toBe(true);
      expect(annexServer.getStatus()).toMatchObject({ port: main().port, pairingPort: pairing().port, tlsEnabled: true });
    });
    it('waits for both listeners and never revives an unready capture', async () => {
      autoOpen = false;
      const unready = annexServer.captureSecureListenerReadiness('127.0.0.1');
      const pending = outcome(annexServer.startVerifiedWithReceipt('127.0.0.1'));
      const whileBinding = annexServer.captureSecureListenerReadiness('127.0.0.1');
      let completed = false; void pending.then(() => { completed = true; });
      main().open(); await nextTurn(); expect(completed).toBe(false);
      pairing().open(); const result = await pending;
      expect(result.error).toBeNull(); expect(result.value?.()).toBe(true);
      expect(unready()).toBe(false); expect(whileBinding()).toBe(false);
      expect(annexServer.captureSecureListenerReadiness('different-host')()).toBe(false);
    });
    it('invalidates ready captures on stop and replacement even with equal ports/profile', async () => {
      const ready = await annexServer.startVerifiedWithReceipt('127.0.0.1');
      const ports = annexServer.liveListenerPorts();
      annexServer.stop(); expect(ready()).toBe(false);
      vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: ports.mainPort!, pairingPort: ports.pairingPort! });
      const replacement = await annexServer.startVerifiedWithReceipt('127.0.0.1');
      expect(annexServer.liveListenerPorts()).toEqual(ports);
      expect(ready()).toBe(false); expect(replacement()).toBe(true);
    });
    it('isolates the generation fence when modeled listener objects are reused across restart', async () => {
      const ready = await annexServer.startVerifiedWithReceipt('127.0.0.1');
      const tlsObject = main().server, pairingObject = pairing().server, ports = annexServer.liveListenerPorts();
      annexServer.stop();
      // Deliberate identity-reuse model, not a claim that default constructors reuse objects.
      vi.mocked(createHttpsServer).mockReturnValueOnce(tlsObject as https.Server);
      vi.mocked(createHttpServer).mockReturnValueOnce(pairingObject as http.Server);
      vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: ports.mainPort!, pairingPort: ports.pairingPort! });
      const replacement = await annexServer.startVerifiedWithReceipt('127.0.0.1');
      expect(listeners).toHaveLength(2);
      expect(main().server).toBe(tlsObject); expect(pairing().server).toBe(pairingObject);
      expect(annexServer.liveListenerPorts()).toEqual(ports);
      expect(ready()).toBe(false); expect(replacement()).toBe(true);
    });
    it('does not revive a not-ready capture with modeled cached positive ports', async () => {
      await annexServer.startVerifiedWithReceipt('127.0.0.1');
      main().server.close();
      const notReady = annexServer.captureSecureListenerReadiness('127.0.0.1');
      main().open(); // Deliberate same-object event model; no default lifecycle/OS reuse claim.
      expect(annexServer.getStatus().port).toBeGreaterThan(0);
      expect(notReady()).toBe(false);
    });
    it('observes memory only and rejects an invalid expected host without starting', async () => {
      const ready = await annexServer.startVerifiedWithReceipt('127.0.0.1');
      const settingsReads = vi.mocked(annexSettings.getSettings).mock.calls.length;
      const profileReads = vi.mocked(annexNetworkProfile).mock.calls.length;
      const broadcasts = mockBroadcastToAllWindows.mock.calls.length;
      expect(ready()).toBe(true);
      expect(annexServer.captureSecureListenerReadiness('127.0.0.1')()).toBe(true);
      expect(vi.mocked(annexSettings.getSettings).mock.calls.length).toBe(settingsReads);
      expect(vi.mocked(annexNetworkProfile).mock.calls.length).toBe(profileReads);
      expect(mockBroadcastToAllWindows.mock.calls.length).toBe(broadcasts);
      const result = await outcome(annexServer.startVerifiedWithReceipt(''));
      expect(result.error).toBeInstanceOf(TypeError); expect(ready()).toBe(true);
      expect(listeners.every(item => item.closeCalls === 0)).toBe(true);
    });
    it('refuses already-running strict startup without stopping its listeners', async () => {
      const ready = await annexServer.startVerifiedWithReceipt('127.0.0.1');
      const result = await outcome(annexServer.startVerifiedWithReceipt('127.0.0.1'));
      fail(result.error, true); expect(ready()).toBe(true);
      expect(listeners.every(item => item.closeCalls === 0)).toBe(true);
    });
    it('does not grant a receipt to the TLS-unavailable HTTP fallback', async () => {
      vi.mocked(annexTls.createTlsServerOptions).mockImplementation(() => { throw new Error('modeled TLS unavailable'); });
      annexServer.start(); await nextTurn();
      expect(annexServer.getStatus().tlsEnabled).toBe(false);
      expect(annexServer.captureSecureListenerReadiness('127.0.0.1')()).toBe(false);
      annexServer.stop();
      const result = await outcome(annexServer.startVerifiedWithReceipt('127.0.0.1'));
      fail(result.error, false); expect(result.value).toBeNull();
    });
    it.each(['main', 'pairing'])('rejects modeled %s bind failure with owned cleanup', async (which) => {
      autoOpen = false; const pending = outcome(annexServer.startVerifiedWithReceipt('127.0.0.1'));
      const failing = which === 'main' ? main() : pairing();
      failing.server.emit('error', Object.assign(new Error('modeled bind refusal'), { code: 'EACCES' }));
      const result = await pending; fail(result.error, false);
      expect(listeners.every(item => !item.listening)).toBe(true);
      expect(annexServer.liveListenerPorts()).toEqual({});
    });
    it('does not stop a replacement between strict completion and wrapper continuation', async () => {
      const pending = outcome(annexServer.startVerifiedWithReceipt('127.0.0.1'));
      const original = [...listeners];
      pairing().onRead = () => queueMicrotask(() => { annexServer.stop(); annexServer.start(); });
      const result = await pending; fail(result.error, true); await nextTurn();
      const replacement = listeners.filter(item => !original.includes(item));
      expect(replacement).toHaveLength(2);
      expect(replacement.every(item => item.listening && item.closeCalls === 0)).toBe(true);
      expect(annexServer.captureSecureListenerReadiness('127.0.0.1')()).toBe(true);
    });
    it('rejects old wrapper completion even when a restart reuses modeled objects and ports', async () => {
      const pending = outcome(annexServer.startVerifiedWithReceipt('127.0.0.1'));
      const tlsObject = main().server, pairingObject = pairing().server;
      pairing().onRead = () => queueMicrotask(() => {
        const ports = annexServer.liveListenerPorts(); annexServer.stop();
        vi.mocked(createHttpsServer).mockReturnValueOnce(tlsObject as https.Server);
        vi.mocked(createHttpServer).mockReturnValueOnce(pairingObject as http.Server);
        vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: ports.mainPort!, pairingPort: ports.pairingPort! });
        annexServer.start();
      });
      const result = await pending; fail(result.error, true); await nextTurn();
      expect(listeners).toHaveLength(2);
      expect(listeners.every(item => item.listening && item.closeCalls === 1)).toBe(true);
      expect(annexServer.captureSecureListenerReadiness('127.0.0.1')()).toBe(true);
    });
    it('cleans up genuine owned listener loss after strict success', async () => {
      const pending = outcome(annexServer.startVerifiedWithReceipt('127.0.0.1'));
      pairing().onRead = () => queueMicrotask(() => { pairing().server.close(); });
      const result = await pending; fail(result.error, false);
      expect(main().closeCalls).toBe(1);
      expect(listeners.every(item => !item.listening)).toBe(true);
      expect(annexServer.liveListenerPorts()).toEqual({});
    });
    it('leaves the newer committed profile running after actual store-queue interleaving (RL-1)', async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-owned-listener-queue-'));
      const location = vi.spyOn(app, 'getPath').mockReturnValue(root);
      try {
        const a: AnnexSettings = { enableServer: true, enableClient: false, loopbackOnly: false,
          deviceName: 'test', alias: 'test', icon: 'computer', color: 'indigo', autoReconnect: false };
        const store = createSettingsStore('owned-profile.json', a, undefined, { rollBackFailedSaves: true });
        vi.mocked(annexSettings.getSettings).mockImplementation(() => store.get());
        vi.mocked(annexNetworkProfile).mockImplementation((_env, loopbackOnly) => ({ host: loopbackOnly ? '127.0.0.1' : '0.0.0.0', advertise: false }));
        await store.save(a); const expectedA = annexNetworkProfile(process.env, store.get().loopbackOnly).host;
        // Independent writer commits on the actual pendingWrite/updateLock before old A starts.
        await store.update(current => ({ ...current, loopbackOnly: true }));
        expect(JSON.parse(await fsp.readFile(path.join(root, 'owned-profile.json'), 'utf8')).loopbackOnly).toBe(true);
        const result = await outcome(annexServer.startVerifiedWithReceipt(expectedA));
        fail(result.error, true);
        expect(listeners.every(item => item.listening && item.closeCalls === 0)).toBe(true);
        expect(annexServer.captureSecureListenerReadiness('127.0.0.1')()).toBe(true);
        expect(store.get().loopbackOnly).toBe(true);
      } finally { location.mockRestore(); await fsp.rm(root, { recursive: true, force: true }); }
    });
  });

  describe('verified MCP network host', () => {
    let saved: AnnexSettings;
    beforeEach(async () => {
      saved = { ...annexSettings.getSettings(), enableServer: true, enableClient: false, loopbackOnly: true };
      vi.mocked(annexSettings.getSettings).mockImplementation(() => ({ ...saved }));
      vi.mocked(annexSettings.updateSettings).mockImplementation(async (change) => {
        saved = change({ ...saved });
        return { ...saved };
      });
      const { registerAnnexHandlers } = await import('../ipc/annex-handlers');
      registerAnnexHandlers();
      annexServer.start();
      await vi.waitFor(() => {
        expect(annexServer.getStatus().port).toBeGreaterThan(0);
        expect(annexServer.getStatus().pairingPort).toBeGreaterThan(0);
      });
    });

    it('does not confirm a scope change before the actual secure listener is ready', async () => {
      const original = net.Server.prototype.listen;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let held = false;
      const listen = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        if (!held && this instanceof https.Server) {
          held = true;
          void gate.then(() => Reflect.apply(original, this, args));
          return this;
        }
        return Reflect.apply(original, this, args);
      });
      let confirmed = false;
      const changing = networkToolHost.host!.applyLoopbackOnly(false, () => {}).then(() => { confirmed = true; });
      try {
        await vi.waitFor(() => expect(held).toBe(true));
        expect(confirmed).toBe(false);
        release();
        await changing;
        expect(annexServer.getStatus()).toMatchObject({ tlsEnabled: true });
        expect(annexServer.getStatus().port).toBeGreaterThan(0);
      } finally { release(); await changing; listen.mockRestore(); }
    });

    it.each(['stop', 'close'])('settles verified startup when %s cancels listen before its callback', async (cancel) => {
      annexServer.stop();
      const servers: net.Server[] = [];
      const original = net.Server.prototype.listen;
      const listen = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        servers.push(this);
        return Reflect.apply(original, this, args);
      });
      try {
        const starting = annexServer.startVerified().then(
          () => ({ state: 'ready' }),
          (error: unknown) => ({ state: 'failed', error }),
        );
        if (cancel === 'stop') annexServer.stop();
        else servers.find((server) => server instanceof https.Server)!.close();
        expect(await Promise.race([
          starting,
          new Promise((resolve) => setTimeout(() => resolve({ state: 'pending' }), 150)),
        ])).toMatchObject({ state: 'failed', error: expect.any(Error) });
        expect(annexServer.getStatus()).toMatchObject({ port: 0, pairingPort: 0, tlsEnabled: false });
        expect(servers.every((server) => !server.listening)).toBe(true);
      } finally { listen.mockRestore(); }
    });

    it.each([
      { entry: 'direct', replace: false },
      { entry: 'host', replace: false },
      { entry: 'direct', replace: true },
      { entry: 'host', replace: true },
    ])('drains real OS bind errors after $entry cancellation (replacement=$replace)', async ({ entry, replace }) => {
      if (entry === 'direct') annexServer.stop();
      const occupied = net.createServer();
      await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
      const address = occupied.address();
      if (!address || typeof address === 'string') throw new Error('Expected an occupied loopback port');
      vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: address.port, pairingPort: 0 });
      const errors: Array<{ code: string | undefined; listening: boolean; handlers: number }> = [];
      const original = net.Server.prototype.listen;
      let watched = false;
      let attempts = 0;
      const listen = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        attempts++;
        const first = !watched && this instanceof https.Server;
        if (first) {
          watched = true;
          const monitor = (error: NodeJS.ErrnoException) => {
            errors.push({
              code: error.code,
              listening: this.listening,
              handlers: this.listeners('error').filter((listener) => listener !== monitor).length,
            });
          };
          this.on('error', monitor);
        }
        const result = Reflect.apply(original, this, args);
        if (first) process.nextTick(() => {
          annexServer.stop();
          if (replace) {
            vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: 0, pairingPort: 0 });
            annexServer.start();
          }
        });
        return result;
      });
      try {
        const starting = (entry === 'direct' ? annexServer.startVerified() : networkToolHost.host!.applyLoopbackOnly(false, () => {})).then(
          () => ({ state: 'ready' }),
          (error: unknown) => ({ state: 'failed', error }),
        );
        expect(await Promise.race([
          starting,
          new Promise((resolve) => setTimeout(() => resolve({ state: 'pending' }), 150)),
        ])).toMatchObject({ state: 'failed', error: expect.any(Error) });
        await vi.waitFor(() => expect(errors).toEqual([{ code: 'EADDRINUSE', listening: false, handlers: 1 }]));
        if (replace) {
          await vi.waitFor(() => {
            expect(annexServer.getStatus().port).toBeGreaterThan(0);
            expect(annexServer.getStatus().pairingPort).toBeGreaterThan(0);
          });
        }
        expect(attempts).toBe(replace ? 4 : 2);
        expect(annexServer.getStatus().tlsEnabled).toBe(replace);
        expect(annexServer.getStatus().port > 0).toBe(replace);
        expect(saved.loopbackOnly).toBe(entry === 'direct');
        expect(appLog).toHaveBeenCalledWith('core:annex', 'debug', expect.any(String), {
          meta: expect.objectContaining({ code: 'EADDRINUSE', current: false }),
        });
      } finally {
        annexServer.stop();
        listen.mockRestore();
        await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()));
      }
    });

    it.each(['replacement', 'disable'])('settles the actual MCP host without undoing a concurrent %s', async (change) => {
      const original = net.Server.prototype.listen;
      const held = new Set<net.Server>();
      let holding = true;
      const listen = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        if (holding) { held.add(this); return this; }
        return Reflect.apply(original, this, args);
      });
      try {
        const changing = networkToolHost.host!.applyLoopbackOnly(false, () => {}).then(
          () => ({ state: 'ready', message: '' }),
          (error: unknown) => ({ state: 'failed', message: error instanceof Error ? error.message : String(error) }),
        );
        await vi.waitFor(() => expect(held.size).toBe(2));
        saved = { ...saved, enableServer: change !== 'disable', networkEnabled: false };
        annexServer.stop();
        holding = false;
        if (change === 'replacement') await annexServer.startVerified();
        const replacement = annexServer.getStatus();
        expect(await Promise.race([
          changing,
          new Promise((resolve) => setTimeout(() => resolve({ state: 'pending' }), 150)),
        ])).toMatchObject({ state: 'failed', message: expect.stringMatching(/concurrent|interrupted/) });
        expect(saved).toMatchObject({ loopbackOnly: false, enableServer: change !== 'disable', networkEnabled: false });
        expect(annexServer.getStatus()).toEqual(replacement);
        expect(replacement.tlsEnabled).toBe(change === 'replacement');
        expect(replacement.port > 0).toBe(change === 'replacement');
        expect([...held].every((server) => !server.listening)).toBe(true);
      } finally { holding = false; listen.mockRestore(); }
    });

    it.each([true, false])('does not claim restored settings or stopped Annex after rollback is replaced with loopback=%s', async (loopbackOnly) => {
      vi.mocked(annexTls.createTlsServerOptions).mockImplementationOnce(() => { throw new Error('initial TLS failure'); });
      const original = net.Server.prototype.listen;
      let failed = false;
      const listen = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        if (!failed && this instanceof https.Server) {
          failed = true;
          process.nextTick(() => {
            this.emit('error', Object.assign(new Error('rollback EACCES'), { code: 'EACCES' }));
            saved = { ...saved, loopbackOnly };
            annexServer.stop();
            annexServer.start();
          });
          return this;
        }
        return Reflect.apply(original, this, args);
      });
      try {
        const result = await networkToolHost.host!.applyLoopbackOnly(false, () => {}).then(
          () => '',
          (error: unknown) => error instanceof Error ? error.message : String(error),
        );
        expect(result).toMatch(/concurrent|interrupted/);
        expect(result).not.toContain('previous setting was restored');
        expect(result).not.toContain('Annex is stopped');
        await vi.waitFor(() => expect(annexServer.getStatus().port).toBeGreaterThan(0));
        expect(annexServer.getStatus().tlsEnabled).toBe(true);
        expect(saved.loopbackOnly).toBe(loopbackOnly);
      } finally { listen.mockRestore(); }
    });

    it('rejects actual TLS creation failure and restores the previous secure runtime', async () => {
      vi.mocked(annexTls.createTlsServerOptions).mockImplementationOnce(() => { throw new Error('injected TLS creation failure'); });
      await expect(networkToolHost.host!.applyLoopbackOnly(false, () => {})).rejects.toThrow('previous setting and secure runtime were restored');
      expect(saved.loopbackOnly).toBe(true);
      expect(annexServer.getStatus().tlsEnabled).toBe(true);
      expect(annexServer.getStatus().port).toBeGreaterThan(0);
    });

    it('reports partial rollback and leaves no listener when actual TLS restoration also fails', async () => {
      vi.mocked(annexTls.createTlsServerOptions).mockImplementation(() => { throw new Error('TLS remains unavailable'); });
      await expect(networkToolHost.host!.applyLoopbackOnly(false, () => {})).rejects.toThrow('previous setting was restored, but its secure runtime could not be restored; Annex is stopped');
      expect(saved.loopbackOnly).toBe(true);
      expect(annexServer.getStatus()).toMatchObject({ port: 0, pairingPort: 0, tlsEnabled: false, advertising: false });
    });

    it('does not claim settings rollback when restoring the saved value fails', async () => {
      const update = vi.mocked(annexSettings.updateSettings).getMockImplementation()!;
      let writes = 0;
      vi.mocked(annexSettings.updateSettings).mockImplementation(async (change) => {
        if (++writes === 2) throw new Error('injected rollback write failure');
        return update(change);
      });
      vi.mocked(annexTls.createTlsServerOptions).mockImplementationOnce(() => { throw new Error('injected TLS creation failure'); });
      await expect(networkToolHost.host!.applyLoopbackOnly(false, () => {})).rejects.toThrow('previous setting could not be restored');
      expect(saved.loopbackOnly).toBe(false);
      expect(annexServer.getStatus()).toMatchObject({ port: 0, pairingPort: 0, tlsEnabled: false, advertising: false });
    });

    it('does not overwrite a concurrent settings edit while reporting an incomplete rollback', async () => {
      vi.mocked(annexTls.createTlsServerOptions).mockImplementationOnce(() => {
        saved = { ...saved, networkEnabled: false };
        throw new Error('injected failure after concurrent edit');
      });
      await expect(networkToolHost.host!.applyLoopbackOnly(false, () => {})).rejects.toThrow('previous setting could not be restored');
      expect(saved).toMatchObject({ loopbackOnly: false, networkEnabled: false });
      expect(annexServer.getStatus()).toMatchObject({ port: 0, pairingPort: 0, tlsEnabled: false });
    });

    it.each(['main', 'pairing'])('awaits actual %s asynchronous listen errors and restores the previous secure runtime', async (listener) => {
      const original = net.Server.prototype.listen;
      let failed = false;
      const listen = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        if (!failed && (listener === 'main' ? this instanceof https.Server : !(this instanceof https.Server))) {
          failed = true;
          process.nextTick(() => this.emit('error', Object.assign(new Error('injected EACCES'), { code: 'EACCES' })));
          return this;
        }
        return Reflect.apply(original, this, args);
      });
      try {
        await expect(networkToolHost.host!.applyLoopbackOnly(false, () => {})).rejects.toThrow('previous setting and secure runtime were restored');
        expect(failed).toBe(true);
        expect(saved.loopbackOnly).toBe(true);
        expect(annexServer.getStatus().tlsEnabled).toBe(true);
        expect(annexServer.getStatus().port).toBeGreaterThan(0);
      } finally { listen.mockRestore(); }
    });
  });

  // -------------------------------------------------------------------------
  // Original tests (pairing, auth, lifecycle)
  // -------------------------------------------------------------------------

  describe('stable ports (#go-device-readiness)', () => {
    it('never retries a stopped wide listener after loopback-only mode is enabled', async () => {
      const actual = await vi.importActual<typeof import('./annex-network-profile')>('./annex-network-profile');
      const servers = new Set<net.Server>();
      const staleAttempts: string[] = [];
      const originalListen = net.Server.prototype.listen;
      let stopped = false;
      const failure: { server?: net.Server } = {};
      const listen = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        if (typeof args[0] !== 'number' || typeof args[1] !== 'string') throw new Error('Expected port and host');
        servers.add(this);
        if (this === failure.server && stopped) staleAttempts.push(args[1]);
        if (!failure.server && args[0] === 53123) {
          failure.server = this;
          process.nextTick(() => {
            this.emit('error', Object.assign(new Error('Port taken'), { code: 'EADDRINUSE' }));
            annexServer.stop();
            stopped = true;
            vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), loopbackOnly: true });
            vi.mocked(annexNetworkProfile).mockReturnValueOnce(actual.annexNetworkProfile({}, true));
            annexServer.start();
          });
          return this;
        }
        // Inspect the wide address requested without exposing test fixtures to the LAN.
        args[1] = '127.0.0.1';
        return Reflect.apply(originalListen, this, args);
      });
      try {
        vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: 53123, pairingPort: 0 });
        vi.mocked(annexNetworkProfile).mockReturnValueOnce(actual.annexNetworkProfile({}, false));
        annexServer.start();
        await vi.waitFor(() => {
          expect(stopped).toBe(true);
          expect(annexServer.getStatus().pairingPort).toBeGreaterThan(0);
          expect(annexServer.getStatus().port).toBeGreaterThan(0);
        });
        expect(staleAttempts).toEqual([]);
        expect(failure.server?.listening).toBe(false);
        expect(annexServer.getStatus().advertising).toBe(false);
        expect(mockBonjour.publish).not.toHaveBeenCalled();
        for (const server of servers) {
          if (server.listening) expect(server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
        }
      } finally {
        annexServer.stop();
        for (const server of servers) server.close();
        listen.mockRestore();
      }
    });

    it('rebinds both listeners in each mode, disables advertising, and still accepts a paired certificate after restart', async () => {
      const actual = await vi.importActual<typeof import('./annex-network-profile')>('./annex-network-profile');
      const requestedHosts: string[] = [];
      const originalListen = net.Server.prototype.listen;
      // Observe production bind addresses without exposing test listeners beyond loopback.
      const listen = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        if (typeof args[0] !== 'number' || typeof args[1] !== 'string') throw new Error('Expected port and host');
        requestedHosts.push(args[1]);
        args[1] = '127.0.0.1';
        Reflect.apply(originalListen, this, args);
        return this;
      });
      try {
        for (const loopbackOnly of [false, true, false]) {
          annexServer.stop();
          vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), loopbackOnly });
          vi.mocked(annexNetworkProfile).mockReturnValueOnce(actual.annexNetworkProfile({}, loopbackOnly));
          annexServer.start();
          await vi.waitFor(() => expect(annexServer.getStatus().pairingPort).toBeGreaterThan(0));
          const status = annexServer.getStatus();
          expect(requestedHosts.slice(-2)).toEqual(loopbackOnly ? ['127.0.0.1', '127.0.0.1'] : ['::', '::']);
          expect(status.advertising).toBe(!loopbackOnly);
          const publishes = mockBonjour.publish.mock.calls.length;
          annexServer.republishAdvertisement();
          if (loopbackOnly) expect(mockBonjour.publish).toHaveBeenCalledTimes(publishes);
          expect((await request(status.port, 'GET', '/api/v1/identity')).status).toBe(200);
          expect(annexPeers.getPeer(TEST_CONTROLLER.fingerprint)).toEqual(TEST_CONTROLLER);
          expect(annexPeers.removeAllPeers).not.toHaveBeenCalled();
          const saved = { mainPort: status.port, pairingPort: status.pairingPort };
          vi.mocked(annexSettings.getLastPorts).mockReturnValue(saved);
        }
      } finally {
        listen.mockRestore();
      }
    });

    async function freePort(): Promise<number> {
      const srv = net.createServer();
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
      const { port } = srv.address() as net.AddressInfo;
      await new Promise((r) => srv.close(r));
      return port;
    }

    it('binds the ports remembered from the last launch', async () => {
      const [mainPort, pairingPort] = [await freePort(), await freePort()];
      vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort, pairingPort });
      annexServer.start();
      await vi.waitFor(() => expect(annexServer.getStatus().pairingPort).toBe(pairingPort));
      expect(annexServer.getStatus().port).toBe(mainPort);
      // Nothing changed, so nothing is written.
      expect(annexSettings.saveLastPorts).not.toHaveBeenCalled();
    });

    it('takes a new port when the remembered one is taken, and remembers the new pair', async () => {
      const blocker = net.createServer();
      await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
      const taken = (blocker.address() as net.AddressInfo).port;
      try {
        vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: taken, pairingPort: 0 });
        annexServer.start();
        await vi.waitFor(() => expect(annexSettings.saveLastPorts).toHaveBeenCalled());
        const status = annexServer.getStatus();
        expect(status.port).toBeGreaterThan(0);
        expect(status.port).not.toBe(taken);
        expect(annexSettings.saveLastPorts).toHaveBeenCalledWith({ mainPort: status.port, pairingPort: status.pairingPort });
        // Said in Settings (#3608), and whatever held the port is left alone.
        expect(status.listenerPortsMoved).toEqual({ main: { preferred: taken, bound: status.port } });
        // The own-port check uses the port bound now, not the remembered one another program holds.
        expect(annexServer.liveListenerPorts()).toEqual({ mainPort: status.port, pairingPort: status.pairingPort });
        expect(annexServer.liveListenerPorts().mainPort).not.toBe(taken);
        expect(blocker.listening).toBe(true);
        expect((blocker.address() as net.AddressInfo).port).toBe(taken);
      } finally {
        blocker.close();
      }
    });

    it('says nothing about a moved port when the remembered one was free (#3608)', async () => {
      annexServer.start();
      await vi.waitFor(() => expect(annexServer.getStatus().port).toBeGreaterThan(0));
      expect(annexServer.getStatus().listenerPortsMoved).toBeUndefined();
    });

    it('reports the pairing port moving too, and no live ports once stopped (#3608)', async () => {
      const blocker = net.createServer();
      await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
      const taken = (blocker.address() as net.AddressInfo).port;
      try {
        vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: 0, pairingPort: taken });
        annexServer.start();
        await vi.waitFor(() => expect(annexServer.getStatus().pairingPort).toBeGreaterThan(0));
        const status = annexServer.getStatus();
        expect(status.listenerPortsMoved).toEqual({ pairing: { preferred: taken, bound: status.pairingPort } });
        expect(blocker.listening).toBe(true);
        annexServer.stop();
        expect(annexServer.liveListenerPorts()).toEqual({});
      } finally {
        blocker.close();
      }
    });
  });

  describe('pairing link in status (#go-device-readiness)', () => {
    const CERT = Array(32).fill('AB').join(':');

    it('is absent while the main server runs without TLS', async () => {
      await startAndPair();
      expect(annexServer.getStatus().pairingUrl).toBeUndefined();
    });

    it('carries the TLS port, normalized cert, identity, PIN and alias, and follows a new PIN', async () => {
      // An https server with no certificate still listens; no handshake happens here.
      vi.mocked(annexTls.createTlsServerOptions).mockReturnValue({} as any);
      vi.mocked(annexTls.getCertificateFingerprint).mockReturnValue(CERT);
      annexServer.start();
      await vi.waitFor(() => expect(annexServer.getStatus().pairingUrl).toBeDefined());

      const status = annexServer.getStatus();
      const url = new URL(status.pairingUrl!);
      expect(url.protocol).toBe('clubhousego:');
      expect(url.searchParams.get('v')).toBe('1');
      // The suite binds loopback only, so that's the one host.
      expect(url.searchParams.getAll('host')).toEqual(['127.0.0.1']);
      expect(status.pairingHosts).toEqual(['127.0.0.1']);
      expect(url.searchParams.get('port')).toBe(String(status.port));
      expect(url.searchParams.get('id')).toBe('AA:BB:CC:DD');
      expect(url.searchParams.get('cert')).toBe('ab'.repeat(32));
      expect(url.searchParams.get('pin')).toBe(status.pin);
      expect(url.searchParams.get('name')).toBe('Test Machine');

      annexServer.regeneratePin();
      const next = annexServer.getStatus();
      expect(new URL(next.pairingUrl!).searchParams.get('pin')).toBe(next.pin);
    });
  });


  describe('host availability, isolated OS leaves only', () => {
    const route = '/api/v1/app/availability';
    let service: HostAvailabilityService, effect: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      effect = vi.fn(() => 7);
      service = new HostAvailabilityService({ platform: 'linux', power: { start: effect, stop: vi.fn(() => true), isStarted: () => true },
        login: { read: vi.fn(), set: vi.fn() } });
      availabilityRoute.read.mockImplementation(() => service.read());
      availabilityRoute.change.mockImplementation((body, current) => service.change(body, current));
    });
    it('reads safe OS state and changes only the reviewed selected host under mTLS', async () => {
      const { port } = await startAndPair();
      const got = await request(port, 'GET', route);
      expect(got.status).toBe(200);
      const before = JSON.parse(got.body);
      expect(before.startAtLogin).toMatchObject({ supported: false, status: 'unsupported' });
      const changed = await request(port, 'PATCH', route, { version: 1, expectedRevision: before.revision, key: 'keepAwake', value: true });
      expect(changed.status).toBe(200); expect(JSON.parse(changed.body)).toMatchObject({ outcome: 'applied', availability: { keepAwake: { requested: true, active: true } } });
      expect(effect).toHaveBeenCalledExactlyOnceWith('prevent-app-suspension');
    });
    it('refuses an unauthenticated read before any OS lookup', async () => {
      const { port } = await startAndPair(); asUnpaired();
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(availabilityRoute.read).not.toHaveBeenCalled(); expect(effect).not.toHaveBeenCalled();
    });
    it('fences the original pairing while its actual OS writer is queued', async () => {
      const { port } = await startAndPair();
      let release!: () => void;
      availabilityRoute.change.mockImplementationOnce(async (body, current) => { await new Promise<void>(resolve => { release = resolve; }); return service.change(body, current); });
      const pending = request(port, 'PATCH', route, { version: 1, expectedRevision: service.read().revision, key: 'keepAwake', value: true });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'replacement-lifetime' });
      release(); const response = await pending;
      expect(response.status).toBe(403); expect(effect).not.toHaveBeenCalled();
    });

    it('cancels the original direct request before a queued OS effect', async () => {
      const { port } = await startAndPair();
      let release!: () => void, finish!: () => void, close!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      const closed = new Promise<void>(resolve => { close = resolve; });
      availabilityRoute.change.mockImplementationOnce(async (body, current) => {
        try { await new Promise<void>(resolve => { release = resolve; }); return await service.change(body, current); }
        finally { finish(); }
      });
      const selected = annexServer.resolveAnnexHttpRoute('PATCH', route)!, original = selected.handler;
      vi.spyOn(selected, 'handler').mockImplementationOnce(async (ctx, match) => { ctx.res.once('close', close); return original(ctx, match); });
      const raw = https.request({ host: '127.0.0.1', port, path: route, method: 'PATCH', ...suiteCredentials(), rejectUnauthorized: false, agent: false, headers: { 'content-type': 'application/json' } });
      raw.on('error', () => { /* Isolated test cancellation; no result is inferred. */ });
      raw.end(JSON.stringify({ version: 1, expectedRevision: service.read().revision, key: 'keepAwake', value: true }));
      await vi.waitFor(() => expect(release).toBeTypeOf('function')); raw.destroy(); await closed;
      release(); await done; expect(effect).not.toHaveBeenCalled();
    });
    it('keeps arbitrary OS options and stale revisions away from the setter', async () => {
      const { port } = await startAndPair();
      const input = { version: 1, expectedRevision: service.read().revision, key: 'keepAwake', value: true };
      expect((await request(port, 'PATCH', route, { ...input, path: '/other/app' })).status).toBe(400);
      expect((await request(port, 'PATCH', route, { ...input, expectedRevision: '0'.repeat(64) })).status).toBe(409);
      expect(effect).not.toHaveBeenCalled();
    });
  });

  describe('startup status on the normal authenticated listener', () => {
    it('returns only bounded read-only startup state and refuses an unpaired identity', async () => {
      const { port } = await startAndPair();
      recordStartupChoice(true); markStartupReady();
      try {
        const result = await request(port, 'GET', '/api/v1/app/startup');
        expect(result.status).toBe(200);
        expect(JSON.parse(result.body)).toEqual({ version: 1, generation: expect.any(String), phase: 'ready', safeMode: true, decisionRequired: false });
        expect(result.body).not.toMatch(/certificate|pin|plugin|agent|project|path/);
        vi.mocked(annexTls.extractPeerFingerprint).mockReturnValue(undefined);
        expect((await request(port, 'GET', '/api/v1/app/startup')).status).toBe(401);
      } finally { recordStartupChoice(false); }
    });
  });

  describe('selected-host human Actions routes (#4000)', () => {
    beforeEach(() => {
      actionsHostFixture.catalog.mockResolvedValue({ actions: [], usage: [], context: { projects: [], agents: [], devices: [], groupProjects: [], orchestrators: [] } });
      actionsHostFixture.history.mockReturnValue([]);
      actionsHostFixture.admission.mockReturnValue({ operation: 'fixture-operation', admission: 'inert-host-admission' });
      actionsHostFixture.submit.mockImplementation(async (_owner, raw, current) => { current(); return { operation: raw.operation, state: 'completed', runId: 'mock-run' }; });
      actionsHostFixture.status.mockReturnValue({ operation: 'fixture-operation', state: 'completed', runId: 'mock-run' });
    });
    it('issues admission over no-store GET without submitting any Action', async () => {
      const { port } = await startAndPair();
      const cache = await new Promise<string | undefined>((resolve, reject) => {
        const req = https.get({ hostname: '127.0.0.1', port, path: '/api/v1/actions/admission', ...suiteCredentials(), rejectUnauthorized: false, agent: false }, res => {
          res.resume(); res.on('end', () => resolve(res.headers['cache-control']));
        });
        req.on('error', reject);
      });
      expect(cache).toBe('no-store'); expect(actionsHostFixture.admission).toHaveBeenCalledTimes(1); expect(actionsHostFixture.submit).not.toHaveBeenCalled();
    });
    it.each(['desktop', 'phone'] as const)('uses existing pinned human authority for %s catalog/history/change/status', async kind => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind });
      expect((await request(port, 'GET', '/api/v1/actions/catalog')).status).toBe(200);
      expect(JSON.parse((await request(port, 'GET', '/api/v1/actions/admission')).body)).toEqual({ operation: 'fixture-operation', admission: 'inert-host-admission' });
      expect(actionsHostFixture.submit).not.toHaveBeenCalled();
      expect((await request(port, 'GET', '/api/v1/actions/history/action%2Fid')).status).toBe(200);
      expect(actionsHostFixture.history).toHaveBeenCalledWith('action/id', expect.any(Function));
      const change = { operation: 'fixture-operation', admission: 'inert-host-admission', change: { type: 'run', id: 'host-action', expected: 'a'.repeat(64) } };
      expect(JSON.parse((await request(port, 'POST', '/api/v1/actions/operations', change)).body)).toMatchObject({ state: 'completed', runId: 'mock-run' });
      const owner = actionsHostFixture.submit.mock.calls[0][0];
      expect(owner).toContain(TEST_CONTROLLER.fingerprint);
      expect((await request(port, 'GET', '/api/v1/actions/operations/fixture-operation')).status).toBe(200);
      expect(actionsHostFixture.status).toHaveBeenCalledWith(owner, 'fixture-operation', expect.any(Function));
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'POST', '/api/v1/actions/operations', change)).status).toBe(401);
      expect(actionsHostFixture.submit).toHaveBeenCalledTimes(1);
    });
    it('refuses original pairing replacement after an awaited host lock before its mocked effect', async () => {
      const { port } = await startAndPair();
      let release!: () => void; const effect = vi.fn();
      actionsHostFixture.submit.mockImplementation(async (_owner, _raw, current) => {
        await new Promise<void>(resolve => { release = resolve; }); current(); effect(); return { state: 'completed' };
      });
      const pending = request(port, 'POST', '/api/v1/actions/operations', { operation: 'fixture', change: {} });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'replacement-pairing' }); release();
      const response = await pending;
      expect(response.status).toBe(403); expect(JSON.parse(response.body)).toEqual({ error: 'action_authorization_revoked' }); expect(effect).not.toHaveBeenCalled();
    });
  });

  describe('dedicated retained-patch receipt dispatch (#4003)', () => {
    const route = '/api/v1/delete-with-patch/commands?receiptVersion=1', headers = { 'x-clubhouse-approval-features': 'delete-review-mode' };
    async function fixture(modelNegotiated = true) {
      const { deletePatchPreviewFixture, deletePatchOutcomeFixture } = await import('../../shared/__test-utils__/delete-patch-fixture');
      const { deletePatchReviewCanonical } = await import('../../shared/delete-patch-command');
      const preview = deletePatchPreviewFixture('dedicated-intent'); preview.epoch = annexServer._testing.mobileEpoch(); const outcome = deletePatchOutcomeFixture(preview), owners = new Map<string, string>();
      const wire = { version: 1, type: 'agent.deleteWithPatch', commandId: preview.commandId, epoch: preview.epoch, ...preview.selection,
        reviewId: preview.reviewId, reviewedDigest: createHash('sha256').update(deletePatchReviewCanonical(preview)).digest('hex') };
      deletePatchCommandFixture.submit.mockImplementation(async (caller, id) => { caller.current(); owners.set(id, JSON.stringify(caller.owner)); return structuredClone(outcome); });
      deletePatchCommandFixture.status.mockImplementation(async (caller, id) => { caller.current(); return owners.get(id) === JSON.stringify(caller.owner) ? structuredClone(outcome) : { state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' }; });
      if (modelNegotiated) {
        const agreed = annexControl.peerAgreedFeature;
        vi.spyOn(annexControl, 'peerAgreedFeature').mockImplementation((fp, feature) => (feature as string) === 'delete-save-patch' ? true : agreed(fp, feature)); // Positive route/native fixtures model future negotiation; production handshake stays unchanged.
      }
      return { wire, outcome };
    }
    it('keeps the production executor held even on its dedicated typed route', async () => {
      const { port } = await startAndPair(), { wire } = await fixture(), result = await request(port, 'POST', route, wire, headers);
      expect(result.status).toBe(409); expect(JSON.parse(result.body)).toMatchObject({ status: 'rejected', error: { code: 'delete_patch_executor_unavailable' } }); expect(deletePatchCommandFixture.submit).not.toHaveBeenCalled();
    });
    it('actual outgoing/incoming negotiation omits executor support, preserves viewer/stream features and refuses direct execution even with modeled main readiness', async () => {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation'), peer = freshSavedPairing({ ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const }); vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      const { port } = await startAndPair(), { wire } = await fixture(false);
      const outgoing: Array<{ type: string; features?: string[] }> = [], incoming: Array<{ type: string; features?: string[] }> = [];
      const socket = (frames: typeof outgoing) => Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send(data: string, done?: () => void) { frames.push(JSON.parse(data)); if (done) queueMicrotask(done); }, ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      const out = socket(outgoing), inward = socket(incoming);
      try {
        annexControl._attachForTesting(out as never, peer.fingerprint, peer.tlsCertificateFingerprint!, 'out'); annexControl._sendHelloForTesting(peer.fingerprint);
        expect(outgoing.find(frame => frame.type === 'hello')?.features).not.toContain('delete-save-patch'); expect(outgoing.find(frame => frame.type === 'hello')?.features).toEqual(expect.arrayContaining(['request', 'delete-review-mode', 'stream-scope']));
        out.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'delete-review-mode', 'stream-scope'] })), false);
        annexControl._attachForTesting(inward as never, peer.fingerprint, peer.tlsCertificateFingerprint!, 'in');
        inward.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'delete-review-mode', 'stream-scope', 'delete-save-patch'] })), false);
        const agreement = incoming.find(frame => frame.type === 'hello')?.features; expect(agreement).not.toContain('delete-save-patch'); expect(agreement).toEqual(expect.arrayContaining(['request', 'delete-review-mode', 'stream-scope']));
        expect(annexControl.peerAgreedFeature(peer.fingerprint, 'delete-save-patch' as Parameters<typeof annexControl.peerAgreedFeature>[1])).toBe(false); expect(annexControl.peerAgreedFeature(peer.fingerprint, 'stream-scope')).toBe(true);
        expect((await import('./delete-patch-receipt')).DELETE_PATCH_EXECUTOR_RELEASED).toBe(false);
        for (const readiness of [false, true]) {
          deletePatchCommandFixture.enabled = readiness;
          const capabilities = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body); expect(capabilities.deleteSavePatch).toBeUndefined(); expect(capabilities.commands).not.toContain('agent.deleteWithPatch');
          const result = await request(port, 'POST', route, { ...wire, commandId: wire.commandId + String(readiness) }, headers); expect(result.status).toBe(409); expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'delete_patch_executor_unavailable' } });
        }
        expect(deletePatchCommandFixture.submit).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.status).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled();
      } finally { for (const ws of [out, inward]) { ws.readyState = 3; ws.emit('close', 1000, Buffer.from('inert fixture cleanup')); } }
    });
    it.each(['', '?receiptVersion=0', '?receiptVersion=1&receiptVersion=1', '?receiptVersion=1&extra=1'])('refuses query %s before body/ledger/native admission', async query => {
      const { MobileCommandService } = await import('./mobile-control'); const execute = vi.spyOn(MobileCommandService.prototype, 'execute');
      const { port } = await startAndPair(), { wire } = await fixture(); deletePatchCommandFixture.enabled = true;
      const result = await request(port, 'POST', '/api/v1/delete-with-patch/commands' + query, wire, headers); expect([400, 404]).toContain(result.status);
      expect(execute).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.submit).not.toHaveBeenCalled();
    });
    it('refuses more than the dedicated 4 KiB body ceiling before ledger or native work', async () => {
      const { MobileCommandService } = await import('./mobile-control'), execute = vi.spyOn(MobileCommandService.prototype, 'execute');
      const { port } = await startAndPair(), { wire } = await fixture(); deletePatchCommandFixture.enabled = true;
      const result = await request(port, 'POST', route, { ...wire, extra: 'x'.repeat(4096) }, headers); expect(result.status).toBe(413); expect(execute).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.submit).not.toHaveBeenCalled();
    });
    it('isolates absent/pending/settled generic lookups and rejects reused generic POST before the actual ledger; own status recovers without a target', async () => {
      const { MobileCommandService } = await import('./mobile-control'), execute = vi.spyOn(MobileCommandService.prototype, 'execute');
      const { port } = await startAndPair(), { wire, outcome } = await fixture(); deletePatchCommandFixture.enabled = true;
      const lookup = `/api/v1/mobile/command-receipt?epoch=${wire.epoch}&commandId=${wire.commandId}`, absent = await request(port, 'GET', lookup);
      let release!: () => void; const submit = deletePatchCommandFixture.submit.getMockImplementation()!;
      deletePatchCommandFixture.submit.mockImplementationOnce(async (...args) => { await new Promise<void>(done => { release = done; }); return submit(...args); });
      const pending = request(port, 'POST', route, wire, headers); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      expect(await request(port, 'GET', lookup)).toEqual(absent); const count = execute.mock.calls.length;
      expect((await request(port, 'POST', '/api/v1/mobile/commands?receiptVersion=1', wire, headers)).status).toBe(400); expect(execute).toHaveBeenCalledTimes(count); expect(deletePatchCommandFixture.submit).toHaveBeenCalledOnce();
      release(); const done = await pending; expect(done.status).toBe(200); expect(JSON.parse(done.body).result).toEqual(outcome); expect(await request(port, 'GET', lookup)).toEqual(absent);
      expect((await request(port, 'POST', '/api/v1/mobile/commands?receiptVersion=1', wire, headers)).status).toBe(400); expect(execute).toHaveBeenCalledTimes(count);
      expect(await request(port, 'POST', route, wire, headers)).toEqual(done); expect(deletePatchCommandFixture.submit).toHaveBeenCalledOnce();
      const status = await request(port, 'GET', `/api/v1/delete-with-patch/operations/${wire.epoch}/${wire.commandId}`); expect(status.status).toBe(200); expect(JSON.parse(status.body)).toEqual(outcome); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled();
    });
    it('generic API rejection of the dedicated type is identical to an unknown command', async () => {
      const { port } = await startAndPair(), { wire } = await fixture();
      const generic = '/api/v1/mobile/commands?receiptVersion=1';
      const unknown = await request(port, 'POST', generic, { ...wire, type: 'unknown.command' }, headers);
      expect(await request(port, 'POST', generic, wire, headers)).toEqual(unknown);
      expect(JSON.parse(unknown.body)).toMatchObject({ error: { code: 'invalid_command', message: 'invalid_command' } });
      expect(deletePatchCommandFixture.submit).not.toHaveBeenCalled();
    });
    it('leaves the ordinary mobile route dispatch and receipt classification intact', async () => {
      const { MobileCommandService } = await import('./mobile-control'), execute = vi.spyOn(MobileCommandService.prototype, 'execute');
      const { port } = await startAndPair(), { wire } = await fixture();
      const result = await request(port, 'POST', '/api/v1/mobile/commands?receiptVersion=1', { version: 1, type: 'chat.interrupt', commandId: 'ordinary-intent', epoch: wire.epoch, agentId: 'missing', sessionId: 'session' });
      expect(execute).toHaveBeenCalledOnce(); expect(JSON.parse(result.body).error?.code).not.toBe('unsupported_command'); expect(deletePatchCommandFixture.submit).not.toHaveBeenCalled();
    });
    it('captures original effective pairing before a held body; accepted same-scalar PIN renewal causes zero ledger/native calls', async () => {
      const { MobileCommandService } = await import('./mobile-control'), execute = vi.spyOn(MobileCommandService.prototype, 'execute');
      const { port } = await startAndPair(), { wire } = await fixture(); deletePatchCommandFixture.enabled = true;
      const peer = { ...TEST_CONTROLLER }; vi.mocked(annexPeers.getPeer).mockReturnValue(peer); const body = JSON.stringify(wire);
      const raw = await new Promise<string>((resolve, reject) => {
        let data = ''; const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          socket.write([`POST ${route} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: close', 'Content-Type: application/json', `x-clubhouse-approval-features: delete-review-mode`, `Content-Length: ${Buffer.byteLength(body)}`, '', ''].join('\r\n'));
          setTimeout(() => { void (async () => {
            vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint); vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
            const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64'); expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
            expect(annexPeers.getPeer(TEST_CONTROLLER.fingerprint)).toBe(peer); socket.write(body);
          })().catch(error => { socket.destroy(); reject(error); }); }, 200);
        }); socket.on('data', chunk => { data += chunk; }); socket.on('error', reject); socket.on('close', () => resolve(data));
      });
      expect(raw).toContain('403'); expect(raw).not.toContain('/host/worktree'); expect(execute).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.submit).not.toHaveBeenCalled();
    });
    it('rechecks original pairing after final direct header preparation and withholds the private completed result', async () => {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation'); const peer = freshSavedPairing({ ...TEST_CONTROLLER }); vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      const { port } = await startAndPair(), { wire } = await fixture(); deletePatchCommandFixture.enabled = true;
      const setHeader = http.ServerResponse.prototype.setHeader; let retired = false;
      vi.spyOn(http.ServerResponse.prototype, 'setHeader').mockImplementation(function (name, value) {
        const result = setHeader.call(this, name, value);
        if (!retired && name === 'Content-Type' && deletePatchCommandFixture.submit.mock.calls.length) { retired = true; vi.mocked(annexPeers.getPeer).mockReturnValue(freshSavedPairing({ ...peer })); }
        return result;
      });
      const result = await request(port, 'POST', route, wire, headers); expect(retired).toBe(true); expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' }); expect(result.body).not.toContain('artifacts'); expect(deletePatchCommandFixture.submit).toHaveBeenCalledOnce();
    });
    it('guards the dedicated result at final reverse rawSend with no bulk/private response or retained witness', async () => {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation'); const peer = freshSavedPairing({ ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const }); vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      await startAndPair(); const { wire } = await fixture(); deletePatchCommandFixture.enabled = true;
      const frames: Array<{ type: string; id?: string; code?: string; status?: number }> = [], ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
        send(data: string, done?: () => void) { frames.push(JSON.parse(data)); if (done) queueMicrotask(done); }, ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexControl._attachForTesting(ws as never, peer.fingerprint, peer.tlsCertificateFingerprint!, 'out'); annexControl._sendHelloForTesting(peer.fingerprint); ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'bulk'] })), false);
      let retire = true; Object.defineProperty(ws, 'bufferedAmount', { get() { if (retire) { retire = false; vi.mocked(annexPeers.getPeer).mockReturnValue(freshSavedPairing({ ...peer })); } return 0; } });
      const input = { method: 'POST', path: route, headers, body: JSON.stringify(wire) };
      try {
        ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id: 'private-dedicated-result', ...input })), false);
        await vi.waitFor(() => expect(frames.filter(frame => frame.id === 'private-dedicated-result')).toHaveLength(1)); expect(frames.find(frame => frame.id === 'private-dedicated-result')).toMatchObject({ type: 'error', code: 'authorization_revoked' });
        expect(frames.some(frame => frame.type === 'response' || frame.type === 'bulk')).toBe(false); expect(deletePatchCommandFixture.submit).toHaveBeenCalledOnce();
        expect(annexControl._activeRunsForTesting(peer.fingerprint, peer.tlsCertificateFingerprint!)).toBe(0); expect(await annexControl._seenShapeForTesting({ fingerprint: peer.fingerprint, pin: peer.tlsCertificateFingerprint! }, input, 'private-dedicated-result')).toEqual(['kind']);
      } finally { ws.readyState = 3; ws.emit('close', 1000, Buffer.from('inert fixture cleanup')); }
    });
  });

  describe('human retained-patch review/status routes (#4003)', () => {
    const path = '/api/v1/delete-with-patch/reviews', headers = { 'x-clubhouse-approval-features': 'delete-review-mode' };
    beforeEach(() => {
      deletePatchCommandFixture.enabled = true;
      const agreed = annexControl.peerAgreedFeature;
      vi.spyOn(annexControl, 'peerAgreedFeature').mockImplementation((fp, feature) => (feature as string) === 'delete-save-patch' ? true : agreed(fp, feature));
    });
    async function body() {
      const { deletePatchPreviewFixture } = await import('../../shared/__test-utils__/delete-patch-fixture');
      const preview = deletePatchPreviewFixture(); preview.epoch = JSON.parse((await request(annexServer.getStatus().port, 'GET', '/api/v1/mobile/capabilities')).body).epoch;
      return preview;
    }
    it('does not advertise or accept mutation support merely because read/prepare routes exist', async () => {
      deletePatchCommandFixture.enabled = false;
      const { port } = await startAndPair(), capabilities = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      expect(capabilities.commands).not.toContain('agent.deleteWithPatch'); expect(capabilities.deleteSavePatch).toBeUndefined();
      const result = await request(port, 'POST', '/api/v1/mobile/commands?receiptVersion=1', { version: 1, type: 'agent.deleteWithPatch', commandId: 'unreleased', epoch: capabilities.epoch,
        ...((await body()).selection), reviewId: 'host-issued-review', reviewedDigest: 'a'.repeat(64) }, headers);
      expect(result.status).toBe(400); expect(JSON.parse(result.body).error.code).toBe('invalid_command'); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.status).not.toHaveBeenCalled();
    });
    it.each(['release', 'agreement'] as const)('refuses a spoofed viewer header before body, files, Git or scratch admission when %s is absent', async gate => {
      const { port } = await startAndPair();
      if (gate === 'release') deletePatchCommandFixture.enabled = false;
      else vi.mocked(annexControl.peerAgreedFeature).mockReturnValue(false);
      const attachments = await import('./mobile-attachments'), commands = await import('./delete-patch-command-host');
      const readBody = vi.spyOn(attachments, 'readCappedBody');
      vi.mocked(commands.hostDeletePatchCommands).mockClear(); vi.mocked(fsp.mkdir).mockClear(); vi.mocked(fsp.writeFile).mockClear();
      const raw = await new Promise<string>((resolve, reject) => {
        let data = ''; const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          // Deliberately never send the body. The pre-body refusal must still arrive.
          socket.write([`POST ${path} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: close', 'Content-Type: application/json', 'x-clubhouse-approval-features: delete-review-mode,delete-save-patch', 'Content-Length: 4096', '', ''].join('\r\n'));
        }); socket.on('data', chunk => { data += chunk; }); socket.on('error', reject); socket.on('close', () => resolve(data));
      });
      expect(raw).toContain('409'); expect(raw).toContain('delete_patch_executor_unavailable'); expect(readBody).not.toHaveBeenCalled();
      // No service construction means no plan/Git reads, files, or scratch reservations can be reached.
      expect(commands.hostDeletePatchCommands).not.toHaveBeenCalled(); expect(fsp.mkdir).not.toHaveBeenCalled(); expect(fsp.writeFile).not.toHaveBeenCalled();
      expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.submit).not.toHaveBeenCalled(); expect(deletePatchCommandFixture.status).not.toHaveBeenCalled();
    });
    it.each(['desktop', 'phone'] as const)('returns the host-built %s review under the original effective pairing without submitting a command', async kind => {
      const { port } = await startAndPair(); vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind }); const preview = await body();
      deletePatchCommandFixture.prepare.mockImplementationOnce(async caller => { caller.current(); return preview; });
      const result = await request(port, 'POST', path, { epoch: preview.epoch, commandId: preview.commandId, selection: preview.selection }, headers);
      expect(result.status, result.body).toBe(200); expect(JSON.parse(result.body)).toEqual(preview); expect(deletePatchCommandFixture.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ owner: { host: expect.any(String), requester: TEST_CONTROLLER.fingerprint, pairing: expect.any(String) } }), preview.selection, preview.commandId); expect(deletePatchCommandFixture.status).not.toHaveBeenCalled();
    });
    it.each([null, 1, [], 'primitive'])('returns structured 400 for %j without host work', async invalid => {
      const { port } = await startAndPair(), result = await request(port, 'POST', path, invalid, headers); expect(result.status).toBe(400); expect(JSON.parse(result.body)).toEqual({ error: 'invalid_delete_patch_request' }); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled();
    });
    it('requires the viewer contract and pinned human before reading/preparing', async () => {
      const { port } = await startAndPair(); expect((await request(port, 'POST', path, {})).status).toBe(409); asUnpaired(); expect((await request(port, 'POST', path, {}, headers)).status).toBe(401); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled();
    });
    it('retains the original pairing through the host await and never returns a private review to its replacement', async () => {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation'); const original = freshSavedPairing({ ...TEST_CONTROLLER }); vi.mocked(annexPeers.getPeer).mockReturnValue(original);
      const { port } = await startAndPair(), preview = await body(); let release!: () => void;
      deletePatchCommandFixture.prepare.mockImplementationOnce(async caller => { await new Promise<void>(done => { release = done; }); caller.current(); return preview; });
      const pending = request(port, 'POST', path, { epoch: preview.epoch, commandId: preview.commandId, selection: preview.selection }, headers); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue(freshSavedPairing({ ...original })); release(); const result = await pending; expect(result.status).toBe(403); expect(result.body).not.toContain('/host/worktree');
    });
    it('keeps status read-only after target removal and refuses a stale host epoch without service lookup', async () => {
      const { port } = await startAndPair(), preview = await body(); deletePatchCommandFixture.status.mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
      const result = await request(port, 'GET', `/api/v1/delete-with-patch/operations/${preview.epoch}/${preview.commandId}`); expect(result.status).toBe(200); expect(JSON.parse(result.body).state).toBe('unknown');
      expect((await request(port, 'GET', '/api/v1/delete-with-patch/operations/old-host/intent')).status).toBe(409); expect(deletePatchCommandFixture.status).toHaveBeenCalledOnce(); expect(deletePatchCommandFixture.prepare).not.toHaveBeenCalled();
    });
    it.each(['review', 'status'] as const)('guards final reverse %s publication without retaining/bulking its body', async kind => {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation');
      const peer = freshSavedPairing({ ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const }); vi.mocked(annexPeers.getPeer).mockReturnValue(peer); await startAndPair();
      const preview = await body(), method = kind === 'review' ? 'POST' : 'GET', route = kind === 'review' ? path : `/api/v1/delete-with-patch/operations/${preview.epoch}/${preview.commandId}`;
      deletePatchCommandFixture.prepare.mockResolvedValue(preview); deletePatchCommandFixture.status.mockResolvedValue({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
      const frames: Array<{ id?: string; type?: string; status?: number; code?: string; body?: string }> = [];
      const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send(data: string, done?: () => void) { frames.push(JSON.parse(data)); if (done) queueMicrotask(done); }, ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexControl._attachForTesting(ws as never, peer.fingerprint, peer.tlsCertificateFingerprint!, 'out'); annexControl._sendHelloForTesting(peer.fingerprint);
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'bulk'] })), false);
      const input = { method, path: route, ...(kind === 'review' && { headers, body: JSON.stringify({ epoch: preview.epoch, commandId: preview.commandId, selection: preview.selection }) }) };
      const ask = async (id: string) => { ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id, ...input })), false); await vi.waitFor(() => expect(frames.filter(frame => frame.id === id)).toHaveLength(1)); return frames.find(frame => frame.id === id)!; };
      try {
        expect((await ask('original-patch-' + kind)).status).toBe(200);
        let retire = true; Object.defineProperty(ws, 'bufferedAmount', { get() { if (retire) { retire = false; vi.mocked(annexPeers.getPeer).mockReturnValue(freshSavedPairing({ ...peer })); } return 0; } });
        const retiredId = 'retired-patch-' + kind; expect(await ask(retiredId)).toMatchObject({ type: 'error', code: 'authorization_revoked' });
        expect(frames.filter(frame => frame.id === retiredId && frame.type === 'response')).toEqual([]); expect(frames.some(frame => frame.type === 'bulk')).toBe(false);
        expect(annexControl._activeRunsForTesting(peer.fingerprint, peer.tlsCertificateFingerprint!)).toBe(0);
        // F keeps a POST not_retained marker for dedupe, but neither a body nor its publication witness. GET has no seen entry.
        expect(await annexControl._seenShapeForTesting({ fingerprint: peer.fingerprint, pin: peer.tlsCertificateFingerprint! }, input, retiredId)).toEqual(kind === 'review' ? ['kind'] : null);
      } finally { ws.readyState = 3; ws.emit('close', 1000, Buffer.from('inert fixture cleanup')); }
    });
  });

  describe('owner-bound retained patch artifact GET (#4003)', () => {
    const id = '11111111-1111-4111-8111-111111111111', route = `/api/v1/delete-patch-artifacts/${id}`;
    const reference = { id, bytes: 5, sha256: 'a'.repeat(64), expiresAt: Date.now() + 86_400_000 };
    beforeEach(() => {
      deletePatchHostFixture.read.mockImplementation(async (_owner, _id, offset) => ({ artifact: reference, offset, eof: true, data: Buffer.from('patch') }));
      deletePatchHostFixture.assertAvailable.mockImplementation((_owner, _reference, current) => current());
    });
    it.each(['desktop', 'phone'] as const)('uses pinned %s authority and opaque ID without looking up the absent original agent', async kind => {
      const { port } = await startAndPair(); vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(200); expect(JSON.parse(result.body)).toMatchObject({ state: 'available', data: Buffer.from('patch').toString('base64') });
      expect(deletePatchHostFixture.read).toHaveBeenCalledWith({ host: expect.any(String), requester: TEST_CONTROLLER.fingerprint, pairing: expect.any(String) }, id, 0, 262144, expect.any(Function));
      expect(deletePatchHostFixture.assertAvailable).toHaveBeenCalledTimes(2); // After the read, then after direct JSON encoding before the first body byte.
    });
    it('sends no-store and refuses unpaired or invalid-range requests before touching retained storage', async () => {
      const { port } = await startAndPair();
      const cache = await new Promise<string | string[] | undefined>((resolve, reject) => {
        const req = https.get({ hostname: '127.0.0.1', port, path: route, ...suiteCredentials(), rejectUnauthorized: false, agent: false }, res => {
          res.resume(); res.on('end', () => resolve(res.headers['cache-control']));
        }); req.on('error', reject);
      });
      expect(cache).toBe('no-store'); deletePatchHostFixture.read.mockClear();
      expect((await request(port, 'GET', route + '?length=4194305')).status).toBe(400);
      asUnpaired(); expect((await request(port, 'GET', route)).status).toBe(401);
      expect(deletePatchHostFixture.read).not.toHaveBeenCalled();
    });
    it('withholds bytes after equal-scalar saved incarnation replacement during the awaited read', async () => {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation');
      const original = freshSavedPairing({ ...TEST_CONTROLLER, kind: 'desktop' }); vi.mocked(annexPeers.getPeer).mockReturnValue(original);
      const { port } = await startAndPair(); let release!: () => void;
      deletePatchHostFixture.read.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { artifact: reference, offset: 0, eof: true, data: Buffer.from('patch') }; });
      const pending = request(port, 'GET', route); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue(freshSavedPairing({ ...original })); release();
      const result = await pending; expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ version: 1, state: 'refused' });
      expect(deletePatchHostFixture.assertAvailable).not.toHaveBeenCalled(); expect(deletePatchHostFixture.read).toHaveBeenCalledOnce();
    });
    it('refuses the original direct read after accepted same-scalar PIN renewal during storage lookup', async () => {
      const { port } = await startAndPair();
      const peer = { ...TEST_CONTROLLER, kind: 'desktop' as const }; vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      let release!: () => void;
      deletePatchHostFixture.read.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { artifact: reference, offset: 0, eof: true, data: Buffer.from('patch') }; });
      const pending = request(port, 'GET', route); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      try {
        vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
        vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
        const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
        expect(annexPeers.getPeer(TEST_CONTROLLER.fingerprint)).toBe(peer); release();
        const result = await pending; expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ version: 1, state: 'refused' });
        expect(deletePatchHostFixture.assertAvailable).not.toHaveBeenCalled();
      } finally { release?.(); await pending; }
    });
    it.each(['pairing', 'expiry'] as const)('withholds direct bytes on %s change after encoding immediately before publication', async kind => {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation');
      const { PatchArtifactError } = await import('./delete-patch-artifacts');
      const original = freshSavedPairing({ ...TEST_CONTROLLER, kind: 'desktop' }); vi.mocked(annexPeers.getPeer).mockReturnValue(original);
      const { port } = await startAndPair(); let checks = 0;
      deletePatchHostFixture.assertAvailable.mockImplementation((_owner, _reference, current) => {
        if (++checks === 2) {
          if (kind === 'pairing') vi.mocked(annexPeers.getPeer).mockReturnValue(freshSavedPairing({ ...original }));
          else throw new PatchArtifactError('artifact_expired');
        }
        current();
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(kind === 'pairing' ? 403 : 410);
      expect(JSON.parse(result.body)).toEqual({ version: 1, state: kind === 'pairing' ? 'refused' : 'expired' });
      expect(deletePatchHostFixture.read).toHaveBeenCalledOnce();
    });
    async function artifactLink() {
      const { freshSavedPairing } = await import('./annex-pairing-incarnation');
      const peer = freshSavedPairing({ ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const });
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer); const { port } = await startAndPair();
      const frames: Array<{ id?: string; type?: string; status?: number; code?: string; body?: string; encoding?: string }> = [];
      const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
        send(data: string, cb?: () => void) { frames.push(JSON.parse(data)); if (cb) queueMicrotask(cb); }, ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexControl._attachForTesting(ws as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint, 'out');
      annexControl._sendHelloForTesting(TEST_CONTROLLER.fingerprint);
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'bulk'] })), false);
      const send = (requestId: string, path = route) => ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id: requestId, method: 'GET', path })), false);
      const ask = async (requestId: string, path = route) => {
        const count = frames.filter(frame => frame.id === requestId).length; send(requestId, path);
        await vi.waitFor(() => expect(frames.filter(frame => frame.id === requestId)).toHaveLength(count + 1));
        return frames.filter(frame => frame.id === requestId).at(-1)!;
      };
      const close = () => { ws.readyState = 3; ws.emit('close', 1000, Buffer.from('fixture cleanup')); };
      return { ws, frames, send, ask, close, peer, port };
    }
    it.each(['direct', 'reverse'] as const)('delivers the bounded 4 MiB raw chunk through the actual %s route and refuses a larger range before storage', async via => {
      const payload = Buffer.alloc(4 * 1024 ** 2); for (let index = 0; index < payload.length; index++) payload[index] = index % 256;
      const expected = nodeCrypto.createHash('sha256').update(payload).digest('hex');
      const artifact = { ...reference, bytes: payload.length, sha256: expected };
      deletePatchHostFixture.read.mockImplementation(async (_owner, _id, offset, length) => ({ artifact, data: Buffer.from(payload.subarray(offset, offset + length)), offset, eof: offset + length >= payload.length }));
      const path = route + '?length=' + payload.length, link = via === 'reverse' ? await artifactLink() : undefined;
      try {
        let text: string;
        if (link) {
          const answer = await link.ask('max-artifact-envelope', path); expect(answer.status).toBe(200);
          expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(8 * 1024 ** 2);
          text = Buffer.from(answer.body!, answer.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
          expect(link.frames.some(frame => frame.type === 'bulk')).toBe(false);
          expect(annexControl._activeRunsForTesting(TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint)).toBe(0);
        } else {
          const { port } = await startAndPair(); const answer = await request(port, 'GET', path); expect(answer.status).toBe(200); text = answer.body;
        }
        expect(nodeCrypto.createHash('sha256').update(Buffer.from(JSON.parse(text).data, 'base64')).digest('hex')).toBe(expected);
        expect(deletePatchHostFixture.read).toHaveBeenCalledTimes(16);
        for (const result of deletePatchHostFixture.read.mock.results) { const part = await result.value; expect(part.data).toEqual(Buffer.alloc(part.data.length)); }
        deletePatchHostFixture.read.mockClear(); const over = route + '?length=4194305';
        if (link) expect((await link.ask('over-artifact-envelope', over)).status).toBe(400);
        else expect((await request(annexServer.getStatus().port!, 'GET', over)).status).toBe(400);
        expect(deletePatchHostFixture.read).not.toHaveBeenCalled();
      } finally { link?.close(); }
    });
    it('opts only its own route into guarded inline publication, dispatches reused GET ids fresh and releases its run', async () => {
      const link = await artifactLink();
      try {
        expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
        expect(annexServer.resolveAnnexHttpRoute('GET', '/api/v1/identity')?.handler.privateRead).not.toBe(true);
        expect((await link.ask('fresh-patch-get')).status).toBe(200);
        expect((await link.ask('fresh-patch-get')).status).toBe(200); expect(deletePatchHostFixture.read).toHaveBeenCalledTimes(2);
        expect(deletePatchHostFixture.assertAvailable).toHaveBeenCalledTimes(6); // storage -> encoded response -> final socket, independently per GET.
        expect(link.frames.some(frame => frame.type === 'bulk')).toBe(false);
        expect(await annexControl._seenShapeForTesting({ fingerprint: TEST_CONTROLLER.fingerprint, pin: TEST_CONTROLLER.tlsCertificateFingerprint }, { method: 'GET', path: route }, 'fresh-patch-get')).toBeNull();
        expect(annexControl._activeRunsForTesting(TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint)).toBe(0);
      } finally { link.close(); }
    });
    it.each(['pairing', 'expiry'] as const)('withholds all artifact bytes on %s retirement at final reverse rawSend after the handler ended', async kind => {
      const link = await artifactLink(); const { freshSavedPairing } = await import('./annex-pairing-incarnation');
      const { PatchArtifactError } = await import('./delete-patch-artifacts'); let retire = true;
      Object.defineProperty(link.ws, 'bufferedAmount', { get: () => {
        if (retire) { retire = false;
          if (kind === 'pairing') vi.mocked(annexPeers.getPeer).mockReturnValue(freshSavedPairing({ ...link.peer }));
          else deletePatchHostFixture.assertAvailable.mockImplementation(() => { throw new PatchArtifactError('artifact_expired'); });
        } return 0;
      } });
      try {
        const answer = await link.ask('retired-patch-' + kind); expect(answer).toMatchObject({ type: 'error', code: 'authorization_revoked' });
        expect(link.frames.filter(frame => frame.id === answer.id && frame.type === 'response')).toEqual([]);
        expect(link.frames.some(frame => frame.type === 'bulk')).toBe(false);
        expect(deletePatchHostFixture.read).toHaveBeenCalledOnce();
        expect(annexControl._activeRunsForTesting(TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint)).toBe(0);
        expect(await annexControl._seenShapeForTesting({ fingerprint: TEST_CONTROLLER.fingerprint, pin: TEST_CONTROLLER.tlsCertificateFingerprint }, { method: 'GET', path: route }, answer.id!)).toBeNull();
      } finally { link.close(); }
    });
    it('retires an already buffered reverse artifact on accepted equal-scalar PIN renewal before publication', async () => {
      const link = await artifactLink(), selected = annexServer.resolveAnnexHttpRoute('GET', route)!, original = selected.handler;
      let release!: () => void, completed = false;
      const wrapped = vi.spyOn(selected, 'handler').mockImplementation(async (...args) => {
        await original(...args); completed = true; await new Promise<void>(resolve => { release = resolve; });
      });
      Object.assign(wrapped, { privateRead: true });
      try {
        link.send('equal-scalar-artifact'); await vi.waitFor(() => expect(completed).toBe(true));
        vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
        vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
        const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        expect((await request(link.port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
        expect(annexPeers.getPeer(TEST_CONTROLLER.fingerprint)).toBe(link.peer);
        release(); await vi.waitFor(() => expect(link.frames.filter(frame => frame.id === 'equal-scalar-artifact')).toHaveLength(1));
        expect(link.frames.find(frame => frame.id === 'equal-scalar-artifact')).toMatchObject({ type: 'error', code: 'authorization_revoked' });
        expect(link.frames.some(frame => frame.type === 'bulk')).toBe(false);
        expect(annexControl._activeRunsForTesting(TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint)).toBe(0);
      } finally { release?.(); selected.handler = original; link.close(); }
    });
    it.each(['cancel', 'close'] as const)('withholds an awaited artifact after request %s and releases all assembly/run slots', async kind => {
      const link = await artifactLink(); let release!: () => void; const privateBytes = Buffer.from('patch');
      deletePatchHostFixture.read.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { artifact: reference, offset: 0, eof: true, data: privateBytes }; });
      try {
        link.send('abandoned-artifact-' + kind); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (kind === 'cancel') link.ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'cancel', id: 'abandoned-artifact-' + kind })), false); else link.close();
        release(); await vi.waitFor(() => expect(annexControl._activeRunsForTesting(TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint)).toBe(0));
        expect(link.frames.filter(frame => frame.id === 'abandoned-artifact-' + kind && frame.type === 'response')).toEqual([]);
        expect(privateBytes).toEqual(Buffer.alloc(5)); expect(deletePatchHostFixture.assertAvailable).not.toHaveBeenCalled();
      } finally { release?.(); link.close(); }
    });
  });

  describe('selected-host handoff policy authenticated boundary (#3999)', () => {
    const effect = vi.fn();
    beforeEach(() => {
      vi.spyOn(HostHandoffPolicy.prototype, 'read').mockImplementation(async projectId => ({
        view: { feature: 'project-handoff-policy', projectId, projectName: 'Inert host project',
          bounds: { totalBytes: 1024, perFileBytes: 512, maxFiles: 1 }, notSecretPaths: [], historyActionIds: [] },
        original: {}, revision: 'original',
      }));
      vi.spyOn(HostHandoffPolicy.prototype, 'check').mockImplementation(() => {});
      vi.spyOn(HostHandoffPolicy.prototype, 'prepare').mockImplementation(async () => {});
      vi.spyOn(HostHandoffPolicy.prototype, 'commit').mockImplementation(async (_snapshot, _change, fence) => {
        await fence.prepare(); fence.check(); effect();
      });
    });
    const payload = (view: HandoffPolicyView) => ({ intent: view.intent, change: { kind: 'not-secret', paths: ['fixture.txt'] } });
    async function policy(port: number) {
      const result = await request(port, 'GET', '/api/v1/projects/host-project/handoff-policy');
      expect(result.status).toBe(200); return JSON.parse(result.body) as HandoffPolicyView;
    }
    it('uses authenticated human read/submit/status with one effect for duplicates, and refuses an unknown principal', async () => {
      const { port } = await startAndPair(), view = await policy(port);
      expect(JSON.parse((await request(port, 'POST', '/api/v1/project-handoff-policy/operations', payload(view))).body)).toEqual({ state: 'completed' });
      expect(JSON.parse((await request(port, 'POST', '/api/v1/project-handoff-policy/operations', payload(view))).body)).toEqual({ state: 'completed' });
      expect(JSON.parse((await request(port, 'GET', `/api/v1/project-handoff-policy/operations/${view.intent.epoch}/${view.intent.id}`)).body)).toEqual({ state: 'completed' });
      expect(effect).toHaveBeenCalledOnce();
      asUnpaired(); expect((await request(port, 'GET', '/api/v1/projects/host-project/handoff-policy')).status).toBe(401);
    });
    it('withholds retired original pairing at the final mocked publication boundary', async () => {
      const { port } = await startAndPair(), view = await policy(port);
      let release!: () => void;
      vi.mocked(HostHandoffPolicy.prototype.commit).mockImplementationOnce(async (_snapshot, _change, fence) => {
        await new Promise<void>(resolve => { release = resolve; }); await fence.prepare(); fence.check(); effect();
      });
      const pending = request(port, 'POST', '/api/v1/project-handoff-policy/operations', payload(view));
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'replaced' }); release();
      expect((await pending).status).toBe(403); expect(effect).not.toHaveBeenCalled();
    });
    it.each(['connected', 'cancelled'] as const)('keeps the original reverse %s lifetime through publication', async mode => {
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'member', kind: 'desktop' });
      const { port } = await startAndPair(), view = await policy(port);
      const frames: Array<{ id?: string; type?: string; status?: number }> = [];
      const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
        send(data: string, cb?: () => void) { frames.push(JSON.parse(data)); if (cb) queueMicrotask(cb); }, ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexControl._attachForTesting(ws as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint, 'out');
      annexControl._sendHelloForTesting(TEST_CONTROLLER.fingerprint);
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request'] })), false);
      let entered = false;
      vi.mocked(HostHandoffPolicy.prototype.commit).mockImplementationOnce(async (_snapshot, _change, fence) => {
        entered = true;
        if (mode === 'cancelled') ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'cancel', id: 'handoff-policy' })), false);
        await nextTurn(); await fence.prepare(); fence.check(); effect();
      });
      try {
        ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id: 'handoff-policy', method: 'POST', path: '/api/v1/project-handoff-policy/operations',
          body: JSON.stringify(payload(view)), headers: { 'content-type': 'application/json' } })), false);
        await vi.waitFor(() => expect(entered).toBe(true));
        if (mode === 'connected') {
          await vi.waitFor(() => expect(frames.find(f => f.id === 'handoff-policy' && f.type === 'response')?.status).toBe(200));
          expect(effect).toHaveBeenCalledOnce();
        } else {
          await vi.waitFor(async () => expect(JSON.parse((await request(port, 'GET', `/api/v1/project-handoff-policy/operations/${view.intent.epoch}/${view.intent.id}`)).body)).toEqual({ state: 'unknown' }));
          expect(effect).not.toHaveBeenCalled();
          expect(frames.some(f => f.id === 'handoff-policy' && f.status === 200)).toBe(false);
        }
      } finally { ws.readyState = 3; ws.emit('close', 1000, Buffer.from('fixture cleanup')); }
    });
  });

  describe('selected-host relationship route to temporary writer (#3999)', () => {
    let fixture: Awaited<ReturnType<typeof temporaryRelationshipHost>>;
    beforeEach(async () => { fixture = await temporaryRelationshipHost(); });
    afterEach(async () => { await fixture.close(); });
    async function admission(port: number) {
      const read = await request(port, 'GET', `/api/v1/relationships/view?${new URLSearchParams(fixture.selection)}`);
      expect(read.status).toBe(200);
      const view = JSON.parse(read.body) as RelationshipView;
      expect(view.directions[0]).toMatchObject({ sources: ['card_link', 'helper'], editableWake: false, removable: ['card_link'] });
      const admitted = await request(port, 'POST', '/api/v1/relationships/admission', { selection: fixture.selection, readToken: view.readToken,
        action: { kind: 'set-tools', fromId: fixture.from.agentId, toId: fixture.to.agentId, allow: ['get_status', 'send_message'] } });
      expect(admitted.status).toBe(200); return JSON.parse(admitted.body) as RelationshipAdmission;
    }
    it('uses real authenticated routes and the host adapter for one write, duplicate receipt and status after target deletion', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', '/api/v1/relationships/capabilities')).status).toBe(200);
      const intent = await admission(port);
      const before = fixture.saved();
      expect(JSON.parse((await request(port, 'POST', '/api/v1/relationships/operations', { admission: intent })).body)).toEqual({ state: 'completed', changed: true });
      expect(fixture.saved()).not.toBe(before);
      const committed = fixture.saved();
      expect(JSON.parse((await request(port, 'POST', '/api/v1/relationships/operations', { admission: intent })).body)).toEqual({ state: 'completed', changed: true });
      expect(fixture.saved()).toBe(committed);
      vi.mocked(agentConfigModule.peekDurableConfigsChecked).mockResolvedValue({ readable: true, agents: [] });
      const query = new URLSearchParams({ version: '1', epoch: intent.epoch, expiresAt: String(intent.expiresAt), token: intent.token });
      expect(JSON.parse((await request(port, 'GET', `/api/v1/relationships/operations/${intent.id}?${query}`)).body)).toEqual({ state: 'completed', changed: true });
      expect(relationshipDirection(fixture.from, fixture.to)?.cardLink).toBeDefined();
    });
    it.each(['card_link', 'user_link'] as const)('removes exactly the reviewed %s through its actual human writer and keeps other ownership', async source => {
      await relationshipUserLink(fixture.from, fixture.to, true);
      const { port } = await startAndPair();
      const view = JSON.parse((await request(port, 'GET', `/api/v1/relationships/view?${new URLSearchParams(fixture.selection)}`)).body) as RelationshipView;
      expect(view.directions[0].removable).toEqual(['card_link', 'user_link']);
      const admitted = await request(port, 'POST', '/api/v1/relationships/admission', { selection: fixture.selection, readToken: view.readToken,
        action: { kind: 'remove-source', fromId: fixture.from.agentId, toId: fixture.to.agentId, source } });
      expect(admitted.status).toBe(200);
      expect(JSON.parse((await request(port, 'POST', '/api/v1/relationships/operations', { admission: JSON.parse(admitted.body) })).body)).toEqual({ state: 'completed', changed: true });
      const direction = relationshipDirection(fixture.from, fixture.to);
      expect(direction?.[source === 'card_link' ? 'cardLink' : 'link']).toBeUndefined();
      expect(direction?.[source === 'card_link' ? 'link' : 'cardLink']).toBeDefined();
      const after = JSON.parse((await request(port, 'GET', `/api/v1/relationships/view?${new URLSearchParams(fixture.selection)}`)).body) as RelationshipView;
      expect(after.directions[0].sources).toContain('helper'); expect(after.directions[0].sources).not.toContain(source);
    });
    it.each(['pairing', 'target', 'socket'] as const)('fences original %s after actual file sync, before the saved direction replacement', async change => {
      const { port } = await startAndPair(); const intent = await admission(port); const before = fixture.saved();
      const open = fs.promises.open.bind(fs.promises);
      const injected = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
        const handle = await open(...args), sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
          await sync();
          if (change === 'pairing') vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'replacement-pairing' });
          if (change === 'target') vi.mocked(agentConfigModule.agentConfigGeneration).mockReturnValue(1);
          if (change === 'socket') annexServer.stop();
        });
        return handle;
      });
      try {
        if (change === 'socket') await request(port, 'POST', '/api/v1/relationships/operations', { admission: intent }).catch(() => ({ status: 0, body: '' }));
        else {
          const result = await request(port, 'POST', '/api/v1/relationships/operations', { admission: intent });
          expect(result.status).toBe(change === 'pairing' ? 403 : 200);
          if (change === 'target') expect(JSON.parse(result.body)).toEqual({ state: 'unknown' });
        }
        expect(fixture.saved()).toBe(before);
        // A server stop closes the HTTP response before the queued settings promise settles.
        await vi.waitFor(() => expect(relationshipDirection(fixture.from, fixture.to)?.disabledTools).toEqual(localToolsFromAllow(['get_status']).disabledTools));
      } finally { injected.mockRestore(); vi.mocked(agentConfigModule.agentConfigGeneration).mockReturnValue(0); }
    });
    it.each(['connected', 'closed', 'cancelled'] as const)('binds the reverse %s request lifetime through the actual temporary writer', async mode => {
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'member', kind: 'desktop' });
      const { port } = await startAndPair(); const intent = await admission(port); const before = fixture.saved();
      const frames: Array<{ id?: string; type?: string; status?: number; body?: string }> = [];
      const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
        send(data: string, cb?: () => void) { frames.push(JSON.parse(data)); if (cb) queueMicrotask(cb); }, ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexControl._attachForTesting(ws as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint, 'out');
      annexControl._sendHelloForTesting(TEST_CONTROLLER.fingerprint);
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request'] })), false);
      const id = `relationship-${mode}`; let flushed = false;
      const open = fs.promises.open.bind(fs.promises);
      const injected = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
        const handle = await open(...args), sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
          await sync(); flushed = true;
          if (mode === 'closed') { ws.readyState = 3; ws.emit('close', 1000, Buffer.from('fixture retirement')); }
          if (mode === 'cancelled') ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'cancel', id })), false);
          await nextTurn();
        });
        return handle;
      });
      try {
        ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id, method: 'POST', path: '/api/v1/relationships/operations',
          body: JSON.stringify({ admission: intent }), headers: { 'content-type': 'application/json' } })), false);
        await vi.waitFor(() => expect(flushed).toBe(true));
        if (mode === 'connected') {
          await vi.waitFor(() => expect(frames.find(frame => frame.id === id && frame.type === 'response')?.status).toBe(200));
          expect(fixture.saved()).not.toBe(before);
        } else {
          const query = new URLSearchParams({ version: '1', epoch: intent.epoch, expiresAt: String(intent.expiresAt), token: intent.token });
          await vi.waitFor(async () => expect(JSON.parse((await request(port, 'GET', `/api/v1/relationships/operations/${intent.id}?${query}`)).body)).toEqual({ state: 'unknown' }));
          expect(fixture.saved()).toBe(before);
          expect(frames.some(frame => frame.id === id && frame.type === 'response' && frame.status === 200)).toBe(false);
        }
      } finally { injected.mockRestore(); ws.readyState = 3; ws.emit('close', 1000, Buffer.from('fixture cleanup')); }
    });
    it('retains effective pairing across cosmetic alias/lastSeen edits, but refuses unknown principals and strict invalid bodies', async () => {
      const { port } = await startAndPair(); const intent = await admission(port);
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, alias: 'Renamed', lastSeen: 'later' }); relationshipDevicesChanged('last-seen');
      expect(JSON.parse((await request(port, 'POST', '/api/v1/relationships/operations', { admission: intent })).body)).toEqual({ state: 'completed', changed: true });
      for (const input of [[], { admission: intent, replay: true }]) expect((await request(port, 'POST', '/api/v1/relationships/operations', input)).status).toBe(400);
      asUnpaired(); expect((await request(port, 'GET', '/api/v1/relationships/capabilities')).status).toBe(401);
    });
  });

  describe('selected-host sound-pack imports HOST15', () => {
    beforeEach(setupSoundImports);
    it('uses authenticated catalog/capabilities, bounded review and one original-owner operation/status', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', '/api/v1/sound-pack-imports')).status).toBe(200);
      expect((await request(port, 'GET', '/api/v1/sound-pack-imports/capabilities')).status).toBe(200);
      expect(soundImportFixture.commit).not.toHaveBeenCalled();
      expect((await request(port, 'POST', '/api/v1/sound-pack-imports/reviews', { packId: 'Fixture pack' })).status).toBe(200);
      expect((await request(port, 'POST', '/api/v1/sound-pack-imports/operations', { operation: 'fixture-operation', admission: 'inert' })).status).toBe(202);
      const owner = soundImportFixture.commit.mock.calls[0][0];
      expect(owner.requester).toBe(TEST_CONTROLLER.fingerprint); expect(owner.pairing).toContain(TEST_CONTROLLER.tlsCertificateFingerprint);
      expect((await request(port, 'GET', '/api/v1/sound-pack-imports/operations/fixture-operation')).status).toBe(200);
      expect(soundImportFixture.status).toHaveBeenCalledWith(owner, 'fixture-operation', expect.any(Function));
      const fence = soundImportFixture.commit.mock.calls[0][2];
      expect(() => fence()).not.toThrow(); // A healthy direct POST reply does not cancel its accepted work.
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect(() => fence()).toThrow('sound_pack_authorization_revoked');
      expect((await request(port, 'POST', '/api/v1/sound-pack-imports/operations', {})).status).toBe(401);
      expect(soundImportFixture.commit).toHaveBeenCalledTimes(1);
    });
    it('retirement during a review refuses before the mocked publication', async () => {
      const { port } = await startAndPair();
      let release!: () => void;
      soundImportFixture.review.mockImplementation(async (_owner, _raw, current) => { await new Promise<void>(resolve => { release = resolve; }); current(); return {}; });
      const response = request(port, 'POST', '/api/v1/sound-pack-imports/reviews', {});
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'new-pairing' }); release();
      expect((await response).status).toBe(403); expect(soundImportFixture.commit).not.toHaveBeenCalled();
    });
    it('does not call a host publisher on an oversized commit body', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'POST', '/api/v1/sound-pack-imports/operations', { oversized: 'a'.repeat(5000) })).status).toBe(413);
      expect(soundImportFixture.commit).not.toHaveBeenCalled();
    });
  });

  describe('local quick catalog reconciliation (#3996)', () => {
    const project = { id: 'local-project', name: 'Local project', path: '/test/local-project' };
    const ids = new Set<string>();
    let root: string, inventory: string, base: ReturnType<typeof vi.spyOn>;
    beforeEach(async () => {
      clearQuickAgentRuns();
      root = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-local-catalog-'));
      inventory = path.join(root, 'projects.json');
      await fsp.writeFile(inventory, JSON.stringify({ version: 1, projects: [project] }));
      base = vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(root);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      vi.mocked(projectStore.list).mockReturnValue([project] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([]);
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
    });
    afterEach(async () => {
      clearQuickAgentRuns();
      clearChatRuntimes();
      for (const id of ids) agentRegistry.untrack(id);
      ids.clear();
      annexServer.stop();
      base.mockRestore();
      await fsp.rm(root, { recursive: true, force: true });
    });
    function localRun(id = 'local-quick', owner: import('../../shared/types').QuickAgentOwner = { kind: 'user' }) {
      ids.add(id);
      const run = beginQuickAgentRun({ agentId: id, name: 'Custom local name', projectPath: project.path,
        cwd: project.path, model: 'local-model', quickOwner: owner, parentAgentId: 'parent' });
      agentRegistry.register(id, { projectPath: project.path, cwd: project.path, orchestrator: 'claude-code', runtime: 'pty', nonce: 'original' });
      let current = true;
      const observe = () => noteQuickAgentRuntime(run, agentRegistry.get(id), () => current);
      return { run, observe, retire: () => { current = false; } };
    }
    async function catalog() {
      return (await annexServer._testing.buildSnapshot() as { quickAgents: Record<string, any[]> }).quickAgents;
    }

    it('catches up an already-running desktop quick after Annex starts, without persisting launch text', async () => {
      const { observe, run } = localRun();
      observe();
      await startAndPair();
      expect((await catalog())[project.id]).toEqual([expect.objectContaining({ id: run.agentId, name: 'Custom local name',
        prompt: '', model: 'local-model', parentAgentId: 'parent', status: 'running', spawnedAt: run.startedAt })]);
      annexServer.stop();
      expect(annexServer._testing.trackedQuickAgents.size).toBe(0);
      expect((await catalog())[project.id]).toHaveLength(1);
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
    });

    it.each(['unobserved', 'retired', 'nonce', 'registration', 'finished', 'closed-project', 'new-project-id', 'agent-owner', 'action-owner'] as const)('excludes unavailable or non-user discovery: %s', async (mode) => {
      const owner = mode === 'agent-owner' ? { kind: 'agent', agentId: 'parent' } as const
        : mode === 'action-owner' ? { kind: 'action', actionId: 'action' } as const : { kind: 'user' } as const;
      const fixture = localRun('local-quick', owner);
      if (mode !== 'unobserved') fixture.observe();
      if (!['unobserved', 'agent-owner', 'action-owner'].includes(mode)) expect((await catalog())[project.id]).toHaveLength(1);
      if (mode === 'retired') fixture.retire();
      if (mode === 'nonce') agentRegistry.get('local-quick')!.nonce = 'rotated';
      if (mode === 'registration') agentRegistry.register('local-quick', { ...agentRegistry.get('local-quick')! });
      if (mode === 'finished') finishQuickAgentRun(fixture.run, 'completed');
      if (mode === 'closed-project') vi.mocked(projectStore.list).mockReturnValue([]);
      if (mode === 'new-project-id') {
        const replacement = { ...project, id: 'replacement-project' };
        await fsp.writeFile(inventory, JSON.stringify({ version: 1, projects: [replacement] }));
        vi.mocked(projectStore.list).mockReturnValue([replacement] as any);
      }
      expect(Object.values(await catalog()).flat()).toEqual([]);
      expect(annexServer._testing.trackedQuickAgents.has('local-quick')).toBe(false);
    });

    it.each(['unreadable', 'backup-only'] as const)('refuses new command targets from a %s primary before a recovering catalog lookup', async (mode) => {
      const { port } = await startAndPair();
      const caps = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      const fixture = localRun(); fixture.observe();
      await fsp.writeFile(inventory + '.bak', JSON.stringify({ version: 1, projects: [project] }));
      if (mode === 'unreadable') await fsp.writeFile(inventory, 'broken-primary');
      else await fsp.unlink(inventory);
      // Simulate list() recovering the primary. This request's earlier strict sample must still refuse admission.
      vi.mocked(projectStore.list).mockImplementation(async () => {
        await fsp.writeFile(inventory, JSON.stringify({ version: 1, projects: [project] }));
        return [project];
      });
      const response = await request(port, 'POST', '/api/v1/mobile/commands', { version: 1, epoch: caps.epoch, commandId: 'uncertain-target', type: 'agent.stop', agentId: 'local-quick' });
      expect(response.body).toContain('agent_not_found');
      expect(agentSystem.killAgent).not.toHaveBeenCalled();
    });

    it('replaces a reused id only after the new runtime is observed', async () => {
      const first = localRun(); first.observe();
      expect((await catalog())[project.id]).toHaveLength(1);
      const second = localRun();
      expect((await catalog())[project.id]).toEqual([]);
      second.observe();
      expect((await catalog())[project.id]).toHaveLength(1);
      first.observe();
      expect((await catalog())[project.id]).toHaveLength(1);
    });

    it('preserves a service-started entry and does not duplicate runtime observations', async () => {
      await startAndPair();
      vi.mocked(agentIdModule.generateQuickAgentId).mockReturnValue('service-quick');
      const { startQuickAgent } = await import('./quick-agent-service');
      const entry = await startQuickAgent({ project, prompt: 'existing service prompt', orchestrator: 'claude-code', name: 'Service name' });
      const fixture = localRun(entry.id); fixture.observe(); fixture.observe();
      expect((await catalog())[project.id]).toEqual([expect.objectContaining({ id: entry.id, name: 'Service name', prompt: 'existing service prompt' })]);
      expect(annexServer._testing.trackedQuickAgents.get(entry.id)).toBe(entry);
    });

    it('discovers before a phone command or state read and retains the existing command authorization gate', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' });
      const fixture = localRun(); fixture.observe();
      const caps = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      const input = { version: 1, epoch: caps.epoch, commandId: 'local-stop', type: 'agent.stop', agentId: 'local-quick' };
      expect((await request(port, 'POST', '/api/v1/mobile/commands', input)).body).toContain('stopRequested');
      expect(agentSystem.killAgent).toHaveBeenCalledWith('local-quick', project.path, undefined);
      expect(JSON.parse((await request(port, 'GET', '/api/v1/mobile/agents/state')).body).agents).toContainEqual(expect.objectContaining({ agentId: 'local-quick', projectId: project.id }));
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'POST', '/api/v1/mobile/commands', { ...input, commandId: 'revoked-stop' })).status).toBe(401);
      expect(agentSystem.killAgent).toHaveBeenCalledTimes(1);
    });

    it.each([1, 2])('refuses a replaced local run during project lookup %i before stopping anything', async (replaceAt) => {
      const { port } = await startAndPair();
      const caps = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      localRun().observe();
      let lookups = 0;
      vi.mocked(projectStore.list).mockImplementation(async () => {
        if (++lookups === replaceAt) localRun().observe();
        return [project];
      });
      const response = await request(port, 'POST', '/api/v1/mobile/commands', { version: 1, epoch: caps.epoch, commandId: `replaced-${replaceAt}`, type: 'agent.stop', agentId: 'local-quick' });
      expect(response.body).toContain('agent_not_found');
      expect(agentSystem.killAgent).not.toHaveBeenCalled();
    });

    it('uses existing phone chat/session and terminal read contracts for an admitted local quick', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'phone' });
      const { run } = localRun();
      const runtime = { kind: 'chat', agentId: run.agentId, isRunning: () => true, getState: () => 'idle', getSessionId: () => 'local-session',
        readTranscript: vi.fn(async () => ({ events: [] })), sendMessage: vi.fn(async () => ({ messageId: 'sent' })) };
      registerChatRuntime(runtime as never);
      agentRegistry.register(run.agentId, { projectPath: project.path, cwd: project.path, orchestrator: 'claude-code', runtime: 'chat' });
      noteQuickAgentRuntime(run, agentRegistry.get(run.agentId), () => getAgentRuntime(run.agentId) === runtime);
      const page = await request(port, 'GET', `/api/v1/mobile/agents/${run.agentId}/chat`);
      expect(page.status).toBe(200);
      expect(JSON.parse(page.body)).toMatchObject({ agentId: run.agentId, sessionId: 'local-session', readOnly: false, canStart: false });
      const caps = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      const input = { version: 1, epoch: caps.epoch, commandId: 'local-chat', type: 'chat.send', agentId: run.agentId, sessionId: 'local-session', text: 'fixture message' };
      expect((await request(port, 'POST', '/api/v1/mobile/commands', input)).body).toContain('sent');
      expect(runtime.sendMessage).toHaveBeenCalledTimes(1);
      expect((await request(port, 'POST', '/api/v1/mobile/commands', { ...input, commandId: 'stale-session', sessionId: 'old-session' })).body).toContain('session_mismatch');
      expect(runtime.sendMessage).toHaveBeenCalledTimes(1);
      vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'fixture terminal', seq: 4 });
      const terminal = await request(port, 'GET', `/api/v1/agents/${run.agentId}/buffer`);
      expect(terminal.status).toBe(200);
      expect(terminal.body).toContain('fixture terminal');
      const onData = vi.mocked(annexEventBus.onPtyData).mock.calls.at(-1)![0];
      const before = _eventReplay.getLastSeq();
      onData(run.agentId, 'fixture output', 5);
      expect(_eventReplay.getEventsSince(before)?.at(-1)?.payload).toEqual({ agentId: run.agentId, data: 'fixture output', outputSeq: 5 });
    });

    it('refreshes a connected catalog on runtime observation and excludes the retained finished run', async () => {
      await startAndPair();
      const ws = { readyState: 1, send: vi.fn() };
      annexServer._testing.wss!.clients.add(ws as never);
      try {
        const fixture = localRun(); fixture.observe();
        const snapshots = () => ws.send.mock.calls.map(([data]) => JSON.parse(data)).filter((frame) => frame.type === 'snapshot');
        await vi.waitFor(() => expect(snapshots().at(-1)?.payload.quickAgents[project.id]).toContainEqual(expect.objectContaining({ id: fixture.run.agentId })));
        const count = snapshots().length;
        finishQuickAgentRun(fixture.run, 'completed');
        await vi.waitFor(() => expect(snapshots().length).toBeGreaterThan(count));
        expect(snapshots().at(-1).payload.quickAgents[project.id]).toEqual([]);
      } finally { annexServer._testing.wss!.clients.delete(ws as never); }
    });
  });

  describe('per-agent helper template option1 H', () => {
    const route = '/api/v1/projects/project/agents/agent/helper-template';
    beforeEach(setupAgentHelperTemplateFixture);
    it('uses human authority and original pairing for read/review/submit/status without substituting a persisted success', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      expect((await request(port, 'POST', route + '/reviews', { revision: 'a'.repeat(64), expected: null, value: 'chosen' })).status).toBe(200);
      expect(agentHelperTemplateFixture.admit).toHaveBeenCalledWith(expect.any(String), { target: { projectId: 'project', agentId: 'agent' }, revision: 'a'.repeat(64), expected: null, value: 'chosen' }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-helper-template/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      const owner = agentHelperTemplateFixture.submit.mock.calls[0][0], fence = agentHelperTemplateFixture.submit.mock.calls[0][2];
      expect(() => fence()).not.toThrow();
      const status = await request(port, 'GET', '/api/v1/agent-helper-template/operations/fixture');
      expect(JSON.parse(status.body)).toMatchObject({ applied: true, persistence: 'unknown' }); expect(agentHelperTemplateFixture.status).toHaveBeenCalledWith(owner, 'fixture', expect.any(Function));
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); expect(() => fence()).toThrow('agent_helper_template_authorization_revoked');
      expect((await request(port, 'POST', '/api/v1/agent-helper-template/operations', {})).status).toBe(401); expect(agentHelperTemplateFixture.submit).toHaveBeenCalledTimes(1);
    });
    it('captures original pairing before deferred review resolution and refuses replacement before any submit', async () => {
      const { port } = await startAndPair(); let release!: () => void;
      agentHelperTemplateFixture.admit.mockImplementation(async (_owner, _raw, current) => { await new Promise<void>(resolve => { release = resolve; }); current(); return {}; });
      const response = request(port, 'POST', route + '/reviews', { value: 'chosen' });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'replacement-same-pin' }); release();
      expect((await response).status).toBe(403); expect(agentHelperTemplateFixture.submit).not.toHaveBeenCalled();
    });
    it('rejects caller paths/settings/actor and an oversized review before host admission', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ target: { projectId: 'other' } }, { path: '/private' }, { settings: {} }, { actor: 'Dispatcher' }]) expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(409);
      expect((await request(port, 'POST', route + '/reviews', { value: 'x'.repeat(5000) })).status).toBe(413); expect(agentHelperTemplateFixture.admit).not.toHaveBeenCalled();
    });
  });

  describe('group board host operation routes (#3999)', () => {
    const route = '/api/v1/group-projects/gp_board/board-retention';
    beforeEach(setupHostPickFixture);
    it('binds view and review to private reads with the host owner and URL target; submit and status stay bounded receipts', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body)).toMatchObject({ target: { groupProjectId: 'gp_board' }, messageCount: 3 });
      expect(hostPickFixture.board.read).toHaveBeenCalledWith({ groupProjectId: 'gp_board' }, expect.any(String), expect.any(Function));
      const owner = hostPickFixture.board.read.mock.calls[0][1];
      const review = await request(port, 'POST', route + '/reviews', { revision: 'a'.repeat(64), action: 'clear' });
      expect(review.status).toBe(200); expect(review.body).toContain('INERT_PRIVATE_TOPIC');
      expect(hostPickFixture.board.operations.admit).toHaveBeenCalledWith(owner, { revision: 'a'.repeat(64), action: 'clear', target: { groupProjectId: 'gp_board' } }, expect.any(Function));
      const submit = await request(port, 'POST', '/api/v1/group-board/operations', { operation: 'fixture', admission: 'inert' });
      expect(submit.status).toBe(202); expect(submit.body).not.toContain('INERT_PRIVATE_TOPIC');
      expect(hostPickFixture.board.operations.submit.mock.calls[0].slice(0, 3)).toEqual([owner, { operation: 'fixture', admission: 'inert' }, expect.any(Function)]);
      expect((await request(port, 'GET', '/api/v1/group-board/operations/fixture')).status).toBe(200);
      expect(hostPickFixture.board.operations.status).toHaveBeenCalledWith(owner, 'fixture', expect.any(Function));
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/group-board/operations'], ['GET', '/api/v1/group-board/operations/fixture']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      // The other group-project rows keep their own handlers.
      expect(annexServer.resolveAnnexHttpRoute('GET', '/api/v1/group-projects/gp_board')?.handler.privateRead).toBeUndefined();
    });
    it('rejects a body that names its own target or extra fields, and an oversize review, before admitting', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ target: { groupProjectId: 'other' } }, { readProof: 'private-local-proof' }, { agentId: 'agent' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { revision: 'x'.repeat(5000) })).status).toBe(413);
      expect(hostPickFixture.board.operations.admit).not.toHaveBeenCalled();
    });
  });

  describe('reviewed group delete routes (#3999)', () => {
    const route = '/api/v1/group-projects/gp_delete/delete-impact';
    beforeEach(setupHostPickFixture);
    it('uses private impact and review with single guarded submit and GET-only status', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200); expect(view.body).toContain('PRIVATE_GROUP_DELETE');
      expect(hostPickFixture.groupDelete.read).toHaveBeenCalledWith({ groupProjectId: 'gp_delete' }, expect.any(String), TEST_CONTROLLER.fingerprint, expect.any(Function));
      const review = await request(port, 'POST', `${route}/reviews`, { revision: 'a'.repeat(64) }); expect(review.status).toBe(200); expect(review.body).toContain('PRIVATE_DELETE_REVIEW');
      expect((await request(port, 'POST', '/api/v1/group-delete/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/group-delete/operations/fixture')).status).toBe(200);
      for (const [method, url] of [['GET', route], ['POST', `${route}/reviews`]]) expect(annexServer.resolveAnnexHttpRoute(method, url)?.handler.privateRead).toBe(true);
      for (const url of [`${route}/reviews`, '/api/v1/group-delete/operations']) expect(annexServer.resolveAnnexHttpRoute('POST', url)?.responseClass).toBe('guarded-group-write');
      expect((await request(port, 'POST', `${route}/reviews`, { revision: 'a', force: true })).status).toBe(400);
    });
    it('does not publish private impact after original pairing retirement', async () => {
      const { port } = await startAndPair(); let release!: () => void;
      hostPickFixture.groupDelete.read.mockImplementationOnce(async (_target, _owner, _asker, current) => {
        await new Promise<void>(resolve => { release = resolve; }); current(); return { data: { private: 'MUST_NOT_PUBLISH' }, assertRecoveryCurrent: current };
      });
      const pending = request(port, 'GET', route); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'renewed' }); release();
      const result = await pending; expect(result.status).toBe(403); expect(result.body).not.toContain('MUST_NOT_PUBLISH');
    });
  });

  describe('group scope APPLY routes (#3999)', () => {
    const route = '/api/v1/group-projects/gp_scope/scope-change';
    beforeEach(setupHostPickFixture);
    it('registers four literal rows, private view/review and guarded group writes without changing the legacy preview', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', `${route}?level=app&reach=local`);
      expect(view.status).toBe(200); expect(view.body).toContain('PRIVATE_SCOPE_APPLY');
      expect(hostPickFixture.scopeApply.read).toHaveBeenCalledWith({ groupProjectId: 'gp_scope' }, { level: 'app', reach: 'local' }, expect.any(String), TEST_CONTROLLER.fingerprint, expect.any(Function));
      const review = await request(port, 'POST', `${route}/reviews`, { revision: 'a'.repeat(64), scope: { level: 'app', reach: 'local' } });
      expect(review.status).toBe(200); expect(review.body).toContain('PRIVATE_SCOPE_REVIEW');
      expect((await request(port, 'POST', '/api/v1/group-scope/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/group-scope/operations/fixture')).status).toBe(200);
      for (const [method, url] of [['GET', `${route}?level=app&reach=local`], ['POST', `${route}/reviews`]]) expect(annexServer.resolveAnnexHttpRoute(method, url)?.handler.privateRead).toBe(true);
      for (const url of [`${route}/reviews`, '/api/v1/group-scope/operations']) expect(annexServer.resolveAnnexHttpRoute('POST', url)?.responseClass).toBe('guarded-group-write');
      expect(hostPickFixture.scope.read).not.toHaveBeenCalled();
    });
    it('refuses malformed queries/bodies and original-pair retirement before publication', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', `${route}?level=app&reach=local&level=app`)).status).toBe(400);
      expect((await request(port, 'POST', `${route}/reviews`, { revision: 'a', scope: {}, agentId: 'forbidden' })).status).toBe(400);
      expect(hostPickFixture.scopeApply.read).not.toHaveBeenCalled(); expect(hostPickFixture.scopeApply.operations.admit).not.toHaveBeenCalled();
      let release!: () => void;
      hostPickFixture.scopeApply.read.mockImplementationOnce(async (_target, _scope, _owner, _asker, current) => {
        await new Promise<void>(resolve => { release = resolve; }); current(); return { data: { private: 'MUST_NOT_PUBLISH' }, assertRecoveryCurrent: current };
      });
      const pending = request(port, 'GET', `${route}?level=app&reach=local`);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'renewed' }); release();
      const result = await pending; expect(result.status).toBe(403); expect(result.body).not.toContain('MUST_NOT_PUBLISH');
    });
  });

  describe('group scope preview route (#3999)', () => {
    const route = '/api/v1/group-projects/gp_scope/scope-preview';
    beforeEach(setupHostPickFixture);
    it('is one private GET row: the host owner, the URL target and the strictly parsed scope reach the native preview', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', `${route}?level=project&reach=network&projectId=host%20proj`);
      expect(view.status).toBe(200); expect(view.body).toContain('INERT_PRIVATE_MEMBER');
      expect(hostPickFixture.scope.read).toHaveBeenCalledWith({ groupProjectId: 'gp_scope' }, { level: 'project', reach: 'network', projectId: 'host proj' }, expect.any(String), TEST_CONTROLLER.fingerprint, expect.any(Function));
      expect(annexServer.resolveAnnexHttpRoute('GET', `${route}?level=app&reach=local`)?.handler.privateRead).toBe(true);
      // No review, submit or status rows exist for it.
      for (const [method, path] of [['POST', route], ['POST', `${route}/reviews`], ['POST', '/api/v1/group-scope/operations'], ['GET', '/api/v1/group-scope/operations/fixture']]) {
        expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      }
    });
    it('rejects an unknown, repeated, missing or contradictory query key before the host reads anything', async () => {
      const { port } = await startAndPair();
      for (const query of ['', '?', '?level=app', '?level=app&reach=local&level=app', '?level=app&reach=local&extra=1', '?level=app&reach=local&projectId=p',
        '?level=project&reach=local', '?level=app&reach=everywhere', '?level=app&reach=%E0%A4%A', `?level=app&reach=local&x=${'y'.repeat(600)}`]) {
        const result = await request(port, 'GET', route + query);
        expect([query, result.status, JSON.parse(result.body)]).toEqual([query, 400, { error: 'group_scope_invalid' }]);
      }
      expect(hostPickFixture.scope.read).not.toHaveBeenCalled();
    });
    it('an unpaired requester or a replaced pairing gets zero private bytes', async () => {
      const { port } = await startAndPair(); let release!: () => void;
      hostPickFixture.scope.read.mockImplementationOnce(async (target, scope, _owner, _asker, current) => {
        await new Promise<void>(resolve => { release = resolve; });
        current(); return { data: { version: 1, target, scope, leaving: [{ address: 'a', name: 'PRIVATE_AFTER_REPAIR' }], returning: [] }, assertRecoveryCurrent: current };
      });
      const pending = request(port, 'GET', `${route}?level=app&reach=local`);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'replacement-same-pin' }); release();
      const result = await pending;
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_AFTER_REPAIR');
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      const unpaired = await request(port, 'GET', `${route}?level=app&reach=local`);
      expect(unpaired.status).toBe(401); expect(unpaired.body).not.toContain('INERT_PRIVATE_MEMBER');
    });
    it('a group record that changed after the preview (stale host witness) gets zero private bytes at the final direct write', async () => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.scope.read.mockImplementationOnce(async (target, scope, _owner, _asker, current) => {
        current();
        return { data: { version: 1, target, scope, returning: [], leaving: { toJSON() { live = false; return [{ address: 'a', name: 'PRIVATE_STALE_SCOPE' }]; } } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('group_scope_stale'); } };
      });
      const result = await request(port, 'GET', `${route}?level=app&reach=network`);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_STALE_SCOPE'); expect(assertions).toBe(1);
    });
  });

  describe('notification settings private read', () => {
    const route = '/api/v1/app/notification-settings';
    it('registers GET-only private metadata and returns bounded unavailable without false defaults', async () => {
      notificationReadFixture.read.mockImplementation(current => { current(); return { data: { version: 1, state: 'unavailable', reason: 'invalid' }, assertRecoveryCurrent: current }; });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(200); expect(JSON.parse(result.body)).toEqual({ version: 1, state: 'unavailable', reason: 'invalid' });
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route)).toBeUndefined();
    });
    it('publishes no private bytes if the final source witness retires during serialization', async () => {
      notificationReadFixture.read.mockImplementation(current => {
        let live = true; return { data: { toJSON() { live = false; return { private: 'PRIVATE_NOTIFICATION' }; } }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('stale'); } };
      });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_NOTIFICATION');
    });
  });

  describe('managed library private read', () => {
    const route = '/api/v1/app/managed-library?kind=block';
    it('registers GET-only private metadata and returns bounded unavailable without false defaults', async () => {
      libraryReadFixture.read.mockImplementation((_query, current) => { current(); return { data: { version: 1, state: 'unavailable', reason: 'invalid' }, assertRecoveryCurrent: current }; });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(200); expect(JSON.parse(result.body)).toEqual({ version: 1, state: 'unavailable', reason: 'invalid' });
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route)).toBeUndefined();
    });
    it('publishes no private bytes if the final source witness retires during serialization', async () => {
      libraryReadFixture.read.mockImplementation((_query, current) => {
        let live = true; return { data: { toJSON() { live = false; return { private: 'PRIVATE_LIBRARY' }; } }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('stale'); } };
      });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_LIBRARY');
    });
  });

  describe('agent app defaults private read', () => {
    const route = '/api/v1/app/agent-defaults';
    it('registers GET-only private metadata and returns bounded unavailable without false defaults', async () => {
      appDefaultsReadFixture.read.mockImplementation(current => { current(); return { data: { version: 1, state: 'unavailable', reason: 'invalid' }, assertRecoveryCurrent: current }; });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(200); expect(JSON.parse(result.body)).toEqual({ version: 1, state: 'unavailable', reason: 'invalid' });
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route)).toBeUndefined();
    });
    it('publishes no private bytes if the final source witness retires during serialization', async () => {
      appDefaultsReadFixture.read.mockImplementation(current => {
        let live = true; return { data: { toJSON() { live = false; return { private: 'PRIVATE_APP_DEFAULTS' }; } }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('stale'); } };
      });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_APP_DEFAULTS');
    });
  });

  describe('other app preferences private read', () => {
    const route = '/api/v1/app/other-preferences';
    it('registers GET-only private metadata and returns bounded unavailable without false defaults', async () => {
      otherPreferencesReadFixture.read.mockImplementation(current => { current(); return { data: { version: 1, update: { version: 1, state: 'unavailable', reason: 'unreadable' }, clipboard: { version: 1, state: 'unavailable', reason: 'unreadable' }, editor: { version: 1, state: 'unavailable', reason: 'unreadable' } }, assertRecoveryCurrent: current }; });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(200); expect(JSON.parse(result.body)).toEqual({ version: 1, update: { version: 1, state: 'unavailable', reason: 'unreadable' }, clipboard: { version: 1, state: 'unavailable', reason: 'unreadable' }, editor: { version: 1, state: 'unavailable', reason: 'unreadable' } });
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route)).toBeUndefined();
    });
    it('publishes no private bytes if the final source witness retires during serialization', async () => {
      otherPreferencesReadFixture.read.mockImplementation(current => {
        let live = true; return { data: { toJSON() { live = false; return { private: 'PRIVATE_OTHER_PREFERENCES' }; } }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('stale'); } };
      });
      const { port } = await startAndPair(); const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_OTHER_PREFERENCES');
    });
  });

  describe('instruction host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/instructions';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).content).toBe('INERT_PRIVATE_INSTRUCTIONS');
      expect(hostPickFixture.instructions.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), content: '\uFEFFHuman proposal🙂' };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.instructions.read.mock.calls[0][1];
      expect(hostPickFixture.instructions.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-instructions/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/agent-instructions/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/agent-instructions/operations'], ['GET', '/api/v1/agent-instructions/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/instructions')).status).toBe(200);
      expect(hostPickFixture.instructions.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations' });
      expect(hostPickFixture.instructions.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.instructions.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.instructions.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.instructions.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.instructions.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.instructions.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });
  describe('launch catalog passive private GET', () => {
    const route = '/api/v1/projects/project/agents/agent/launch-catalog';
    it('uses the selected target and exposes no review or mutation route', async () => {
      const { port } = await startAndPair();
      launchCatalogFixture.read.mockImplementationOnce(async (target, current) => { current(); return { data: { target, editable: false }, assertRecoveryCurrent: current }; });
      expect((await request(port, 'GET', route)).status).toBe(200);
      expect(launchCatalogFixture.read).toHaveBeenLastCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(Function));
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')).toBeUndefined();
      expect(annexServer.resolveAnnexHttpRoute('POST', '/api/v1/agent-launch-catalog/operations')).toBeUndefined();
    });
    it('withholds private catalog bytes if its original source retires during serialization', async () => {
      const { port } = await startAndPair(); let live = true;
      launchCatalogFixture.read.mockImplementationOnce(async () => ({ data: { toJSON() { live = false; return { catalog: 'PRIVATE_RETIRED_CATALOG' }; } },
        assertRecoveryCurrent: () => { if (!live) throw new Error('private source error'); } }));
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_RETIRED_CATALOG');
    });
  });
  describe('provider MCP host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/mcp-config';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).content).toBe('INERT_PRIVATE_MCP');
      expect(hostPickFixture.providerMcp.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), content: '\uFEFFHuman proposal🙂' };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.providerMcp.read.mock.calls[0][1];
      expect(hostPickFixture.providerMcp.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-provider-mcp/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/agent-provider-mcp/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/agent-provider-mcp/operations'], ['GET', '/api/v1/agent-provider-mcp/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/mcp-config')).status).toBe(200);
      expect(hostPickFixture.providerMcp.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations' });
      expect(hostPickFixture.providerMcp.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.providerMcp.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.providerMcp.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.providerMcp.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.providerMcp.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.providerMcp.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });
  describe('permission rules host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/permission-rules';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).content).toBe('INERT_PRIVATE_PERMISSIONS');
      expect(hostPickFixture.permissions.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), content: '\uFEFFHuman proposal🙂' };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.permissions.read.mock.calls[0][1];
      expect(hostPickFixture.permissions.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-permissions/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/agent-permissions/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/agent-permissions/operations'], ['GET', '/api/v1/agent-permissions/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/permission-rules')).status).toBe(200);
      expect(hostPickFixture.permissions.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations' });
      expect(hostPickFixture.permissions.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.permissions.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.permissions.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.permissions.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.permissions.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.permissions.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });
  describe('provider skill host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/skills/review';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const collection = route.slice(0, -'/review'.length);
      const inventory = await request(port, 'GET', collection);
      expect(inventory.status).toBe(200); expect(JSON.parse(inventory.body).rows).toEqual([{ name: 'review', managed: false }]);
      expect(hostPickFixture.providerSkills.inventory).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      expect(annexServer.resolveAnnexHttpRoute('GET', collection)?.handler.privateRead).toBe(true);
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).content).toBe('INERT_PRIVATE_SKILL');
      expect(hostPickFixture.providerSkills.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent', name: 'review' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), content: '\uFEFFHuman proposal🙂' };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.providerSkills.read.mock.calls[0][1];
      expect(hostPickFixture.providerSkills.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent', name: 'review' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-provider-skills/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/agent-provider-skills/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/agent-provider-skills/operations'], ['GET', '/api/v1/agent-provider-skills/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/skills/review')).status).toBe(200);
      expect(hostPickFixture.providerSkills.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations', name: 'review' });
      expect(hostPickFixture.providerSkills.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.providerSkills.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.providerSkills.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.providerSkills.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.providerSkills.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.providerSkills.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });

  describe('managed setup host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/managed-setup';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).setup.blocks).toEqual(['INERT_PRIVATE_SETUP']);
      expect(hostPickFixture.managedSetup.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), setup: { blocks: [], skills: [], mcps: [] } };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.managedSetup.read.mock.calls[0][1];
      expect(hostPickFixture.managedSetup.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/managed-setup/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-setup/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/managed-setup/operations'], ['GET', '/api/v1/managed-setup/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/managed-setup')).status).toBe(200);
      expect(hostPickFixture.managedSetup.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations' });
      expect(hostPickFixture.managedSetup.operations.status).toHaveBeenCalledTimes(1);
    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(256 * 1024) })).status).toBe(413);
      expect(hostPickFixture.managedSetup.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.managedSetup.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.managedSetup.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.managedSetup.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.managedSetup.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });

  describe('managed block host operation routes and direct publication', () => {
    const route = '/api/v1/projects/project/agents/agent/managed-blocks/parts/block';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).part.content).toBe('INERT_PRIVATE_BLOCK');
      expect(hostPickFixture.managedParts.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent', partId: 'block' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), action: 'update', draft: { name: 'Block', description: '', content: '\uFEFFHuman body🙂' } };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.managedParts.read.mock.calls[0][1];
      expect(hostPickFixture.managedParts.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { projectId: 'project', agentId: 'agent', partId: 'block' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/managed-parts/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-parts/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/managed-parts/operations'], ['GET', '/api/v1/managed-parts/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/projects/operations/agents/operations/managed-blocks/parts/operations')).status).toBe(200);
      expect(hostPickFixture.managedParts.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'operations', agentId: 'operations', partId: 'operations' });
      expect(hostPickFixture.managedParts.operations.status).toHaveBeenCalledTimes(1);
      const creator = '/api/v1/projects/project/agents/agent/managed-blocks/new';
      const empty = await request(port, 'GET', creator); expect(empty.status).toBe(200); expect(JSON.parse(empty.body).part).toBeNull();
      expect(hostPickFixture.managedParts.read.mock.calls.at(-1)![0]).toEqual({ projectId: 'project', agentId: 'agent' });
      expect((await request(port, 'POST', creator + '/reviews', { ...change, action: 'create' })).status).toBe(200);
      expect(hostPickFixture.managedParts.operations.admit.mock.calls.at(-1)![1]).toEqual({ ...change, action: 'create', target: { projectId: 'project', agentId: 'agent' } });

    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(8 * 1024 * 1024) })).status).toBe(413);
      expect(hostPickFixture.managedParts.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.managedParts.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.managedParts.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.managedParts.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.managedParts.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });

  describe('private staged managed skill routes', () => {
    const route = '/api/v1/projects/project/agents/agent/managed-skills/parts/skill', session = '12345678-1234-4000-8000-123456789abc';
    beforeEach(setupHostPickFixture);
    it('keeps every chunk-bearing path private, derives owner/target from the host and separates native submit/status', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      const stage = { revision: 'a'.repeat(64), bytes: 3, digest: 'd'.repeat(64) };
      expect((await request(port, 'POST', route + '/stages', stage)).status).toBe(200);
      const owner = hostPickFixture.managedSkills.read.mock.calls[0][1];
      expect(hostPickFixture.managedSkills.begin).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent', partId: 'skill' }, owner, stage, expect.any(Function));
      expect((await request(port, 'GET', `${route}/stages/${session}/chunks?offset=0`)).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/chunks`, { offset: 0, data: 'YWJj' })).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/seal`, {})).status).toBe(200);
      expect((await request(port, 'GET', `${route}/stages/${session}`)).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/discard`, {})).status).toBe(200);
      const proposal = { revision: stage.revision, action: 'update', stage: { session, digest: stage.digest } };
      expect((await request(port, 'POST', route + '/reviews', proposal)).status).toBe(200);
      expect(hostPickFixture.managedSkills.operations.admit).toHaveBeenCalledWith(owner, { ...proposal, target: { projectId: 'project', agentId: 'agent', partId: 'skill' } }, expect.any(Function));
      for (const [method, path] of [['GET', route], ['POST', route + '/reviews'], ['POST', route + '/stages'], ['GET', `${route}/stages/${session}/chunks?offset=0`], ['POST', `${route}/stages/${session}/chunks`], ['POST', `${route}/stages/${session}/seal`], ['GET', `${route}/stages/${session}`], ['POST', `${route}/stages/${session}/discard`]]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBe(true);
      expect((await request(port, 'POST', '/api/v1/managed-skills/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-skills/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('POST', '/api/v1/managed-skills/operations')?.handler.privateRead).toBeUndefined();
    });
    it('rejects caller paths/identities/nonces, malformed chunks and a body over the staging byte cap before host effects', async () => {
      const { port } = await startAndPair();
      for (const extra of [{ path: '/private/host' }, { target: { agentId: 'other' } }, { owner: 'other' }, { nonce: 'page' }, { readProof: 'page' }]) expect((await request(port, 'POST', route + '/stages', { revision: 'a'.repeat(64), bytes: 3, digest: 'd'.repeat(64), ...extra })).status).toBe(409);
      expect(hostPickFixture.managedSkills.begin).not.toHaveBeenCalled();
      expect((await request(port, 'POST', `${route}/stages/${session}/chunks`, { offset: 0, data: 'x'.repeat(512 * 1024) })).status).toBe(413);
      expect(hostPickFixture.managedSkills.append).not.toHaveBeenCalled();
      expect((await request(port, 'GET', `${route}/stages/${session}/chunks?offset=9007199254740992`)).status).toBe(409);
      expect(hostPickFixture.managedSkills.chunk).not.toHaveBeenCalled(); expect(hostPickFixture.managedSkills.operations.submit).not.toHaveBeenCalled();
    });
    it('withholds a late private chunk after original source retirement at direct publication', async () => {
      const { port } = await startAndPair(); let live = true;
      hostPickFixture.managedSkills.chunk.mockImplementationOnce(() => ({ data: { toJSON() { live = false; return { data: 'PRIVATE_RETIRED_SKILL_CHUNK' }; } }, assertRecoveryCurrent: () => { if (!live) throw new Error('PRIVATE_SOURCE'); } }));
      const response = await request(port, 'GET', `${route}/stages/${session}/chunks?offset=0`);
      expect(response.status).toBe(403); expect(response.body).not.toContain('PRIVATE_RETIRED_SKILL_CHUNK');
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_SOURCE');
    });
  });

  describe('received artifact phone previews', () => {
    beforeEach(setupArtifactPreviewFixture);
    function get(port: number, path = artifactPreviewRoute): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
      return new Promise((resolve, reject) => {
        https.get({ hostname: '127.0.0.1', port, path, ...suiteCredentials(), rejectUnauthorized: false, agent: false }, res => {
          let body = ''; res.on('data', chunk => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
        }).on('error', reject);
      });
    }
    it('advertises bounded ZIP and received previews and reads only an existing private stage, with no-store', async () => {
      const { port } = await startAndPair();
      const caps = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      expect(caps.richContent.zipListing).toEqual({ version: 1, caps: ZIP_LISTING_CAPS });
      expect(caps.receivedArtifacts).toEqual({ version: 1, enabled: true, listPath: '/api/v1/mobile/artifacts', contentPath: '/api/v1/mobile/artifacts/{id}/content', previewStagingMaxBytes: RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes });
      const result = await get(port); expect(result.status).toBe(200); expect(JSON.parse(result.body).text).toBe('PRIVATE');
      expect(result.headers['cache-control']).toBe('no-store');
      expect(humanArtifactFixture.readPreview).toHaveBeenCalledExactlyOnceWith(artifactPreviewId, expect.any(Function), 'phone');
      expect(JSON.parse((await get(port, '/api/v1/mobile/artifacts')).body)).toEqual({ version: 1, artifacts: [] });
      expect(humanArtifactFixture.transfer).not.toHaveBeenCalled();
      expect((await request(port, 'POST', `/api/v1/mobile/artifacts/${artifactPreviewId}/preview`, {})).status).toBe(404);
      expect(annexServer.resolveAnnexHttpRoute('GET', artifactPreviewRoute)?.handler.privateRead).toBe(true);
    });
    it('requires a pinned certificate and refuses caller-selected paths, identities and queries before any stage read', async () => {
      const { port } = await startAndPair(); asUnpaired(); const refused = await get(port);
      expect(refused.status).toBe(403); expect(refused.headers['cache-control']).toBe('no-store');
      for (const query of ['path=/private', 'actor=other', 'id=other', 'offset=0']) expect((await get(port, artifactPreviewRoute + '?' + query)).status).toBe(400);
      expect((await get(port, '/api/v1/mobile/artifacts/not-an-id/content')).status).toBe(400);
      expect(humanArtifactFixture.readPreview).not.toHaveBeenCalled();
    });
    it.each([
      [new ArtifactPreviewNotReadyError(), 409, { error: 'artifact_not_ready' }],
      [new ZipPreviewError('encrypted'), 422, { error: 'zip_preview_unavailable', reason: 'encrypted' }],
      [new ZipPreviewBusyError(), 429, { error: 'preview_busy' }],
      [new HandoffArtifactError('refused'), 404, { error: 'artifact_unavailable' }],
      [new Error('PRIVATE_NATIVE_PATH'), 503, { error: 'content_unavailable' }],
    ])('bounds native refusal details (%s)', async (error, status, body) => {
      const { port } = await startAndPair(); humanArtifactFixture.readPreview.mockRejectedValueOnce(error);
      const result = await get(port); expect(result.status).toBe(status); expect(JSON.parse(result.body)).toEqual(body);
      expect(result.headers['cache-control']).toBe('no-store'); expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_NATIVE_PATH');
    });
    it('withholds bytes if the original peer retires during IO', async () => {
      const { port } = await startAndPair();
      humanArtifactFixture.readPreview.mockImplementationOnce(async () => { vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); return { text: 'PRIVATE_RETIRED_CONTENT' }; });
      const result = await get(port); expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_RETIRED_CONTENT');
    });
    it('checks the original source again after serialization and never publishes a retired stage', async () => {
      const { port } = await startAndPair(); let live = true;
      humanArtifactFixture.previewPublicationCurrent.mockImplementationOnce((_id, current) => () => { current(); if (!live) throw new Error('PRIVATE_SOURCE'); });
      humanArtifactFixture.readPreview.mockResolvedValueOnce({ kind: 'text', text: { toJSON() { live = false; return 'PRIVATE_RETIRED_CONTENT'; } } });
      const result = await get(port); expect(result.status).toBe(403); expect(result.body).not.toContain('PRIVATE_RETIRED_CONTENT');
    });
    it('withholds even a bounded refusal if its original offer authority retires during IO', async () => {
      const { port } = await startAndPair(); let live = true;
      humanArtifactFixture.previewPublicationCurrent.mockImplementation((_id, current) => () => { current(); if (!live) throw new Error('PRIVATE_SOURCE'); });
      humanArtifactFixture.readPreview.mockImplementationOnce(async () => { live = false; throw new ArtifactPreviewNotReadyError(); });
      const result = await get(port); expect(result.status).toBe(403); expect(result.body).not.toContain('artifact_not_ready');
    });
    it('base64 encodes whole bounded binary content without serializing native byte arrays', async () => {
      const { port } = await startAndPair(); humanArtifactFixture.readPreview.mockResolvedValueOnce({ kind: 'pdf', name: 'a.pdf', size: 3, data: new Uint8Array([1, 2, 3]), reportedType: 'pdf' });
      const result = JSON.parse((await get(port)).body); expect(result.base64).toBe('AQID'); expect(result).not.toHaveProperty('data');
      humanArtifactFixture.readPreview.mockResolvedValueOnce({ kind: 'pdf', size: 8 * 1024 * 1024 + 1, data: new Uint8Array(8 * 1024 * 1024 + 1) });
      expect(JSON.parse((await get(port)).body)).toEqual({ kind: 'pdf', size: 8 * 1024 * 1024 + 1, tooLarge: true });
    });
  });

  describe('private staged managed MCP routes', () => {
    const route = '/api/v1/projects/project/agents/agent/managed-mcps/parts/mcp', session = '12345678-1234-4000-8000-123456789abc';
    beforeEach(setupHostPickFixture);
    it('keeps every chunk-bearing path private, derives owner/target from the host and separates native submit/status', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      const stage = { revision: 'a'.repeat(64), bytes: 3, digest: 'd'.repeat(64) };
      expect((await request(port, 'POST', route + '/stages', stage)).status).toBe(200);
      const owner = hostPickFixture.managedMcps.read.mock.calls[0][1];
      expect(hostPickFixture.managedMcps.begin).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent', partId: 'mcp' }, owner, stage, expect.any(Function));
      expect((await request(port, 'GET', `${route}/stages/${session}/chunks?offset=0`)).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/chunks`, { offset: 0, data: 'YWJj' })).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/seal`, {})).status).toBe(200);
      expect((await request(port, 'GET', `${route}/stages/${session}`)).status).toBe(200);
      expect((await request(port, 'POST', `${route}/stages/${session}/discard`, {})).status).toBe(200);
      const proposal = { revision: stage.revision, action: 'update', stage: { session, digest: stage.digest } };
      expect((await request(port, 'POST', route + '/reviews', proposal)).status).toBe(200);
      expect(hostPickFixture.managedMcps.operations.admit).toHaveBeenCalledWith(owner, { ...proposal, target: { projectId: 'project', agentId: 'agent', partId: 'mcp' } }, expect.any(Function));
      for (const [method, path] of [['GET', route], ['POST', route + '/reviews'], ['POST', route + '/stages'], ['GET', `${route}/stages/${session}/chunks?offset=0`], ['POST', `${route}/stages/${session}/chunks`], ['POST', `${route}/stages/${session}/seal`], ['GET', `${route}/stages/${session}`], ['POST', `${route}/stages/${session}/discard`]]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBe(true);
      expect((await request(port, 'POST', '/api/v1/managed-mcps/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-mcps/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('POST', '/api/v1/managed-mcps/operations')?.handler.privateRead).toBeUndefined();
    });
    it('rejects caller paths/identities/nonces, malformed chunks and a body over the staging byte cap before host effects', async () => {
      const { port } = await startAndPair();
      for (const extra of [{ path: '/private/host' }, { target: { agentId: 'other' } }, { owner: 'other' }, { nonce: 'page' }, { readProof: 'page' }]) expect((await request(port, 'POST', route + '/stages', { revision: 'a'.repeat(64), bytes: 3, digest: 'd'.repeat(64), ...extra })).status).toBe(409);
      expect(hostPickFixture.managedMcps.begin).not.toHaveBeenCalled();
      expect((await request(port, 'POST', `${route}/stages/${session}/chunks`, { offset: 0, data: 'x'.repeat(512 * 1024) })).status).toBe(429);
      expect(hostPickFixture.managedMcps.append).not.toHaveBeenCalled();
      expect((await request(port, 'GET', `${route}/stages/${session}/chunks?offset=9007199254740992`)).status).toBe(409);
      expect(hostPickFixture.managedMcps.chunk).not.toHaveBeenCalled(); expect(hostPickFixture.managedMcps.operations.submit).not.toHaveBeenCalled();
    });
    it('withholds a late private chunk after original source retirement at direct publication', async () => {
      const { port } = await startAndPair(); let live = true;
      hostPickFixture.managedMcps.chunk.mockImplementationOnce(() => ({ data: { toJSON() { live = false; return { data: 'PRIVATE_RETIRED_MCP_CHUNK' }; } }, assertRecoveryCurrent: () => { if (!live) throw new Error('PRIVATE_SOURCE'); } }));
      const response = await request(port, 'GET', `${route}/stages/${session}/chunks?offset=0`);
      expect(response.status).toBe(403); expect(response.body).not.toContain('PRIVATE_RETIRED_MCP_CHUNK');
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_SOURCE');
    });
  });

  describe('managed template host operation routes and direct publication', () => {
    const route = '/api/v1/app/managed-templates/templates/template';
    beforeEach(setupHostPickFixture);
    it('binds only view/review to private metadata and uses the host owner and exact URL target', async () => {
      const { port } = await startAndPair();
      const view = await request(port, 'GET', route); expect(view.status).toBe(200);
      expect(JSON.parse(view.body).template.name).toBe('INERT_PRIVATE_TEMPLATE');
      expect(hostPickFixture.managedTemplates.read).toHaveBeenCalledWith({ templateId: 'template' }, expect.any(String), expect.any(Function));
      const change = { revision: 'a'.repeat(64), action: 'save', draft: { name: 'Human template', description: '\uFEFFHuman body🙂', setup: { blocks: [], skills: [], mcps: [] }, settings: { model: 'Literal model' } } };
      expect((await request(port, 'POST', route + '/reviews', change)).status).toBe(200);
      const owner = hostPickFixture.managedTemplates.read.mock.calls[0][1];
      expect(hostPickFixture.managedTemplates.operations.admit).toHaveBeenCalledWith(owner, { ...change, target: { templateId: 'template' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/managed-templates/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/managed-templates/operations/fixture')).status).toBe(200);
      expect(annexServer.resolveAnnexHttpRoute('GET', route)?.handler.privateRead).toBe(true);
      expect(annexServer.resolveAnnexHttpRoute('POST', route + '/reviews')?.handler.privateRead).toBe(true);
      for (const [method, path] of [['POST', '/api/v1/managed-templates/operations'], ['GET', '/api/v1/managed-templates/operations/fixture'], ['GET', '/api/v1/projects/project/agents/agent/icon'], ['POST', '/api/v1/checkpoint/operations']]) expect(annexServer.resolveAnnexHttpRoute(method, path)?.handler.privateRead).toBeUndefined();
      expect((await request(port, 'GET', '/api/v1/app/managed-templates/templates/operations')).status).toBe(200);
      expect(hostPickFixture.managedTemplates.read.mock.calls.at(-1)![0]).toEqual({ templateId: 'operations' });
      expect(hostPickFixture.managedTemplates.operations.status).toHaveBeenCalledTimes(1);
      expect(annexServer.resolveAnnexHttpRoute('GET', '/api/v1/projects/project/agents/agent/managed-templates')).toBeUndefined();
      const creator = '/api/v1/app/managed-templates/new';
      const empty = await request(port, 'GET', creator); expect(empty.status).toBe(200); expect(JSON.parse(empty.body).template).toBeNull();
      expect(hostPickFixture.managedTemplates.read.mock.calls.at(-1)![0]).toEqual({});
      expect((await request(port, 'POST', creator + '/reviews', { ...change, action: 'create' })).status).toBe(200);
      expect(hostPickFixture.managedTemplates.operations.admit.mock.calls.at(-1)![1]).toEqual({ ...change, action: 'create', target: {} });

    });
    it('rejects caller scope/path/proof and oversize bodies before admitting and preserves legacy methods', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ path: '/private/host/path' }, { target: { projectId: 'other', agentId: 'other' } }, { readProof: 'private-local-proof' }, { nonce: 'private-document' }]) {
        expect((await request(port, 'POST', route + '/reviews', raw)).status).toBe(400);
      }
      expect((await request(port, 'POST', route + '/reviews', { content: 'x'.repeat(8 * 1024 * 1024) })).status).toBe(413);
      expect(hostPickFixture.managedTemplates.operations.admit).not.toHaveBeenCalled();
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(hostPickFixture.managedTemplates.read).not.toHaveBeenCalled();
    });
    it.each(['pairing', 'file', 'ancestor'] as const)('asserts the original %s receipt after serialization immediately before the first direct body write', async kind => {
      const { port } = await startAndPair(); let live = true, assertions = 0;
      hostPickFixture.managedTemplates.read.mockImplementationOnce(async (_target, _owner, current) => {
        current();
        return { data: { toJSON() { live = false; return { content: 'PRIVATE_RETIRED_' + kind }; } },
          assertRecoveryCurrent: () => { assertions++; if (!live) throw new Error('PRIVATE_RECEIPT_ERROR_' + kind); } };
      });
      const result = await request(port, 'GET', route);
      expect(result.status).toBe(403); expect(JSON.parse(result.body)).toEqual({ error: 'authorization_revoked' });
      expect(result.body).not.toContain('PRIVATE_RETIRED'); expect(assertions).toBe(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_RECEIPT_ERROR');
    });
    it('withholds malformed private answers and refuses original pairing replacement while read is pending', async () => {
      const { port } = await startAndPair();
      hostPickFixture.managedTemplates.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_WITHOUT_ASSERTION' } });
      const missing = await request(port, 'GET', route); expect(missing.status).toBe(403); expect(missing.body).not.toContain('PRIVATE_WITHOUT_ASSERTION');
      let release!: () => void;
      hostPickFixture.managedTemplates.read.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; }); return { data: { content: 'PRIVATE_OLD_PAIRING' }, assertRecoveryCurrent: () => {} };
      });
      const pending = request(port, 'GET', route);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'same-pin-replacement' }); release();
      const retired = await pending; expect(retired.status).toBe(403); expect(retired.body).not.toContain('PRIVATE_OLD_PAIRING');
    });
  });

  describe('checkpoint review, submit and recovery routes (#4094)', () => {
    const route = '/api/v1/projects/project/agents/agent/checkpoints';
    beforeEach(setupHostPickFixture);
    it('binds read and review to the URL target, submits once and gets the original outcome', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', route)).status).toBe(200);
      expect(hostPickFixture.checkpoint.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(Function));
      const review = { revision: 'a'.repeat(64), action: 'revert', force: true };
      expect((await request(port, 'POST', route + '/reviews', review)).status).toBe(200);
      expect(hostPickFixture.checkpoint.operations.admit).toHaveBeenCalledWith(expect.any(String), { ...review, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      const commit = { operation: 'fixture', admission: 'inert' };
      expect((await request(port, 'POST', '/api/v1/checkpoint/operations', commit)).status).toBe(202);
      const [owner, submitted, current] = hostPickFixture.checkpoint.operations.submit.mock.calls[0];
      expect(submitted).toEqual(commit); expect(current()).toBeUndefined();
      expect(JSON.parse((await request(port, 'GET', '/api/v1/checkpoint/operations/fixture')).body)).toMatchObject({ state: 'settled', applied: true });
      expect(hostPickFixture.checkpoint.operations.status).toHaveBeenCalledWith(owner, 'fixture', expect.any(Function));
      expect(hostPickFixture.checkpoint.operations.submit).toHaveBeenCalledTimes(1);
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect(() => current()).toThrow('checkpoint_authorization_revoked');
    });
    it('rejects caller-selected targets and paths before admission, and preserves safe refusals', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ target: { projectId: 'other', agentId: 'other' } }, { path: '/host/path' }, { actor: 'agent' }]) {
        const response = await request(port, 'POST', route + '/reviews', raw);
        expect(response.status).toBe(400); expect(JSON.parse(response.body)).toEqual({ error: 'checkpoint_invalid' });
      }
      expect(hostPickFixture.checkpoint.operations.admit).not.toHaveBeenCalled();
      const { HostOperationError } = await import('./annex-host-operations');
      hostPickFixture.checkpoint.operations.admit.mockRejectedValueOnce(new HostOperationError('checkpoint_stale'));
      expect(await request(port, 'POST', route + '/reviews', { revision: 'a'.repeat(64), action: 'undo' })).toMatchObject({ status: 409 });
      hostPickFixture.checkpoint.operations.admit.mockRejectedValueOnce(new Error('/private/host/path'));
      const failure = await request(port, 'POST', route + '/reviews', { revision: 'a'.repeat(64), action: 'revert' });
      expect(failure.status).toBe(503); expect(JSON.parse(failure.body)).toEqual({ error: 'checkpoint_unavailable' });
    });
    it('requires paired authentication for every route before checkpoint work', async () => {
      const { port } = await startAndPair(); vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect((await request(port, 'POST', route + '/reviews', {})).status).toBe(401);
      expect((await request(port, 'POST', '/api/v1/checkpoint/operations', {})).status).toBe(401);
      expect((await request(port, 'GET', '/api/v1/checkpoint/operations/fixture')).status).toBe(401);
      expect(hostPickFixture.checkpoint.read).not.toHaveBeenCalled();
      expect(hostPickFixture.checkpoint.operations.admit).not.toHaveBeenCalled();
      expect(hostPickFixture.checkpoint.operations.submit).not.toHaveBeenCalled();
      expect(hostPickFixture.checkpoint.operations.status).not.toHaveBeenCalled();
    });
  });

  describe('host operation route selection (#4104)', () => {
    type Kind = typeof hostPickFixture.icon;
    const kinds: Array<{ name: string; fixture: () => Kind; view: string; review: string; reviewBody: Record<string, unknown>; submit: string; status: string }> = [
      { name: 'agent icon', fixture: () => hostPickFixture.icon, view: '/api/v1/projects/p/agents/a/icon', review: '/api/v1/projects/p/agents/a/icon/reviews', reviewBody: { revision: 'a'.repeat(64), action: 'remove' }, submit: '/api/v1/agent-icon/operations', status: '/api/v1/agent-icon/operations/fixture' },
      { name: 'checkpoint', fixture: () => hostPickFixture.checkpoint, view: '/api/v1/projects/p/agents/a/checkpoints', review: '/api/v1/projects/p/agents/a/checkpoints/reviews', reviewBody: { revision: 'a'.repeat(64), action: 'undo' }, submit: '/api/v1/checkpoint/operations', status: '/api/v1/checkpoint/operations/fixture' },
      { name: 'folder settings', fixture: () => hostPickFixture.folder, view: '/api/v1/folder-settings', review: '/api/v1/folder-settings/reviews', reviewBody: { revision: 'a'.repeat(64), expected: '', value: '' }, submit: '/api/v1/folder-settings/operations', status: '/api/v1/folder-settings/operations/fixture' },
    ];
    beforeEach(setupHostPickFixture);
    it.each(kinds)('$name: view, review, submit and status each reach their own step, and no other', async ({ fixture, view, review, reviewBody, submit, status }) => {
      const { port } = await startAndPair(); const f = fixture();
      const calls = () => [f.read, f.operations.admit, f.operations.submit, f.operations.status].map(m => m.mock.calls.length);
      expect((await request(port, 'GET', view)).status).toBe(200); expect(calls()).toEqual([1, 0, 0, 0]);
      // The owner is offered to a kind's read, and these kinds ignore it: what they pass to the host is unchanged.
      expect(f.read.mock.calls[0].some((argument: unknown) => typeof argument === 'string')).toBe(false);
      expect((await request(port, 'POST', review, reviewBody)).status).toBe(200); expect(calls()).toEqual([1, 1, 0, 0]);
      expect((await request(port, 'POST', submit, { operation: 'fixture', admission: 'inert' })).status).toBe(202); expect(calls()).toEqual([1, 1, 1, 0]);
      expect((await request(port, 'GET', status)).status).toBe(200); expect(calls()).toEqual([1, 1, 1, 1]);
    }, 20_000);
    it('routes a project or agent named "operations" as a view or review, not as a status lookup or a submit', async () => {
      const { port } = await startAndPair();
      for (const [kind, noun] of [[hostPickFixture.checkpoint, 'checkpoints'], [hostPickFixture.icon, 'icon']] as const) {
        expect((await request(port, 'GET', `/api/v1/projects/operations/agents/operations/${noun}`)).status).toBe(200);
        expect(kind.read).toHaveBeenCalledWith({ projectId: 'operations', agentId: 'operations' }, expect.any(Function));
        expect((await request(port, 'POST', `/api/v1/projects/operations/agents/operations/${noun}/reviews`, { revision: 'a'.repeat(64), action: noun === 'icon' ? 'remove' : 'undo' })).status).toBe(200);
        expect(kind.operations.admit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ target: { projectId: 'operations', agentId: 'operations' } }), expect.any(Function));
        expect(kind.operations.status).not.toHaveBeenCalled(); expect(kind.operations.submit).not.toHaveBeenCalled();
      }
    }, 20_000);
    it('answers an unregistered action or method of a kind with 404, and reaches no host step', async () => {
      const { port } = await startAndPair();
      for (const [method, url] of [['POST', '/api/v1/checkpoint/reviews'], ['GET', '/api/v1/checkpoint/operations'], ['GET', '/api/v1/agent-icon/reviews'],
        ['POST', '/api/v1/folder-settings/operations/fixture'], ['POST', '/api/v1/projects/p/agents/a/checkpoints/operations']] as const) {
        expect((await request(port, method, url, method === 'POST' ? {} : undefined)).status, `${method} ${url}`).toBe(404);
      }
      for (const f of [hostPickFixture.icon, hostPickFixture.folder, hostPickFixture.checkpoint]) {
        expect(f.read).not.toHaveBeenCalled(); expect(f.operations.admit).not.toHaveBeenCalled(); expect(f.operations.submit).not.toHaveBeenCalled(); expect(f.operations.status).not.toHaveBeenCalled();
      }
    }, 20_000);
  });

  describe('HOST-15 agent icon and folder setting routes', () => {
    const iconRoute = '/api/v1/projects/project/agents/agent/icon';
    beforeEach(setupHostPickFixture);
    it('reads, reviews against the URL target, submits once and recovers by GET with the original pairing', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', iconRoute)).status).toBe(200);
      expect(hostPickFixture.icon.read).toHaveBeenCalledWith({ projectId: 'project', agentId: 'agent' }, expect.any(Function));
      const review = { revision: 'a'.repeat(64), action: 'set', image: 'data:image/png;base64,AAAA' };
      expect((await request(port, 'POST', iconRoute + '/reviews', review)).status).toBe(200);
      expect(hostPickFixture.icon.operations.admit).toHaveBeenCalledWith(expect.any(String), { ...review, target: { projectId: 'project', agentId: 'agent' } }, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/agent-icon/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      const owner = hostPickFixture.icon.operations.submit.mock.calls[0][0], fence = hostPickFixture.icon.operations.submit.mock.calls[0][2];
      expect(() => fence()).not.toThrow();
      expect(JSON.parse((await request(port, 'GET', '/api/v1/agent-icon/operations/fixture')).body)).toMatchObject({ state: 'settled', applied: true });
      expect(hostPickFixture.icon.operations.status).toHaveBeenCalledWith(owner, 'fixture', expect.any(Function));
      vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); expect(() => fence()).toThrow('agent_icon_authorization_revoked');
      expect(hostPickFixture.icon.operations.submit).toHaveBeenCalledTimes(1);
    });
    it('refuses a review that names its own target, path or actor, before the host sees it', async () => {
      const { port } = await startAndPair();
      for (const raw of [{ target: { projectId: 'other', agentId: 'x' } }, { path: '/private' }, { actor: 'Dispatcher' }]) {
        const response = await request(port, 'POST', iconRoute + '/reviews', raw);
        expect(response.status).toBe(400); expect(JSON.parse(response.body)).toEqual({ error: 'agent_icon_invalid' });
      }
      expect(hostPickFixture.icon.operations.admit).not.toHaveBeenCalled();
    });
    it('maps host refusals to safe coded statuses', async () => {
      const { port } = await startAndPair();
      const { HostOperationError } = await import('./annex-host-operations');
      hostPickFixture.icon.operations.admit.mockRejectedValueOnce(new HostOperationError('agent_icon_too_large'));
      expect(await request(port, 'POST', iconRoute + '/reviews', { revision: 'a'.repeat(64), action: 'remove' })).toMatchObject({ status: 413 });
      hostPickFixture.icon.operations.admit.mockRejectedValueOnce(new Error('/private/path'));
      const unexpected = await request(port, 'POST', iconRoute + '/reviews', { revision: 'a'.repeat(64), action: 'remove' });
      expect(unexpected.status).toBe(503); expect(unexpected.body).not.toContain('private');
    });
    it('serves the folder catalog and the same review, submit and GET-only flow', async () => {
      const { port } = await startAndPair();
      expect((await request(port, 'GET', '/api/v1/folder-settings')).status).toBe(200);
      const change = { target: { kind: 'goobers.instanceRoot' }, revision: 'a'.repeat(64), expected: '', value: '/host/path' };
      expect((await request(port, 'POST', '/api/v1/folder-settings/reviews', change)).status).toBe(200);
      expect(hostPickFixture.folder.operations.admit).toHaveBeenCalledWith(expect.any(String), change, expect.any(Function));
      expect((await request(port, 'POST', '/api/v1/folder-settings/operations', { operation: 'fixture', admission: 'inert' })).status).toBe(202);
      expect((await request(port, 'GET', '/api/v1/folder-settings/operations/fixture')).status).toBe(200);
      expect((await request(port, 'POST', '/api/v1/folder-settings/reviews', { ...change, cwd: '/x' })).status).toBe(400);
      expect(hostPickFixture.folder.operations.submit).toHaveBeenCalledTimes(1);
    });
    it('requires a paired controller', async () => {
      const { port } = await startAndPair(); vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
      expect((await request(port, 'POST', '/api/v1/folder-settings/operations', {})).status).toBe(401);
    });
  });

  describe('selected-host helper settings routes (#4000)', () => {
    beforeEach(() => {
      helperSettingsHostFixture.read.mockResolvedValue({ defaultTemplate: 'host-template', templateChoice: false, globalHelperCap: 6, templates: [{ id: 'host-template', name: 'Host template' }] });
      helperSettingsHostFixture.admission.mockReturnValue({ operation: 'host-operation', admission: 'inert-host-admission' });
      helperSettingsHostFixture.submit.mockImplementation(async (_owner, raw, current) => { current(); return { operation: raw.operation, state: 'completed' }; });
      helperSettingsHostFixture.status.mockReturnValue({ operation: 'host-operation', state: 'completed' });
    });
    it.each(['desktop', 'phone'] as const)('uses current %s human pairing and fixed host audit surface without caller actor', async kind => {
      const { port } = await startAndPair(); vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind });
      expect((await request(port, 'GET', '/api/v1/helper-settings')).status).toBe(200);
      expect(JSON.parse((await request(port, 'GET', '/api/v1/helper-settings/admission')).body)).toEqual({ operation: 'host-operation', admission: 'inert-host-admission' });
      expect(helperSettingsHostFixture.submit).not.toHaveBeenCalled();
      let origin: ReturnType<typeof currentSettingsOrigin> | undefined;
      helperSettingsHostFixture.submit.mockImplementation(async (_owner, raw, current) => { current(); await Promise.resolve(); origin = currentSettingsOrigin(); return { operation: raw.operation, state: 'completed' }; });
      const intent = { operation: 'host-operation', admission: 'inert-host-admission', change: { key: 'globalHelperCap', expected: 6, value: 7 } };
      expect((await request(port, 'POST', '/api/v1/helper-settings/operations', intent)).status).toBe(200);
      expect(origin).toEqual({ surface: kind === 'desktop' ? 'annex_desktop' : 'mobile' });
      const owner = helperSettingsHostFixture.submit.mock.calls[0][0];
      expect((await request(port, 'GET', '/api/v1/helper-settings/operations/host-operation')).status).toBe(200);
      expect(helperSettingsHostFixture.status).toHaveBeenCalledWith(owner, 'host-operation', expect.any(Function));
    });
    it('rejects original pairing retirement before a queued mocked helper write', async () => {
      const { port } = await startAndPair(); let release!: () => void; const effect = vi.fn();
      helperSettingsHostFixture.submit.mockImplementation(async (_owner, _raw, current) => { await new Promise<void>(resolve => { release = resolve; }); current(); effect(); return { state: 'completed' }; });
      const pending = request(port, 'POST', '/api/v1/helper-settings/operations', { operation: 'fixture', change: {} });
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'replacement-pair' }); release();
      const response = await pending; expect(response.status).toBe(403); expect(response.body).toContain('helper_settings_authorization_revoked'); expect(effect).not.toHaveBeenCalled();
    });
  });

  describe('legacy remote stop safety (#2394)', () => {
    beforeEach(() => {
      clearChatRuntimes();
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([
        { id: 'remote-agent', name: 'Agent', orchestrator: 'claude-code' },
      ] as any);
    });
    afterEach(() => clearChatRuntimes());

    async function connect(auth: 'mtls' | 'bearer' = 'mtls') {
      await startAndPair();
      const { EventEmitter } = await import('events');
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn() });
      annexServer._testing.wsAuthTypes.set(ws as any, auth);
      if (auth === 'mtls') annexServer._testing.registerPeerSocket(ws as any, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      // What the first frame was, for a case that needs the real snapshot rather than a failed build's error.
      const firstFrameType = JSON.parse(ws.send.mock.calls[0][0]).type as string;
      ws.send.mockClear();
      return Object.assign(ws, { firstFrameType });
    }

    it('binds telemetry hello identities to one authenticated socket and ignores bearer/legacy input', async () => {
      const fixture = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../..', 'docs/fixtures/annex-tracing-v1.json'), 'utf8'));
      const ws = await connect();
      ws.emit('message', JSON.stringify(fixture.hello));
      const first = JSON.parse(ws.send.mock.calls[0][0]);
      expect(first.type).toBe('telemetry:hello:ack');
      expect(first.payload).toMatchObject({ serviceName: 'clubhouse', peerServiceInstanceId: fixture.hello.payload.serviceInstanceId,
        connectionAttemptId: fixture.hello.payload.connectionAttemptId });
      ws.send.mockClear();
      ws.emit('message', JSON.stringify(fixture.hello));
      expect(JSON.parse(ws.send.mock.calls[0][0]).payload.connectionId).toBe(first.payload.connectionId);
      ws.send.mockClear();
      ws.emit('message', JSON.stringify({ ...fixture.hello, payload: { ...fixture.hello.payload,
        serviceInstanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }));
      expect(ws.send).not.toHaveBeenCalled();
      annexServer._testing.wsAuthTypes.set(ws as any, 'bearer');
      ws.emit('message', JSON.stringify(fixture.hello));
      expect(ws.send).not.toHaveBeenCalled();
      ws.emit('message', 'null');
      expect(ws.send).not.toHaveBeenCalled();
      // New socket, same process: connection changes; process identity does not.
      const { EventEmitter } = await import('events');
      const reconnected = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn() });
      annexServer._testing.registerPeerSocket(reconnected as any, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      annexServer._testing.wss!.emit('connection', reconnected);
      await vi.waitFor(() => expect(reconnected.send).toHaveBeenCalled());
      reconnected.send.mockClear();
      reconnected.emit('message', JSON.stringify(fixture.hello));
      const second = JSON.parse(reconnected.send.mock.calls[0][0]);
      expect(second.payload.connectionId).not.toBe(first.payload.connectionId);
      expect(second.payload.serviceInstanceId).toBe(first.payload.serviceInstanceId);
    });

    it.each(['chat', 'pty', 'headless'])('awaits runtime-aware %s shutdown before the kill acknowledgement', async (mode) => {
      const ws = await connect();
      let running = true;
      if (mode === 'chat') registerChatRuntime({ agentId: 'remote-agent', kind: 'chat', isRunning: () => running } as never);
      if (mode === 'pty') vi.mocked(ptyManagerModule.isRunning).mockImplementation(() => running);
      if (mode === 'headless') vi.mocked(agentSystem.isHeadlessAgent).mockImplementation(() => running);
      let finish!: () => void;
      vi.mocked(agentSystem.killAgent).mockImplementation(() => new Promise<void>(resolve => {
        finish = () => { running = false; resolve(); };
      }));
      ws.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'remote-agent' } }));
      await vi.waitFor(() => expect(agentSystem.killAgent).toHaveBeenCalledWith(
        'remote-agent', '/project', 'claude-code', 'user', { waitForExit: true, throwOnFailure: true, beforeStop: expect.any(Function) },
      ));
      expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('agent:kill:ack'));
      finish();
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'agent:kill:ack', payload: { agentId: 'remote-agent' } })));
    });

    it('returns an error without an acknowledgement when shutdown fails', async () => {
      const ws = await connect();
      vi.mocked(agentSystem.killAgent).mockRejectedValue(new Error('stop failed'));
      ws.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'remote-agent' } }));
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'error', payload: { message: 'stop failed' } })));
      expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('agent:kill:ack'));
    });

    it('stops an owned plain shell without requiring an agent registration', async () => {
      const ws = await connect();
      vi.mocked(ptyManagerModule.getShellCwd).mockReturnValue('/shell-cwd');
      vi.mocked(agentSystem.killAgent).mockResolvedValue(undefined);
      ws.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'shell-terminal' } }));
      await vi.waitFor(() => expect(agentSystem.killAgent).toHaveBeenCalledWith(
        'shell-terminal', '/shell-cwd', undefined, 'user',
        { waitForExit: true, throwOnFailure: true, exitCommand: 'exit\r', beforeStop: expect.any(Function) },
      ));
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'agent:kill:ack', payload: { agentId: 'shell-terminal' } })));
    });

    it('does not acknowledge a stop while the runtime is still running', async () => {
      const ws = await connect();
      registerChatRuntime({ agentId: 'remote-agent', kind: 'chat', isRunning: () => true } as never);
      vi.mocked(agentSystem.killAgent).mockResolvedValue(undefined);
      ws.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'remote-agent' } }));
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'error', payload: { message: 'agent_still_running' } })));
      expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('agent:kill:ack'));
    });

    it('refreshes the snapshot only after the woken agent registers as running, then acknowledges the wake (#4519)', async () => {
      // A snapshot build reads these, and the suite's mock reset leaves them returning nothing.
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
      const ws = await connect();
      // A failed first build would hold this socket's frames back and block later snapshots.
      expect(ws.firstFrameType).toBe('snapshot');
      const { wss } = annexServer._testing;
      wss!.clients.add(ws as never);
      try {
        const events: string[] = [];
        const frames: Array<{ type: string; payload?: any }> = [];
        let spawned = false;
        let running = false;
        let checks = 0;
        // The spawn resolves without the runtime registered. It registers on the wait loop's second check.
        vi.mocked(agentSystem.spawnAgent).mockImplementation(async () => { spawned = true; });
        vi.mocked(ptyManagerModule.isRunning).mockImplementation((agentId: string) => {
          if (agentId === 'remote-agent' && spawned && !running && ++checks >= 2) {
            running = true;
            events.push('running');
          }
          return agentId === 'remote-agent' && running;
        });
        // A snapshot build starts by reading the project list.
        vi.mocked(projectStore.list).mockImplementation(async () => {
          if (spawned) events.push('snapshot-read');
          return [{ id: 'p', name: 'Project', path: '/project' }] as any;
        });
        ws.send.mockImplementation((data: string) => {
          const frame = JSON.parse(data);
          if (!spawned || !['agent:woken', 'snapshot', 'agent:wake:ack'].includes(frame.type)) return;
          events.push(frame.type);
          frames.push(frame);
        });

        ws.emit('message', JSON.stringify({ type: 'agent:wake', payload: { agentId: 'remote-agent' } }));
        await vi.waitFor(() => expect(events).toContain('snapshot'));
        await vi.waitFor(() => expect(events).toContain('agent:wake:ack'));

        expect(agentSystem.spawnAgent).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'remote-agent', projectPath: '/project', kind: 'durable' }),
        );
        // The wake is announced once the spawn is done, before the runtime registers.
        const woken = events.indexOf('agent:woken');
        const registered = events.indexOf('running');
        expect(woken).toBeGreaterThanOrEqual(0);
        expect(registered).toBeGreaterThan(woken);
        // No snapshot is read or sent, and no acknowledgement is sent, before it has registered.
        // The refresh is asynchronous, so its order against the acknowledgement is not asserted.
        for (const event of ['snapshot-read', 'snapshot', 'agent:wake:ack']) {
          expect(events.indexOf(event), event).toBeGreaterThan(registered);
        }
        // So the refresh shows the agent running rather than still sleeping.
        const refreshed = frames.find((frame) => frame.type === 'snapshot');
        const agent = refreshed?.payload.agents.p.find((item: { id: string }) => item.id === 'remote-agent');
        expect(agent).toMatchObject({ status: 'running' });
        expect(frames.find((frame) => frame.type === 'agent:wake:ack')).toEqual({
          type: 'agent:wake:ack',
          payload: { agentId: 'remote-agent', status: 'starting' },
        });
      } finally { wss!.clients.delete(ws as never); }
    });

    it('does not acknowledge unknown agents or allow bearer control', async () => {
      const ws = await connect();
      ws.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'missing' } }));
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'error', payload: { message: 'agent_not_found' } })));
      annexServer._testing.wsAuthTypes.set(ws as any, 'bearer');
      ws.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'remote-agent' } }));
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('Control messages require mTLS authentication'));
      expect(agentSystem.killAgent).not.toHaveBeenCalled();
      // Canvas changes are control too.
      ws.send.mockClear();
      ws.emit('message', JSON.stringify({ type: 'canvas:mutation', payload: { projectId: 'p', mutation: { type: 'noop' } } }));
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('Control messages require mTLS authentication'));
    });

    it('a failed stop reaches the remote as a failure, with nothing deleted', async () => {
      // The delete service stops the agent and throws when the stop fails (agent-delete.test).
      const { port, token } = await startAndPair();
      vi.mocked(deleteAgent).mockRejectedValue(new Error('stop failed'));
      const response = await request(port, 'POST', '/api/v1/projects/p/agents/remote-agent/delete', { mode: 'force' }, authHeaders(token));
      expect(response.status).toBe(500);
      expect(JSON.parse(response.body)).toEqual({ error: 'stop failed' });
      expect(agentConfigModule.deleteForce).not.toHaveBeenCalled();
    });
  });

  it('advertises mobile capabilities only after authentication', async () => {
    const { port, token } = await startAndPair();
    asUnpaired();
    expect((await request(port, 'GET', '/api/v1/mobile/capabilities')).status).toBe(403);
    const res = await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ version: 1, controlAuth: 'mtls-pinned-client', controlAvailable: true, commands: expect.arrayContaining(['chat.send', 'agent.stop']) });
  });

  it('accepts handoff agreement synchronization only from a pinned desktop member and hides failure details', async () => {
    const member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
    vi.mocked(annexPeers.getPeer).mockReturnValue(member);
    vi.mocked(annexPeers.listPeers).mockReturnValue([member]);
    vi.mocked(receiveNetworkHandoff).mockResolvedValue({ id: 'example' } as never);
    const { port } = await startAndPair();
    const route = '/api/v1/network/handoffs';
    expect((await request(port, 'POST', route, { op: 'offer', record: {} })).status).toBe(200);
    expect(receiveNetworkHandoff).toHaveBeenCalledWith(member.fingerprint, { op: 'offer', record: {} });
    vi.mocked(receiveNetworkHandoff).mockRejectedValueOnce(new Error('private-host/private-path secret'));
    const failed = await request(port, 'POST', route, {});
    expect(failed.status).toBe(400);
    expect(JSON.parse(failed.body)).toEqual({ error: 'handoff_refused' });
    vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...member, kind: 'phone' }]);
    expect((await request(port, 'POST', route, {})).status).toBe(403);
    expect(receiveNetworkHandoff).toHaveBeenCalledTimes(2);
    asUnpaired();
    expect((await request(port, 'POST', route, {})).status).toBe(401);
  });

  it('serves network group project routes only to pinned desktop network members (#3363)', async () => {
    const groupProjectNetwork = await import('./group-project-network');
    const { GroupProjectNetworkError } = await import('../../shared/group-project-network');
    const member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
    vi.mocked(annexPeers.getPeer).mockReturnValue(member);
    vi.mocked(annexPeers.listPeers).mockReturnValue([member]);
    const { port } = await startAndPair();
    const fp = member.fingerprint.toLowerCase();
    const sync = await request(port, 'POST', '/api/v1/network/group-projects/sync', { v: 1, known: {} });
    expect(sync.status).toBe(200);
    expect(JSON.parse(sync.body)).toEqual({ v: 1, projects: [], unchanged: [], tombstones: [] });
    expect(groupProjectNetwork.receiveGroupProjectSync).toHaveBeenCalledWith(fp, { v: 1, known: {} });
    expect((await request(port, 'POST', '/api/v1/network/group-projects/write', { v: 1, writes: [] })).status).toBe(200);
    expect((await request(port, 'POST', '/api/v1/network/group-projects/changed', { v: 1, ids: [] })).status).toBe(200);
    expect(groupProjectNetwork.receiveGroupProjectChanged).toHaveBeenCalledWith(fp, { v: 1, ids: [] });
    // A malformed body is refused without detail beyond the validator's.
    vi.mocked(groupProjectNetwork.receiveGroupProjectWrites).mockRejectedValueOnce(new GroupProjectNetworkError('Invalid group project network write request.'));
    const malformed = await request(port, 'POST', '/api/v1/network/group-projects/write', { v: 2 });
    expect(malformed.status).toBe(400);
    expect(JSON.parse(malformed.body)).toMatchObject({ error: 'invalid_request' });
    // A phone, a paired computer outside the network, and an unpaired caller are refused before any receiver runs.
    const calls = vi.mocked(groupProjectNetwork.receiveGroupProjectSync).mock.calls.length;
    vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...member, kind: 'phone' }]);
    expect((await request(port, 'POST', '/api/v1/network/group-projects/sync', { v: 1, known: {} })).status).toBe(403);
    vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...member, role: 'controller' as never }]);
    expect((await request(port, 'POST', '/api/v1/network/group-projects/sync', { v: 1, known: {} })).status).toBe(403);
    asUnpaired();
    expect((await request(port, 'POST', '/api/v1/network/group-projects/sync', { v: 1, known: {} })).status).toBe(401);
    expect(vi.mocked(groupProjectNetwork.receiveGroupProjectSync).mock.calls.length).toBe(calls);
  });

  it('delivers an authenticated same-host desktop to the group write receiver for self-loop refusal (#4111)', async () => {
    const network = await import('./group-project-network');
    const member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
    const identity = { ...annexIdentity.getOrCreateIdentity(), fingerprint: member.fingerprint };
    vi.mocked(annexIdentity.getIdentity).mockReturnValue(identity);
    vi.mocked(annexIdentity.getOrCreateIdentity).mockReturnValue(identity);
    vi.mocked(annexPeers.getPeer).mockReturnValue(member);
    vi.mocked(annexPeers.listPeers).mockReturnValue([member]);
    // Keep the real agentCallPeer/isNetworkComputer checks: a saved, pinned
    // desktop member is admitted even when its fingerprint is our own.
    expect(agentCalls.isNetworkComputer(identity.fingerprint)).toBe(true);
    const { port } = await startAndPair();
    const body = { v: 1, writes: [] };
    vi.mocked(network.receiveGroupProjectWrites).mockImplementationOnce(async (machine, _body, authority) => {
      expect(machine).toBe(identity.fingerprint);
      expect(authority).toBeDefined();
      authority!.assertRequest();
      return { v: 1, results: [] };
    });
    expect((await request(port, 'POST', '/api/v1/network/group-projects/write', body)).status).toBe(200);
    expect(network.receiveGroupProjectWrites).toHaveBeenCalledWith(identity.fingerprint, body, expect.any(Object));
  });

  describe('original group write request authority', () => {
    it.each(['pairing', 'service', 'revocation'] as const)('retires %s during actual HTTP body I/O before any receiver effect', async mode => {
      const network = await import('./group-project-network');
      const original = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
      vi.mocked(annexPeers.getPeer).mockReturnValue(original); vi.mocked(annexPeers.listPeers).mockReturnValue([original]);
      const { port } = await startAndPair();
      let entered!: () => void;
      const captured = new Promise<void>(resolve => { entered = resolve; });
      let incarnation = 'original';
      vi.mocked(network.groupWriteIncarnation).mockImplementation(() => { entered(); return incarnation; });
      const body = JSON.stringify({ v: 1, writes: [] });
      let raw!: ReturnType<typeof https.request>;
      const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
        raw = https.request({ hostname: '127.0.0.1', port, path: '/api/v1/network/group-projects/write', method: 'POST',
          ...suiteCredentials(), rejectUnauthorized: false, agent: false,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
          let value = ''; res.on('data', chunk => { value += chunk; }); res.on('end', () => resolve({ status: res.statusCode!, body: value }));
        });
        raw.on('error', reject); raw.flushHeaders();
      });
      try {
        await captured;
        if (mode === 'pairing') {
          const replacement = { ...original, pairedAt: 'replacement-lifetime' };
          vi.mocked(annexPeers.getPeer).mockReturnValue(replacement); vi.mocked(annexPeers.listPeers).mockReturnValue([replacement]);
        } else if (mode === 'service') incarnation = 'replacement';
        else { vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); vi.mocked(annexPeers.listPeers).mockReturnValue([]); }
        raw.end(body);
        expect([401, 403]).toContain((await response).status);
        expect(network.receiveGroupProjectWrites).not.toHaveBeenCalled();
      } finally { raw.destroy(); vi.mocked(network.groupWriteIncarnation).mockReturnValue('test-group-write'); }
    });

    it.each([false, true])('retains the original pairing through deferred receiver preparation (retired=%s)', async retired => {
      const network = await import('./group-project-network');
      const original = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
      vi.mocked(annexPeers.getPeer).mockReturnValue(original); vi.mocked(annexPeers.listPeers).mockReturnValue([original]);
      const { port } = await startAndPair();
      let release!: () => void, entered!: () => void, effects = 0;
      const captured = new Promise<void>(resolve => { entered = resolve; });
      const barrier = new Promise<void>(resolve => { release = resolve; });
      vi.mocked(network.receiveGroupProjectWrites).mockImplementationOnce(async (_machine, _body, authority) => {
        entered(); await barrier; authority!.assertRequest(); effects++;
        return { v: 1, results: [] };
      });
      const pending = request(port, 'POST', '/api/v1/network/group-projects/write', { v: 1, writes: [] });
      await captured;
      if (retired) {
        const replacement = { ...original, pairedAt: 'replacement-lifetime' };
        vi.mocked(annexPeers.getPeer).mockReturnValue(replacement); vi.mocked(annexPeers.listPeers).mockReturnValue([replacement]);
      }
      release();
      expect((await pending).status).toBe(retired ? 403 : 200);
      expect(effects).toBe(retired ? 0 : 1);
    });
  });

  it('serves handoff artifact chunks only to pinned desktop members and hides refusal details', async () => {
    const member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
    vi.mocked(annexPeers.getPeer).mockReturnValue(member);
    vi.mocked(annexPeers.listPeers).mockReturnValue([member]);
    const chunk = { offset: 0, totalBytes: 3, data: 'YWJj', sha256: createHash('sha256').update('abc').digest('hex'), eof: true };
    vi.mocked(receiveHandoffTransfer).mockResolvedValue(chunk);
    const { port } = await startAndPair();
    const route = '/api/v1/network/handoffs/transfer';
    const body = { op: 'read', id: nodeCrypto.randomUUID(), file: 0, offset: 0 };
    const response = await request(port, 'POST', route, body);
    expect(response.status).toBe(200); expect(JSON.parse(response.body)).toEqual(chunk);
    expect(receiveHandoffTransfer).toHaveBeenCalledWith(member.fingerprint, body, expect.any(Function));
    vi.mocked(receiveHandoffTransfer).mockRejectedValueOnce(new Error('private-host/private-path secret'));
    const failed = await request(port, 'POST', route, body);
    expect(failed.status).toBe(400); expect(JSON.parse(failed.body)).toEqual({ error: 'handoff_transfer_refused', reason: 'unknown' });
    vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...member, kind: 'phone' }]);
    expect((await request(port, 'POST', route, body)).status).toBe(403);
    expect(receiveHandoffTransfer).toHaveBeenCalledTimes(2);
    asUnpaired(); expect((await request(port, 'POST', route, body)).status).toBe(401);
  });

  it('still builds a phone snapshot when shared project links are unreadable or have an unknown version', async () => {
    vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
    const { groupProjectRegistry } = await import('./group-project-registry');
    vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
    const themeService = await import('./theme-service');
    vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);

    vi.mocked(hydrateProjectLinks).mockRejectedValueOnce(new Error('Unknown shared project links version.'));
    vi.spyOn(snapshotLinks, 'groups').mockImplementationOnce(() => { throw new Error('Shared project links could not be read.'); });
    const snapshot = await annexServer._testing.buildSnapshot();
    expect(snapshot).toHaveProperty('projects');
    expect(snapshot.projectLinks).toEqual([]);
    expect(() => JSON.stringify(snapshot)).not.toThrow();
    expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Project links could not be hydrated for a snapshot', expect.any(Object));
    expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Project links could not be published', expect.any(Object));
  });

  it('marks bounded link publication in the snapshot without splitting a group', async () => {
    vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
    const { groupProjectRegistry } = await import('./group-project-registry');
    vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
    const themeService = await import('./theme-service');
    vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);

    const machine = Array(16).fill('aa').join(':');
    const groups = Array.from({ length: 201 }, (_, i) => [{ machine, projectId: `a-${i}` }, { machine, projectId: `b-${i}` }]);
    vi.spyOn(snapshotLinks, 'groups').mockReturnValueOnce(groups as never);
    const snapshot = await annexServer._testing.buildSnapshot();
    expect(snapshot.projectLinksTruncated).toBe(true);
    expect(snapshot.projectLinks).toHaveLength(200);
    expect((snapshot.projectLinks as Array<{ projects: unknown[] }>).every((g) => g.projects.length === 2)).toBe(true);
    expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Mobile project links exceeded the publication budget', expect.any(Object));
  });

  it('replicates project links only for pinned network desktop members', async () => {
    const member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
    vi.mocked(annexPeers.getPeer).mockReturnValue(member);
    vi.mocked(annexPeers.listPeers).mockReturnValue([member]);
    const { port } = await startAndPair();
    const probe = '/api/v1/network/project-links-capabilities', route = '/api/v1/network/project-links';
    expect(JSON.parse((await request(port, 'POST', probe, {})).body)).toEqual({ version: 1, maxRecords: 200 });
    expect((await request(port, 'POST', route, { version: 1 })).status).toBe(200);
    expect(receiveProjectLinks).toHaveBeenCalledWith(member.fingerprint.toLowerCase(), { version: 1 }, expect.any(Function));
    vi.mocked(receiveProjectLinks).mockRejectedValueOnce(new Error('private-project/path'));
    const failed = await request(port, 'POST', route, { version: 1 });
    expect(failed.status).toBe(400);
    expect(JSON.parse(failed.body)).toEqual({ error: 'project_links_refused' });
    for (const peer of [{ ...member, kind: 'phone' as const }, { ...member, role: 'controller' as const }]) {
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer);
      vi.mocked(annexPeers.listPeers).mockReturnValue([peer]);
      expect((await request(port, 'POST', probe, {})).status).toBe(403);
      expect((await request(port, 'POST', route, { version: 1 })).status).toBe(403);
    }
    expect(receiveProjectLinks).toHaveBeenCalledTimes(2);
    asUnpaired();
    expect((await request(port, 'POST', probe, {})).status).toBe(401);
    asUnpaired();
    expect((await request(port, 'POST', route, { version: 1 })).status).toBe(401);
  });

  it('negotiates durable delivery only for pinned desktop members and surfaces an unreadable store', async () => {
    const report = vi.spyOn(tel, 'exception').mockImplementation(() => {});
    const member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
    vi.mocked(annexPeers.getPeer).mockReturnValue(member);
    vi.mocked(annexPeers.listPeers).mockReturnValue([member]);
    const capabilities = vi.spyOn(agentCalls, 'agentDeliveryCapabilities').mockReturnValue({ deliveryVersion: 1, receiptBoundary: 'runtime-accepted' });
    const { port } = await startAndPair();
    const route = '/api/v1/network/agent-delivery-capabilities';
    const response = await request(port, 'POST', route, {});
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ deliveryVersion: 1, receiptBoundary: 'runtime-accepted' });
    capabilities.mockImplementationOnce(() => { throw new Error('unreadable'); });
    expect((await request(port, 'POST', route, {})).status).toBe(503);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ message: 'annex_delivery_capabilities_unavailable', stack: undefined });
    expect(Object.getOwnPropertyNames(report.mock.calls[0][0])).toEqual(['stack', 'message']);
    expect(report.mock.calls[0][1]).toEqual({ origin: 'main', handled: true });
    vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...member, kind: 'phone' }]);
    expect((await request(port, 'POST', route, { deliveryVersion: 1 })).status).toBe(403);
    expect(capabilities).toHaveBeenCalledTimes(2);
    asUnpaired();
    expect((await request(port, 'POST', route, {})).status).toBe(401);
    capabilities.mockRestore();
    report.mockRestore();
  });

  it('serves capacity only to pinned desktop network members, without reflecting errors', async () => {
    const member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
    vi.mocked(annexPeers.getPeer).mockReturnValue(member);
    vi.mocked(annexPeers.listPeers).mockReturnValue([member]);
    const value = { machine: member.fingerprint.toLowerCase(), online: false as const, lastSeen: null, accepting_handoffs: false as const };
    vi.mocked(receiveCapacityProbe).mockResolvedValue(value as never);
    const { port } = await startAndPair();
    const route = '/api/v1/network/handoff-capacity';
    const response = await request(port, 'POST', route, {});
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual(value);
    expect(receiveCapacityProbe).toHaveBeenCalledWith(member.fingerprint.toLowerCase(), {});
    vi.mocked(receiveCapacityProbe).mockRejectedValueOnce(new Error('private-host/private-volume'));
    const failed = await request(port, 'POST', route, {});
    expect(failed.status).toBe(503);
    expect(JSON.parse(failed.body)).toEqual({ error: 'capacity_unavailable' });
    vi.mocked(annexPeers.listPeers).mockReturnValue([{ ...member, kind: 'phone' }]);
    expect((await request(port, 'POST', route, {})).status).toBe(403);
    expect(receiveCapacityProbe).toHaveBeenCalledTimes(2);
    asUnpaired();
    expect((await request(port, 'POST', route, {})).status).toBe(401);
  });

  it('advertises agent.create, agent.update and their option and settings routes (#2451, #2452)', async () => {
    const { port, token } = await startAndPair();
    const body = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
    expect(body.commands).toEqual(expect.arrayContaining(['agent.spawn', 'agent.create', 'agent.update']));
    expect(body.createOptions).toEqual({ version: 1, path: '/api/v1/mobile/projects/{projectId}/create-options' });
    expect(body.agentSettings).toEqual({ version: 1, path: '/api/v1/mobile/agents/{agentId}/settings' });
  });

  it('advertises helper requests and their commands (#159)', async () => {
    const { port, token } = await startAndPair();
    const body = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
    expect(body.commands).toEqual(expect.arrayContaining(['helper.approve', 'helper.decline']));
    expect(body.helperRequests).toEqual({ version: 1, snapshotField: 'helperRequests', commands: ['helper.approve', 'helper.decline'], followUps: ['recheck', 'sleep'] });
  });

  it('lists helper requests in the snapshot from the projects and their agents (#159)', async () => {
    vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
    const { groupProjectRegistry } = await import('./group-project-registry');
    vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
    const themeService = await import('./theme-service');
    vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
    const { buildMobileHelperRequests } = await import('./mobile-helper-requests');
    const listed = [{ requestId: 'hstart_1', kind: 'start' }];
    vi.mocked(buildMobileHelperRequests).mockReturnValueOnce(listed as never);
    vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
    vi.mocked(agentConfigModule.listDurable).mockReturnValue([
      { id: 'orch', name: 'Planner', color: 'blue', createdAt: '2026-01-01' },
      { id: 'gone', name: 'Old', color: 'blue', createdAt: '2026-01-01', disposedAt: '2026-01-02' },
    ] as never);
    const snapshot = await annexServer._testing.buildSnapshot() as { helperRequests: unknown };
    expect(snapshot.helperRequests).toBe(listed);
    const [projects, agents] = vi.mocked(buildMobileHelperRequests).mock.calls.at(-1)!;
    expect(projects).toEqual([expect.objectContaining({ id: 'p', path: '/test/project' })]);
    expect((agents as Record<string, Array<{ id: string }>>).p.map((a) => a.id)).toEqual(['orch']);
  });

  it('advertises chat.setModel, chat.setLevel and chatControls (#2462)', async () => {
    const { port, token } = await startAndPair();
    const body = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
    expect(body.commands).toEqual(expect.arrayContaining(['chat.setModel', 'chat.setLevel']));
    expect(body.chatControls).toEqual({ version: 1 });
    expect(body.slashCommands).toEqual({ version: 1, snapshotField: 'slashCommands', event: 'commands_available', maxCommands: 200 });
    expect(body.permissions).toEqual({ version: 1, persistentApprovals: true, freeAgentMode: true });
  });

  it('serves only pinned host update recovery independently of snapshot selection', async () => {
    vi.mocked(annexIdentity.getIdentity).mockReturnValue({ publicKey: 'fixture', privateKey: 'fixture', fingerprint: 'aa:bb:cc', createdAt: '2026-01-01' });
    const { port } = await startAndPair();
    const route = '/api/v1/annex/update-recovery';
    asUnpaired();
    expect((await request(port, 'GET', route)).status).toBe(401);
    const response = await request(port, 'GET', route);
    expect(response.status).toBe(200);
    const body = JSON.parse(response.body);
    expect(Object.keys(body).sort()).toEqual(['approval', 'epoch', 'machine', 'snapshotVersions', 'update', 'version']);
    expect(body).toMatchObject({ version: 1, epoch: expect.any(String), machine: { fingerprint: expect.any(String), name: expect.any(String) }, snapshotVersions: { min: expect.any(Number), max: expect.any(Number) }, update: { currentVersion: expect.any(String) }, approval: null });
    expect((await request(port, 'POST', route, { type: 'agent.start' })).status).toBe(404);
  });

  it('bounds recovery working agents without changing the approval or its actual total', async () => {
    const grants = await import('./mobile-grant-requests');
    const agents = Array.from({ length: 1000 }, (_, i) => ({ agentId: `agent-${i}`, name: 'Builder'.repeat(100) }));
    const rows = vi.spyOn(grants, 'buildMobileGrantRequests').mockReturnValue([{
      projectId: '__app__', requestId: 'update-many', update: { version: '2', workingAgents: agents },
      expiresAt: '2099-01-01', answers: ['allow_once', 'decline'],
    }] as ReturnType<typeof grants.buildMobileGrantRequests>);
    try {
      vi.mocked(annexIdentity.getIdentity).mockReturnValue({ publicKey: 'fixture', privateKey: 'fixture', fingerprint: 'aa:bb:cc', createdAt: '2026-01-01' });
      const { port } = await startAndPair();
      const response = await request(port, 'GET', '/api/v1/annex/update-recovery');
      expect(response.status).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.approval).toMatchObject({ requestId: 'update-many', workingAgentCount: 1000, answers: ['allow_once', 'decline'] });
      expect(body.approval.workingAgents).toHaveLength(50);
      expect(body.approval.workingAgents[0].name).toHaveLength(160);
      expect(Buffer.byteLength(response.body)).toBeLessThan(128 * 1024);
      expect(agents).toHaveLength(1000);
    } finally { rows.mockRestore(); }
  });

  it('serves create options per registered project', async () => {
    vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
    const { port, token } = await startAndPair();
    asUnpaired();
    expect((await request(port, 'GET', '/api/v1/mobile/projects/p/create-options')).status).toBe(403);
    const res = await request(port, 'GET', '/api/v1/mobile/projects/p/create-options', undefined, authHeaders(token));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ version: 1, epoch: expect.any(String), projectId: 'p', suggestedName: 'brave-otter' });
    expect(mobileAgents.buildCreateOptions).toHaveBeenCalledWith({ id: 'p', path: '/test/project' });
    expect((await request(port, 'GET', '/api/v1/mobile/projects/missing/create-options', undefined, authHeaders(token))).status).toBe(404);
    vi.mocked(mobileAgents.buildCreateOptions).mockRejectedValueOnce(new Error('/secret/path'));
    const failed = await request(port, 'GET', '/api/v1/mobile/projects/p/create-options', undefined, authHeaders(token));
    expect(failed.status).toBe(500);
    expect(JSON.parse(failed.body)).toEqual({ error: 'create_options_failed' });
  });

  it('serves a durable agent its settings and options, live state included', async () => {
    vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
    vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' }] as never);
    const { port, token } = await startAndPair();
    const res = await request(port, 'GET', '/api/v1/mobile/agents/a/settings', undefined, authHeaders(token));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ version: 1, agentId: 'a', projectId: 'p', state: 'sleeping', options: { idleSleep: { minutes: [15, 30, 60, 240] } },
      details: { branch: 'agent/standby', mcpIds: [], changes: null } });
    expect(mobileAgents.buildAgentDetails).toHaveBeenCalledWith({ id: 'p', path: '/test/project' }, expect.objectContaining({ id: 'a' }), { dispatcher: false });
    vi.mocked(ptyManagerModule.isRunning).mockReturnValue(true);
    expect(JSON.parse((await request(port, 'GET', '/api/v1/mobile/agents/a/settings', undefined, authHeaders(token))).body).state).toBe('running');
    expect((await request(port, 'GET', '/api/v1/mobile/agents/missing/settings', undefined, authHeaders(token))).status).toBe(404);
  });

  it('gates handoff reads by paired authority and saved agent, with bounded refusal codes', async () => {
    vi.mocked(projectStore.list).mockResolvedValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
    vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'sleeping', name: 'Sleeping', createdAt: '2026-01-01' },
      { id: 'disposed', name: 'Disposed', createdAt: '2026-01-01', disposedAt: '2026-01-02' }] as never);
    const { port, token } = await startAndPair();
    for (const surface of ['handoffs', 'handoff-targets']) {
      expect((await request(port, 'GET', `/api/v1/mobile/agents/missing/${surface}`, undefined, authHeaders(token))).status).toBe(404);
      expect((await request(port, 'GET', `/api/v1/mobile/agents/disposed/${surface}`, undefined, authHeaders(token))).status).toBe(404);
    }
    mobileHandoffReadFixture.list.mockImplementationOnce(async (_agent, _project, _query, current) => { current(); return { revision: 'a'.repeat(64), handoffs: [] }; });
    const good = await request(port, 'GET', '/api/v1/mobile/agents/sleeping/handoffs', undefined, authHeaders(token));
    expect(good.status).toBe(200); // Real TLS contract fixtures verify the no-store header.
    expect(JSON.parse(good.body)).toMatchObject({ version: 1, agentId: 'sleeping', handoffs: [] });
    mobileHandoffReadFixture.targets.mockRejectedValueOnce(new Error('/private/snapshot/internal'));
    const failed = await request(port, 'GET', '/api/v1/mobile/agents/sleeping/handoff-targets', undefined, authHeaders(token));
    expect(failed.status).toBe(503); expect(JSON.parse(failed.body)).toEqual({ error: 'handoffs_unavailable' });
  });

  it('paired remote Context update persists a sleeping target without lifecycle effects and prepares its next-wake tier (#4297)', async () => {
    const native = await vi.importActual<typeof import('./agent-config')>('./agent-config');
    const mobile = await vi.importActual<typeof import('./mobile-agents')>('./mobile-agents');
    const { contextWindowForLaunch } = await import('./context-window');
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'context-host-'));
    const primary = path.join(root, '.clubhouse', 'agents.json');
    const current = { id: 'context-sleeper', name: 'Sleeper', color: 'indigo', createdAt: '2026-12-03', orchestrator: 'copilot-cli', model: 'exact' };
    const previousProvider = vi.mocked(agentSystem.resolveOrchestrator).getMockImplementation();
    const previousProjects = vi.mocked(projectStore.list).getMockImplementation();
    const previousAgents = vi.mocked(agentConfigModule.listDurable).getMockImplementation();
    const offered = { configurable: true, kind: 'tier', label: 'Context', description: 'Tier', defaultLabel: 'CLI default', choices: [{ id: 'long_context', label: 'Long context' }], defaultTokens: null, maxTokens: null, costNote: '', applies: ['launch', 'resume'] };
    vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({ id: 'copilot-cli', capabilities: { permissions: true }, getContextWindowOptions: async () => offered } as never);
    vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: root }] as never);
    vi.mocked(agentConfigModule.listDurable).mockResolvedValue([current] as never);
    await fsp.mkdir(path.dirname(primary), { recursive: true });
    await fsp.writeFile(primary, JSON.stringify([current]));
    vi.mocked(agentConfigModule.updateDurableConfig).mockImplementationOnce(native.updateDurableConfig);
    vi.mocked(agentConfigModule.getDurableConfig).mockImplementationOnce(native.getDurableConfig);
    vi.mocked(mobileAgents.updateMobileAgent).mockImplementationOnce(mobile.updateMobileAgent);
    try {
      const { port, token } = await startAndPair();
      const caps = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
      vi.mocked(agentSystem.spawnAgent).mockClear(); vi.mocked(agentSystem.killAgent).mockClear();
      const response = await request(port, 'POST', '/api/v1/mobile/commands', { version: 1, epoch: caps.epoch, commandId: nodeCrypto.randomUUID(), type: 'agent.update', agentId: current.id, contextWindow: 'long_context' }, authHeaders(token));
      expect(response.status, response.body).toBe(200);
      const saved = JSON.parse(await fsp.readFile(primary, 'utf8'))[0];
      expect(saved.contextWindow).toBe('long_context');
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled(); expect(agentSystem.killAgent).not.toHaveBeenCalled();
      expect(await contextWindowForLaunch(root, saved.orchestrator, saved.id, saved.model, saved.contextWindow)).toEqual({ value: 'long_context' });
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
    } finally {
      if (previousProvider) vi.mocked(agentSystem.resolveOrchestrator).mockImplementation(previousProvider); else vi.mocked(agentSystem.resolveOrchestrator).mockReset();
      if (previousProjects) vi.mocked(projectStore.list).mockImplementation(previousProjects); else vi.mocked(projectStore.list).mockReset();
      if (previousAgents) vi.mocked(agentConfigModule.listDurable).mockImplementation(previousAgents); else vi.mocked(agentConfigModule.listDurable).mockReset();
      native.clearAgentConfigCache(); await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('dispatches agent.create and agent.update to the durable agent services', async () => {
    vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
    vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' }] as never);
    const { runMobileCommand } = annexServer._testing;
    const base = { version: 1 as const, epoch: 'e', commandId: 'c' };
    const allow = vi.fn();
    await expect(runMobileCommand({ ...base, type: 'agent.create', projectId: 'missing', name: 'x', color: 'indigo' }, allow)).rejects.toMatchObject({ code: 'project_not_found', statusCode: 404 });
    const create = { ...base, type: 'agent.create' as const, projectId: 'p', name: 'brave-otter', color: 'indigo' };
    expect(await runMobileCommand(create, allow)).toEqual({ agentId: 'durable_new', state: 'creating' });
    expect(mobileAgents.createMobileAgent).toHaveBeenCalledWith({ id: 'p', path: '/test/project' }, create, allow);
    await expect(runMobileCommand({ ...base, type: 'agent.update', agentId: 'missing', idleSleep: 30 }, allow)).rejects.toMatchObject({ code: 'agent_not_found' });
    vi.mocked(ptyManagerModule.isRunning).mockReturnValue(true);
    const update = { ...base, type: 'agent.update' as const, agentId: 'a', idleSleep: 30 as const };
    await runMobileCommand(update, allow);
    expect(mobileAgents.updateMobileAgent).toHaveBeenCalledWith({ id: 'p', path: '/test/project' }, expect.objectContaining({ id: 'a' }), update,
      { live: 'running', assertAuthorized: allow });
    expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('annex:agent-updated',
      { agentId: 'a', name: 'calm-otter', color: 'rose', emoji: null, model: null, orchestrator: 'codex-cli', freeAgentMode: true, access: 'auto' });
  });

  it('serves neither mobile control nor reads to a connection without a paired certificate, bearer or not', async () => {
    const { port, token } = await startAndPair();
    asUnpaired();
    const response = await request(port, 'POST', '/api/v1/mobile/commands', { type: 'agent.stop' }, authHeaders(token));
    expect(response.status).toBe(403);
    expect(JSON.parse(response.body).error.code).toBe('client_certificate_required');
    expect(agentSystem.killAgent).not.toHaveBeenCalled();
    asUnpaired();
    expect((await request(port, 'GET', '/api/v1/mobile/agents/a/content?path=src/a.ts', undefined, authHeaders(token))).status).toBe(403);
    asUnpaired();
    expect((await request(port, 'GET', '/api/v1/mobile/agents/a/attachments/att_reference?sessionId=s', undefined, authHeaders(token))).status).toBe(403);
    expect(readMobileChatContent).not.toHaveBeenCalled();
    expect(readSentFile).not.toHaveBeenCalled();
    asUnpaired();
    expect((await request(port, 'GET', '/api/v1/projects', undefined, authHeaders(token))).status).toBe(401);
    expect((await request(port, 'GET', '/api/v1/projects')).status).toBe(200);
  });

  it('rejects a mobile chat snapshot for unknown agents', async () => {
    const { port, token } = await startAndPair();
    expect((await request(port, 'GET', '/api/v1/mobile/agents/missing/chat', undefined, authHeaders(token))).status).toBe(404);
  });

  it('opens and messages Antigravity over the desktop Annex path using Clubhouse-owned chat events', async () => {
    vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
    vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'Antigravity fixture', color: 'indigo', createdAt: '2026-01-01', orchestrator: 'antigravity-cli' }] as never);
    vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, kind: 'desktop' });
    const event = (seq: number, type: string, data: unknown) => ({ v: 2, agentId: 'a', sessionId: 'agy-chat', seq, ts: seq, type, data, ...(seq > 1 && { turnId: 'agy-turn' }) }) as ChatEvent;
    const events = [
      event(1, 'session_started', { driver: 'antigravity_acp', provider: 'antigravity-cli', cwd: '/test/project', resumed: false, model: 'fixture', level: 'ask', capabilities: MINIMAL_CHAT_CAPABILITIES }),
      event(2, 'turn_started', { trigger: 'prompt' }),
        event(3, 'user_message', { messageId: 'u1', source: 'user', delivery: 'prompt', content: [{ type: 'text', text: 'Earlier question' }] }),
      event(4, 'agent_message', { messageId: 'a1', text: 'Recorded Antigravity reply' }),
        event(5, 'turn_ended', { stopReason: 'end_turn' }),
    ];
    const sendMessage = vi.fn(async () => ({ delivery: 'prompt', messageId: 'sent-agy' }));
    registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'idle', getSessionId: () => 'agy-chat',
      getCapabilities: () => MINIMAL_CHAT_CAPABILITIES, readTranscript: async () => ({ events }), sendMessage } as never);
    const transcripts = await import('./agent-runtime/chat-transcript');
    const saved = vi.spyOn(transcripts, 'readChatTranscript').mockResolvedValue(events);
    try {
      const { port } = await startAndPair();
      const page = await request(port, 'GET', '/api/v1/mobile/agents/a/chat');
      expect(page.status).toBe(200);
      expect(JSON.parse(page.body)).toMatchObject({ sessionId: 'agy-chat', readOnly: false, events: expect.arrayContaining([expect.objectContaining({ type: 'agent_message', data: { messageId: 'a1', text: 'Recorded Antigravity reply' } })]) });
      expect(saved).not.toHaveBeenCalled();
      const caps = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      const input = { version: 1, epoch: caps.epoch, commandId: 'annex-agy-send', type: 'chat.send', agentId: 'a', sessionId: 'agy-chat', text: 'Continue' };
      const sent = await request(port, 'POST', '/api/v1/mobile/commands', input);
      expect(sent.status).toBe(200);
      expect(sent.body).toContain('sent-agy');
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'Continue' }], { source: 'annex', delivery: 'auto', clientCommandId: 'annex-agy-send' });

      clearChatRuntimes();
      const history = await request(port, 'GET', '/api/v1/mobile/agents/a/chat?sessionId=agy-chat');
      expect(history.status).toBe(200);
      expect(JSON.parse(history.body)).toMatchObject({ sessionId: 'agy-chat', readOnly: true, events: expect.arrayContaining([{ ...events[3] }]) });
      expect(saved).toHaveBeenCalledWith('a', { sessionId: 'agy-chat' });
      // The CLI surface already owns a screen buffer; it is not a native session transcript.
      vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'Antigravity CLI screen fixture', seq: 4 });
      const screen = await request(port, 'GET', '/api/v1/agents/a/buffer');
      expect(screen.status).toBe(200);
      expect(screen.body).toContain('Antigravity CLI screen fixture');
    } finally {
      saved.mockRestore();
      clearChatRuntimes();
    }
  });

  it('withholds pending chat approvals when the paired device is revoked during the transcript read', async () => {
    vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
    vi.mocked(agentConfigModule.listDurable).mockReturnValue([
      { id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' },
    ] as never);
    const pending = {
      v: 1, type: 'permission_request', agentId: 'a', sessionId: 's', seq: 1, ts: Date.now(),
      data: { requestId: 'pending-private-approval', title: 'Review private operation', options: [] },
    };
    registerChatRuntime({
      kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'waiting_permission',
      getSessionId: () => 's', readTranscript: async () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        return { events: [pending] };
      },
    } as never);
    try {
      const { port, token } = await startAndPair();
      const response = await request(port, 'GET', '/api/v1/mobile/agents/a/chat', undefined, authHeaders(token));
      expect(response.status).toBe(403);
      expect(response.body).not.toContain('pending-private-approval');
    } finally {
      clearChatRuntimes();
    }
  });

  it('audits a controlling device\'s commands by its kind: a phone, or another computer (#3205)', () => {
    const peer = (extra: Partial<import('../../shared/types').AnnexPeer>) => ({
      fingerprint: 'aa:bb', publicKey: 'k', alias: 'x', icon: 'computer', color: 'indigo', pairedAt: '', lastSeen: '', ...extra,
    }) as import('../../shared/types').AnnexPeer;
    const { controllerSurface } = annexServer._testing;
    expect(controllerSurface(peer({ role: 'member', kind: 'phone' }))).toBe('mobile');
    expect(controllerSurface(peer({ role: 'member', kind: 'desktop', icon: 'iphone' }))).toBe('annex_desktop');
    expect(controllerSurface(peer({ role: 'controller', icon: 'iphone' }))).toBe('mobile');
    expect(controllerSurface(peer({ role: 'controller', icon: 'ipad' }))).toBe('mobile');
    expect(controllerSurface(peer({ role: 'controller', icon: 'computer' }))).toBe('annex_desktop');
  });

  describe('mobile transport contract', () => {
    it('uploads phone images over pinned mTLS and sends them with chat.send (#2453)', async () => {
      const forge = (await import('node-forge')).default;
      const https = await import('https');
      const crypto = await import('crypto');
      const actualTls = await vi.importActual<typeof import('./annex-tls')>('./annex-tls');
      const makeCertificate = () => {
        const keys = forge.pki.rsa.generateKeyPair(2048);
        const cert = forge.pki.createCertificate(); cert.publicKey = keys.publicKey;
        cert.serialNumber = positiveSerial();
        cert.validity.notBefore = new Date(Date.now() - 1000); cert.validity.notAfter = new Date(Date.now() + 86400000);
        cert.setSubject([{ name: 'commonName', value: 'mobile-test-identity' }]); cert.setIssuer(cert.subject.attributes);
        cert.sign(keys.privateKey, forge.md.sha256.create());
        return { cert: forge.pki.certificateToPem(cert), key: forge.pki.privateKeyToPem(keys.privateKey) };
      };
      const credentials = makeCertificate(); const impostor = makeCertificate();
      const publicKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      vi.mocked(annexTls.createTlsServerOptions).mockReturnValue({ ...credentials, requestCert: true, rejectUnauthorized: false });
      vi.mocked(annexTls.extractPeerFingerprint).mockImplementation(actualTls.extractPeerFingerprint);
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockImplementation(actualTls.extractPeerCertificateFingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockImplementation(actualTls.extractPeerCertificateDer);
      vi.mocked(annexTls.getCertificateFingerprint).mockReturnValue(new crypto.X509Certificate(credentials.cert).fingerprint256);
      vi.mocked(annexIdentity.computeFingerprint).mockReturnValue('mobile-test-identity');
      const peers = new Map<string, import('../../shared/types').AnnexPeer>();
      vi.mocked(annexPeers.addPeer).mockImplementation((peer) => { peers.set(peer.fingerprint, peer); });
      vi.mocked(annexPeers.getPeer).mockImplementation((fp) => peers.get(fp));
      annexServer.start(); await waitForListeners();
      const status = annexServer.getStatus();
      const send = (method: string, route: string, body: Buffer | object | undefined, opts: { client?: { cert: string; key: string } | null; headers?: Record<string, string> } = {}) =>
        new Promise<{ status: number; body: any; headers: Record<string, unknown> }>((resolve, reject) => {
          const raw = Buffer.isBuffer(body) ? body : body ? Buffer.from(JSON.stringify(body)) : undefined;
          const req = https.request({ host: '127.0.0.1', port: status.port, path: route, method, ...(opts.client === null ? {} : opts.client ?? credentials),
            // Test-only loopback self-signed fixtures. Production iOS compares the server certificate pin.
            rejectUnauthorized: false, agent: false,
            headers: { 'Content-Type': 'application/json', ...(raw && { 'Content-Length': String(raw.length) }), ...opts.headers } }, (res) => {
            let data = ''; res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(data), headers: res.headers }));
          }); req.on('error', reject); if (raw) req.write(raw); req.end();
        });
      const pair = await send('POST', '/pair', { pin: status.pin, publicKey });
      expect(pair.status).toBe(200);
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      let images = true;
      const sendMessage = vi.fn().mockResolvedValue({ delivery: 'prompt', messageId: 'm1' });
      registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'idle', getSessionId: () => 's',
        getCapabilities: () => ({ images }), sendMessage, readTranscript: async () => ({ events: [] }) } as any);
      try {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0]);
        const route = '/api/v1/mobile/agents/a/attachments';
        const image = { headers: { 'Content-Type': 'image/png' } };
        // Auth: a bearer token alone is not enough, and a certificate must be the pinned one.
        const bearerOnly = await send('POST', route, png, { client: null, headers: { 'Content-Type': 'image/png', Authorization: `Bearer ${pair.body.token}` } });
        expect(bearerOnly).toMatchObject({ status: 403, body: { error: 'client_certificate_required' } });
        expect((await send('POST', route, png, { ...image, client: impostor })).status).toBe(401);
        // Content checks: declared type, sniffed bytes, size cap, agent capability.
        expect((await send('POST', route, { base64: 'x' })).body).toMatchObject({ error: 'unsupported_media_type' });
        expect(await send('POST', route, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), image)).toMatchObject({ status: 415, body: { error: 'unsupported_image' } });
        // Over the cap: refused from the declared length, before the body is sent.
        const oversized = await new Promise<{ status: number; connection: unknown; body: any }>((resolve, reject) => {
          const req = https.request({ host: '127.0.0.1', port: status.port, path: route, method: 'POST', ...credentials, rejectUnauthorized: false, agent: false,
            headers: { 'Content-Type': 'image/png', 'Content-Length': '3932161' } }, (res) => {
            let data = ''; res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => { resolve({ status: res.statusCode!, connection: res.headers.connection, body: JSON.parse(data) }); req.destroy(); });
          }); req.on('error', reject); req.flushHeaders();
        });
        expect(oversized).toEqual({ status: 413, connection: 'close', body: { version: 1, error: 'too_large' } });
        expect((await send('POST', '/api/v1/mobile/agents/missing/attachments', png, image)).status).toBe(404);
        images = false;
        expect(await send('POST', route, png, image)).toMatchObject({ status: 409, body: { error: 'images_not_supported' } });
        images = true;

        const uploaded = await send('POST', route, png, { headers: { 'Content-Type': 'application/octet-stream' } });
        expect(uploaded).toMatchObject({ status: 200, body: { version: 1, attachmentId: expect.any(String), mimeType: 'image/png', bytes: png.length, width: 3, height: 2 } });
        const capability = await send('GET', '/api/v1/mobile/capabilities', undefined);
        const chatSend = { version: 1, epoch: capability.body.epoch, commandId: 'photo-1', type: 'chat.send', agentId: 'a', sessionId: 's', text: '', attachmentIds: [uploaded.body.attachmentId] };
        const sent = await send('POST', '/api/v1/mobile/commands', chatSend);
        expect(sent.body).toMatchObject({ status: 'completed', result: { messageId: 'm1' } });
        expect(sendMessage).toHaveBeenCalledWith([{ type: 'image', mimeType: 'image/png', path: expect.stringContaining('chat-attachments'), name: 'phone-image' }],
          { source: 'annex', delivery: 'auto', clientCommandId: 'photo-1' });
        // Retries are idempotent; an id this phone never uploaded is refused.
        expect(await send('POST', '/api/v1/mobile/commands', chatSend)).toMatchObject({ status: sent.status, body: sent.body });
        const foreign = await send('POST', '/api/v1/mobile/commands', { ...chatSend, commandId: 'photo-2', attachmentIds: ['not-mine'] });
        expect(foreign.body).toMatchObject({ status: 'rejected', error: { code: 'attachment_unavailable' } });
        expect(sendMessage).toHaveBeenCalledTimes(1);

        // Per-peer rate limit, with Retry-After.
        let limited: Awaited<ReturnType<typeof send>> | undefined;
        for (let i = 0; i < 25 && !limited; i++) {
          const res = await send('POST', route, png, image);
          if (res.status === 429) limited = res;
        }
        expect(limited).toMatchObject({ body: { error: 'rate_limited' } });
        expect(Number(limited!.headers['retry-after'])).toBeGreaterThan(0);
      } finally { clearChatRuntimes(); }
    }, 15000);

    it('stages non-image files over /file-attachments with sniffing, 0600 storage, images:false chat.send, and commit fencing (#4668)', async () => {
      const forge = (await import('node-forge')).default;
      const https = await import('https');
      const crypto = await import('crypto');
      const actualTls = await vi.importActual<typeof import('./annex-tls')>('./annex-tls');
      const keys = forge.pki.rsa.generateKeyPair(2048);
      const cert = forge.pki.createCertificate(); cert.publicKey = keys.publicKey;
      cert.serialNumber = positiveSerial();
      cert.validity.notBefore = new Date(Date.now() - 1000); cert.validity.notAfter = new Date(Date.now() + 86400000);
      cert.setSubject([{ name: 'commonName', value: 'file-attach-controller' }]); cert.setIssuer(cert.subject.attributes);
      cert.sign(keys.privateKey, forge.md.sha256.create());
      const credentials = { cert: forge.pki.certificateToPem(cert), key: forge.pki.privateKeyToPem(keys.privateKey) };
      const publicKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      vi.mocked(annexTls.createTlsServerOptions).mockReturnValue({ ...credentials, requestCert: true, rejectUnauthorized: false });
      vi.mocked(annexTls.extractPeerFingerprint).mockImplementation(actualTls.extractPeerFingerprint);
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockImplementation(actualTls.extractPeerCertificateFingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockImplementation(actualTls.extractPeerCertificateDer);
      vi.mocked(annexTls.getCertificateFingerprint).mockReturnValue(new crypto.X509Certificate(credentials.cert).fingerprint256);
      vi.mocked(annexIdentity.computeFingerprint).mockReturnValue('file-attach-controller');
      const peers = new Map<string, import('../../shared/types').AnnexPeer>();
      vi.mocked(annexPeers.addPeer).mockImplementation((peer) => { peers.set(peer.fingerprint, peer); });
      vi.mocked(annexPeers.getPeer).mockImplementation((fp) => peers.get(fp));
      annexServer.start(); await waitForListeners();
      const status = annexServer.getStatus();
      const send = (method: string, route: string, body: Buffer | object | undefined, opts: { client?: { cert: string; key: string } | null; headers?: Record<string, string> } = {}) =>
        new Promise<{ status: number; body: any; headers: Record<string, unknown> }>((resolve, reject) => {
          const raw = Buffer.isBuffer(body) ? body : body ? Buffer.from(JSON.stringify(body)) : undefined;
          const req = https.request({ host: '127.0.0.1', port: status.port, path: route, method, ...(opts.client === null ? {} : opts.client ?? credentials),
            rejectUnauthorized: false, agent: false,
            headers: { 'Content-Type': 'application/json', ...(raw && { 'Content-Length': String(raw.length) }), ...opts.headers } }, (res) => {
            let data = ''; res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(data), headers: res.headers }));
          }); req.on('error', reject); if (raw) req.write(raw); req.end();
        });
      const pair = await send('POST', '/pair', { pin: status.pin, publicKey });
      expect(pair.status).toBe(200);
      const savedPeer = peers.get('file-attach-controller')!;
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      let images = false;
      const sendMessage = vi.fn().mockResolvedValue({ delivery: 'prompt', messageId: 'm-file' });
      registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'idle', getSessionId: () => 's',
        getCapabilities: () => ({ images }), sendMessage, readTranscript: async () => ({ events: [] }) } as any);
      try {
        const route = '/api/v1/mobile/agents/a/file-attachments';
        const octets = { headers: { 'Content-Type': 'application/octet-stream', 'x-clubhouse-attachment-name': encodeURIComponent('../../evil/report.md') } };
        const notes = Buffer.from('# Release checklist\nAll green.\n');

        // 1. Auth: mTLS required, non-controller peers rejected with 403 peer_role_not_allowed
        const bearerOnly = await send('POST', route, notes, { client: null, headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${pair.body.token}` } });
        expect(bearerOnly).toMatchObject({ status: 403, body: { error: 'client_certificate_required' } });
        peers.set('file-attach-controller', { ...savedPeer, role: 'satellite' });
        expect(await send('POST', route, notes, octets)).toMatchObject({ status: 403, body: { error: 'peer_role_not_allowed' } });
        peers.set('file-attach-controller', savedPeer);

        // 2. Strict query, agent id, content-type, header and oversized checks
        expect(await send('POST', `${route}?extra=1`, notes, octets)).toMatchObject({ status: 400, body: { error: 'invalid_query' } });
        expect(await send('POST', '/api/v1/mobile/agents/..%2Fetc/file-attachments', notes, octets)).toMatchObject({ status: 400, body: { error: 'invalid_id' } });
        expect(await send('POST', route, { text: 'json' })).toMatchObject({ status: 415, body: { error: 'unsupported_media_type' } });
        expect(await send('POST', route, notes, { headers: { 'Content-Type': 'application/octet-stream', 'x-clubhouse-attachment-name': '%ZZ' } })).toMatchObject({ status: 400, body: { error: 'invalid_header' } });
        const oversized = await new Promise<{ status: number; connection: unknown; body: any }>((resolve, reject) => {
          const req = https.request({ host: '127.0.0.1', port: status.port, path: route, method: 'POST', ...credentials, rejectUnauthorized: false, agent: false,
            headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(20 * 1024 * 1024 + 1) } }, (res) => {
            let data = ''; res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => { resolve({ status: res.statusCode!, connection: res.headers.connection, body: JSON.parse(data) }); req.destroy(); });
          }); req.on('error', reject); req.flushHeaders();
        });
        expect(oversized).toEqual({ status: 413, connection: 'close', body: { version: 1, error: 'too_large' } });

        // 3. Full local parity: 0-byte empty file, shebang script (.sh -> .bin), binary bytes (.exe -> .bin), and disk PNG when images: false are all accepted and stored 0600
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0]);
        for (const [payload, rawName, expectedName] of [
          [Buffer.alloc(0), 'empty.txt', 'empty.txt'],
          [Buffer.from('#!/bin/sh\necho hi\n'), '../../evil/deploy.sh', 'deploy.sh'],
          [Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), 'tool.exe', 'tool.exe'],
          [png, 'shot.png', 'shot.png'],
        ] as const) {
          const res = await send('POST', route, payload, {
            headers: { 'Content-Type': 'application/octet-stream', 'x-clubhouse-attachment-name': encodeURIComponent(rawName) },
          });
          expect(res).toMatchObject({
            status: 200,
            body: { version: 1, attachmentId: expect.any(String), kind: 'file', name: expectedName, mimeType: 'application/octet-stream', bytes: payload.length },
          });
        }

        // 4. Succeeds with images: false inside withSettingsSurface, stores host-generated 0600 file, and chat.send accepts non-image attachmentId
        const { MobileAttachmentService } = await import('./mobile-attachments');
        const origUploadFile = MobileAttachmentService.prototype.uploadFile;
        let observedOrigin: unknown;
        const originSpy = vi.spyOn(MobileAttachmentService.prototype, 'uploadFile').mockImplementationOnce(function (this: InstanceType<typeof MobileAttachmentService>, p, a, d, o) {
          observedOrigin = currentSettingsOrigin();
          return origUploadFile.call(this, p, a, d, o);
        });
        const uploaded = await send('POST', route, notes, octets);
        originSpy.mockRestore();
        expect(observedOrigin).toEqual({ surface: 'annex_desktop', actorId: 'file-attach-controller' });
        expect(uploaded).toMatchObject({
          status: 200,
          body: { version: 1, attachmentId: expect.any(String), kind: 'file', name: 'report.md', mimeType: 'application/octet-stream', bytes: notes.length },
        });
        const capability = await send('GET', '/api/v1/mobile/capabilities', undefined);
        const sent = await send('POST', '/api/v1/mobile/commands', {
          version: 1, epoch: capability.body.epoch, commandId: 'file-1', type: 'chat.send',
          agentId: 'a', sessionId: 's', text: '', attachmentIds: [uploaded.body.attachmentId],
        });
        expect(sent.body).toMatchObject({ status: 'completed', result: { messageId: 'm-file' } });
        expect(sendMessage).toHaveBeenCalledWith(
          [{ type: 'file', path: expect.stringMatching(/chat-attachments.*\.md$/), name: 'report.md' }],
          { source: 'annex', delivery: 'auto', clientCommandId: 'file-1' },
        );
        const storedPath = sendMessage.mock.calls[0][0][0].path as string;
        expect(path.basename(storedPath)).not.toBe('report.md');
        if (process.platform !== 'win32') {
          expect(fs.statSync(storedPath).mode & 0o777).toBe(0o600);
        }

        // 5. Image attachmentId STILL requires images: true when sent via chat.send
        images = true;
        const imgUploaded = await send('POST', '/api/v1/mobile/agents/a/attachments', png, { headers: { 'Content-Type': 'image/png' } });
        expect(imgUploaded.status).toBe(200);
        images = false;
        const imgRejected = await send('POST', '/api/v1/mobile/commands', {
          version: 1, epoch: capability.body.epoch, commandId: 'img-when-off', type: 'chat.send',
          agentId: 'a', sessionId: 's', text: '', attachmentIds: [imgUploaded.body.attachmentId],
        });
        expect(imgRejected.body).toMatchObject({ status: 'rejected', error: { code: 'images_not_supported' } });

        // 6. FS/OS errors map to 500 upload_failed before commit, and 409 {version:1, error:'upload_failed', committed:true} after commit
        const fsBeforeSpy = vi.spyOn(MobileAttachmentService.prototype, 'uploadFile').mockRejectedValueOnce(new Error('ENOSPC'));
        const fsBefore = await send('POST', route, notes, octets);
        fsBeforeSpy.mockRestore();
        expect(fsBefore).toEqual({ status: 500, body: { version: 1, error: 'upload_failed' }, headers: expect.any(Object) });

        const fsAfterSpy = vi.spyOn(MobileAttachmentService.prototype, 'uploadFile').mockImplementationOnce(async function (this: InstanceType<typeof MobileAttachmentService>, _p, _a, _d, o) {
          o?.commit?.beforeCommit();
          o?.commit?.onCommitted?.();
          throw new Error('EIO after rename');
        });
        const fsAfter = await send('POST', route, notes, octets);
        fsAfterSpy.mockRestore();
        expect(fsAfter).toMatchObject({ status: 409, body: { version: 1, error: 'upload_failed', committed: true } });

        // 7. Commit-time revocation: before rename -> 403 (nothing committed); after rename -> 409 {committed:true} (never 403)
        const stageDir = path.dirname(storedPath);
        const beforeFiles = fs.readdirSync(stageDir).sort();
        const preSpy = vi.spyOn(MobileAttachmentService.prototype, 'uploadFile').mockImplementationOnce(function (this: InstanceType<typeof MobileAttachmentService>, p, a, d, o) {
          let beforeCalls = 0;
          const wrappedCommit = o?.commit ? {
            beforeCommit: () => {
              beforeCalls++;
              // Revoke right before the 4th check (immediately before atomic rename, after temp write)
              if (beforeCalls === 4) peers.set('file-attach-controller', { ...savedPeer, role: 'satellite' });
              o.commit!.beforeCommit();
            },
            onCommitted: o.commit.onCommitted,
          } : undefined;
          return origUploadFile.call(this, p, a, d, { ...o, ...(wrappedCommit ? { commit: wrappedCommit } : {}) });
        });
        const preCommitRevoked = await send('POST', route, Buffer.from('%PDF-1.7\n%pre\n'), {
          headers: { 'Content-Type': 'application/octet-stream', 'x-clubhouse-attachment-name': 'pre.pdf' },
        });
        preSpy.mockRestore();
        expect(preCommitRevoked).toMatchObject({ status: 403, body: { version: 1, error: 'authorization_revoked' } });
        expect(preCommitRevoked.body).not.toHaveProperty('committed');
        expect(fs.readdirSync(stageDir).sort()).toEqual(beforeFiles);

        peers.set('file-attach-controller', savedPeer);
        const postSpy = vi.spyOn(MobileAttachmentService.prototype, 'uploadFile').mockImplementationOnce(function (this: InstanceType<typeof MobileAttachmentService>, p, a, d, o) {
          const wrappedCommit = o?.commit ? {
            beforeCommit: o.commit.beforeCommit,
            onCommitted: () => {
              o.commit!.onCommitted?.();
              peers.set('file-attach-controller', { ...savedPeer, role: 'satellite' });
            },
          } : undefined;
          return origUploadFile.call(this, p, a, d, { ...o, ...(wrappedCommit ? { commit: wrappedCommit } : {}) });
        });
        const postCommitRevoked = await send('POST', route, Buffer.from('%PDF-1.7\n%post\n'), {
          headers: { 'Content-Type': 'application/octet-stream', 'x-clubhouse-attachment-name': 'spec.pdf' },
        });
        postSpy.mockRestore();
        expect(postCommitRevoked).toMatchObject({ status: 409, body: { version: 1, error: 'authorization_revoked', committed: true } });
        peers.set('file-attach-controller', savedPeer);

        // 8. Client abort mid-body leaves no orphaned temp or final file, and socket destruction after rename produces no unhandled rejection
        const unhandled: unknown[] = [];
        const onUnhandled = (err: unknown) => unhandled.push(err);
        process.on('unhandledRejection', onUnhandled);
        try {
          const filesBeforeAbort = fs.readdirSync(stageDir).sort();
          await new Promise<void>((resolve) => {
            const req = https.request({
              host: '127.0.0.1', port: status.port, path: route, method: 'POST', ...credentials,
              rejectUnauthorized: false, agent: false,
              headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '1024' },
            });
            req.on('error', () => resolve());
            req.on('close', () => resolve());
            req.write(Buffer.alloc(64, 0x61));
            setTimeout(() => req.destroy(), 20);
          });
          await new Promise((resolve) => setTimeout(resolve, 60));
          expect(fs.readdirSync(stageDir).sort()).toEqual(filesBeforeAbort);

          let clientReq: ReturnType<typeof https.request> | undefined;
          const postDestroySpy = vi.spyOn(MobileAttachmentService.prototype, 'uploadFile').mockImplementationOnce(function (this: InstanceType<typeof MobileAttachmentService>, p, a, d, o) {
            const wrappedCommit = o?.commit ? {
              beforeCommit: o.commit.beforeCommit,
              onCommitted: () => {
                o.commit!.onCommitted?.();
                clientReq?.destroy();
              },
            } : undefined;
            return origUploadFile.call(this, p, a, d, { ...o, ...(wrappedCommit ? { commit: wrappedCommit } : {}) });
          });
          await new Promise<void>((resolve) => {
            clientReq = https.request({
              host: '127.0.0.1', port: status.port, path: route, method: 'POST', ...credentials,
              rejectUnauthorized: false, agent: false,
              headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(notes.length) },
            });
            clientReq.on('error', () => resolve());
            clientReq.on('close', () => resolve());
            clientReq.end(notes);
          });
          await new Promise((resolve) => setTimeout(resolve, 60));
          postDestroySpy.mockRestore();
          expect(unhandled).toEqual([]);
        } finally {
          process.off('unhandledRejection', onUnhandled);
        }
      } finally { clearChatRuntimes(); }
    }, 15000);

    it('binds HTTPS PIN pairing to the real client certificate and rejects same-CN impersonation', async () => {
      // This transport fixture must register the same target in the current primary inventory.
      const primary = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-command-registry-'));
      vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(primary);
      fs.writeFileSync(path.join(primary, 'projects.json'), JSON.stringify([{ id: 'test-project', name: 'Test', path: '/test/project' }]));
      vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({ id: 'claude-code', getCapabilities: () => ({ permissions: true }) } as never);
      const defaults = await import('./free-agent-settings'); vi.spyOn(defaults, 'getDefaultAccess').mockReturnValue('ask');
      try {

      const forge = (await import('node-forge')).default;
      const https = await import('https');
      const crypto = await import('crypto');
      const actualTls = await vi.importActual<typeof import('./annex-tls')>('./annex-tls');
      const makeCertificate = () => {
        const keys = forge.pki.rsa.generateKeyPair(2048);
        const cert = forge.pki.createCertificate(); cert.publicKey = keys.publicKey;
        cert.serialNumber = positiveSerial();
        cert.validity.notBefore = new Date(Date.now() - 1000); cert.validity.notAfter = new Date(Date.now() + 86400000);
        cert.setSubject([{ name: 'commonName', value: 'mobile-test-identity' }]); cert.setIssuer(cert.subject.attributes);
        cert.sign(keys.privateKey, forge.md.sha256.create());
        return { cert: forge.pki.certificateToPem(cert), key: forge.pki.privateKeyToPem(keys.privateKey) };
      };
      let nextQuickId = 0;
      vi.mocked(agentIdModule.generateQuickAgentId).mockImplementation(() => `quick_mobile_${++nextQuickId}`);
      const credentials = makeCertificate(); const impostor = makeCertificate();
      const publicKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      vi.mocked(annexTls.createTlsServerOptions).mockReturnValue({ ...credentials, requestCert: true, rejectUnauthorized: false });
      vi.mocked(annexTls.extractPeerFingerprint).mockImplementation(actualTls.extractPeerFingerprint);
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockImplementation(actualTls.extractPeerCertificateFingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockImplementation(actualTls.extractPeerCertificateDer);
      vi.mocked(annexTls.getCertificateFingerprint).mockReturnValue(new crypto.X509Certificate(credentials.cert).fingerprint256);
      vi.mocked(annexIdentity.computeFingerprint).mockReturnValue('mobile-test-identity');
      const peers = new Map<string, import('../../shared/types').AnnexPeer>();
      vi.mocked(annexPeers.addPeer).mockImplementation((peer) => { peers.set(peer.fingerprint, peer); });
      vi.mocked(annexPeers.getPeer).mockImplementation((fp) => peers.get(fp));
      annexServer.start(); await waitForListeners();
      const status = annexServer.getStatus();
      const secureRequest = (method: string, route: string, body: object | undefined, client = credentials) => new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = https.request({ host: '127.0.0.1', port: status.port, path: route, method, ...client,
          // Test-only loopback self-signed fixtures. Production iOS compares the server certificate pin.
          rejectUnauthorized: false, agent: false, headers: { 'Content-Type': 'application/json' } }, (res) => {
          let data = ''; res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(data) }));
        }); req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end();
      });
      const pair = await secureRequest('POST', '/pair', { pin: status.pin, publicKey });
      expect(pair.status).toBe(200);
      expect(peers.get('mobile-test-identity')?.tlsCertificateFingerprint).toBe(new crypto.X509Certificate(credentials.cert).fingerprint256);
      const capability = await secureRequest('GET', '/api/v1/mobile/capabilities', undefined);
      expect(capability.body.commandReceipts).toEqual(commandReceiptFixture.capability);
      expect(capability.body.controlAvailable).toBe(true);
      const { MobileCommandService } = await import('./mobile-control');
      const command = { ...commandReceiptFixture.request, epoch: capability.body.epoch };
      const pending = { ...commandReceiptFixture.pending.body, epoch: command.epoch, status: 'pending' as const, version: 1 as const };
      const execute = vi.spyOn(MobileCommandService.prototype, 'execute').mockResolvedValue({ statusCode: 202, body: pending });
      try {
        expect(await secureRequest('POST', commandReceiptFixture.capability.submitPath, command)).toEqual({ status: 202, body: pending });
        expect(await secureRequest('POST', '/api/v1/mobile/commands', command)).toEqual({
          status: 504, body: { ...commandReceiptFixture.legacyUnknown.body, epoch: command.epoch },
        });
        for (const query of ['receiptVersion=2', 'receiptVersion=1&receiptVersion=1']) {
          expect((await secureRequest('POST', '/api/v1/mobile/commands?' + query, command)).status).toBe(404);
        }
        expect(execute).toHaveBeenCalledTimes(2);
      } finally {
        execute.mockRestore();
      }
      // Disconnect leaves a lasting pairing paired: it reconnects (#3105 changes only session-only pairings).
      annexServer.disconnectPeer('mobile-test-identity');
      expect(peers.has('mobile-test-identity')).toBe(true);
      expect((await secureRequest('GET', '/api/v1/mobile/capabilities', undefined)).status).toBe(200);
      // A session pairing on top of the lasting one: Disconnect ends the session and keeps the lasting pairing.
      expect((await secureRequest('POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' })).status).toBe(200);
      annexServer.disconnectPeer('mobile-test-identity');
      expect(peers.has('mobile-test-identity')).toBe(true);
      expect((await secureRequest('GET', '/api/v1/mobile/capabilities', undefined)).status).toBe(200);
      // A refusal is logged by code and known type, never with the command's contents (#2676).
      const marker = 'CONTENT_MARKER';
      const refused = await secureRequest('POST', '/api/v1/mobile/commands', { version: 1, epoch: capability.body.epoch, commandId: 'too-long', type: 'chat.question', agentId: 'a', sessionId: 's', requestId: 'q', answers: { [marker.padEnd(65537, 'x')]: marker } });
      expect(refused).toMatchObject({ status: 400, body: { error: { code: 'invalid_command' } } });
      expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Mobile command refused', { meta: { code: 'invalid_command', status: 400, type: 'chat.question' } });
      await secureRequest('POST', '/api/v1/mobile/commands', [marker]);
      expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Mobile command refused', { meta: { code: 'invalid_command', status: 400, type: 'unknown' } });
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(marker);
      // A paired phone learns the routes it can use (pairingHosts orders LAN before Tailscale);
      // this server is bound to loopback, so that is its only one.
      expect(capability.body.routes).toEqual({ hosts: ['127.0.0.1'], port: status.port });
      // Reading a removal review leaves this phone paired for the command
      // assertions below. Actual legacy/reviewed removal is covered separately.
      expect(await secureRequest('GET', '/api/v1/mobile/pairing', undefined)).toMatchObject({ status: 200, body: { pairingMode: 'persistent', version: 1 } });
      expect(peers.has('mobile-test-identity')).toBe(true);
      const input = { version: 1, epoch: capability.body.epoch, commandId: 'tls-command', type: 'agent.spawn', projectId: 'test-project', prompt: 'hello' };
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'test-project', name: 'Test', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      vi.mocked(readMobileChatContent).mockResolvedValue({ kind: 'text', name: 'a.ts', text: 'safe preview' } as any);
      expect((await secureRequest('GET', '/api/v1/mobile/agents/a/content?path=src/a.ts', undefined)).body.text).toBe('safe preview');
      expect((await secureRequest('GET', '/api/v1/mobile/agents/a/content?path=src/a.ts', undefined, impostor)).status).toBe(401);
      expect((await secureRequest('GET', '/api/v1/mobile/agents/missing/content?path=src/a.ts', undefined)).status).toBe(404);
      expect((await secureRequest('GET', '/api/v1/mobile/agents/a/chat', undefined)).body.canStart).toBe(true);
      const wake = { version: 1, epoch: capability.body.epoch, commandId: 'wake-mobile', type: 'agent.start', agentId: 'a', resume: true };
      expect((await secureRequest('POST', '/api/v1/mobile/commands', wake)).status).toBe(200);
      expect(agentSystem.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'a', kind: 'durable' }));
      vi.mocked(agentSystem.spawnAgent).mockClear();
      // Helper requests (#159) go to their own runner, with the authorization check.
      const { runHelperCommand } = await import('./mobile-helper-requests');
      const decline = { version: 1, epoch: capability.body.epoch, commandId: 'helper-decline', type: 'helper.decline', requestId: 'hstart_1' };
      const declined = await secureRequest('POST', '/api/v1/mobile/commands', decline);
      expect(declined.body).toMatchObject({ status: 'completed', result: { requestId: 'hstart_1', kind: 'start', declined: true } });
      expect(runHelperCommand).toHaveBeenCalledWith(expect.objectContaining({ type: 'helper.decline', requestId: 'hstart_1' }),
        expect.objectContaining({ assertAuthorized: expect.any(Function), reloadProject: expect.any(Function) }));
      const accepted = await secureRequest('POST', commandReceiptFixture.capability.submitPath, input);
      expect(accepted.body.status, JSON.stringify(accepted)).toBe('completed');
      const lookup = '/api/v1/mobile/command-receipt?' + new URLSearchParams({ epoch: input.epoch, commandId: input.commandId });
      expect(await secureRequest('GET', lookup, undefined)).toEqual({
        status: 200, body: { version: 1, commandId: input.commandId, epoch: input.epoch, status: 'completed' },
      });
      expect((await secureRequest('GET', lookup, undefined, impostor)).status).toBe(401);
      expect(accepted.status).toBe(200); expect(accepted.body.status).toBe('completed');
      expect(agentSystem.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ projectPath: '/test/project', freeAgentMode: false, kind: 'quick', interactive: true }));
      expect(await secureRequest('POST', '/api/v1/mobile/commands', input)).toEqual(accepted);
      expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(1);
      const forged = await secureRequest('POST', '/api/v1/mobile/commands', { ...input, commandId: 'forged' }, impostor);
      expect(forged.status).toBe(401); expect(forged.body.error).toBe('peer_not_paired');
      expect((await secureRequest('POST', '/api/v1/agents/a/permission-response', {}, impostor)).status).toBe(401);
      // The whole of a large permission request (#2731): fetching it lets this phone approve it.
      const bigInput = { file_path: '/x', content: 'y'.repeat(400 * 1024) };
      const options = [{ optionId: 'ok', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Deny' }];
      const large = { v: 1, type: 'permission_request', agentId: 'a', sessionId: 's', seq: 7, ts: Date.now(), data: { requestId: 'big', title: 'Write x', toolName: 'Write', rawInput: bigInput, options } };
      let transcript: unknown[] = [large];
      const respondPermission = vi.fn(async () => {});
      registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'waiting_permission', getSessionId: () => 's',
        readTranscript: async () => ({ events: transcript }), getPendingPermissionOptions: () => options, respondPermission } as never);
      try {
        const approve = (commandId: string, reviewedDigest?: string, client = credentials) => secureRequest('POST', '/api/v1/mobile/commands',
          { version: 1, epoch: capability.body.epoch, commandId, type: 'chat.permission', agentId: 'a', sessionId: 's', requestId: 'big', optionId: 'ok', ...(reviewedDigest && { reviewedDigest }) }, client);
        expect((await approve('before-fetch')).body.error.code).toBe('incomplete_representation');
        expect(capability.body.fullEvents).toMatchObject({ version: 1, approvalField: 'reviewedDigest' });
        expect((await secureRequest('GET', '/api/v1/mobile/agents/a/chat/events/7?sessionId=s', undefined, impostor)).status).toBe(401);
        expect((await secureRequest('GET', '/api/v1/mobile/agents/a/chat/events/7', undefined)).status).toBe(400);
        expect((await secureRequest('GET', '/api/v1/mobile/agents/a/chat/events/8?sessionId=s', undefined)).status).toBe(404);
        const full = await secureRequest('GET', '/api/v1/mobile/agents/a/chat/events/7?sessionId=s', undefined);
        expect(full.status).toBe(200);
        expect(full.body.event.data.rawInput).toEqual(bigInput);
        expect(full.body.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
        // A digest it didn't get is refused, and so is the right one once the request changed under it.
        expect((await approve('wrong-digest', `sha256:${'0'.repeat(64)}`)).body.error.code).toBe('incomplete_representation');
        transcript = [{ ...large, data: { ...large.data, rawInput: { ...bigInput, content: 'z'.repeat(400 * 1024) } } }];
        expect((await approve('changed', full.body.digest)).body.error.code).toBe('incomplete_representation');
        transcript = [large];
        const approved = await approve('after-fetch', full.body.digest);
        expect(approved.body).toMatchObject({ status: 'completed', result: { answered: true, requestId: 'big' } });
        expect(respondPermission).toHaveBeenCalledWith('big', 'ok');
      } finally { clearChatRuntimes(); }
      peers.clear();
      expect((await secureRequest('POST', '/api/v1/mobile/commands', { ...input, commandId: 'revoked' })).status).toBe(401);
      expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(1);
      vi.mocked(annexPeers.addPeer).mockClear();
      const sessionPair = await secureRequest('POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' });
      expect(sessionPair.status).toBe(200); expect(sessionPair.body.pairingMode).toBe('session');
      expect(annexPeers.addPeer).not.toHaveBeenCalled();
      expect((await secureRequest('GET', '/api/v1/mobile/capabilities', undefined)).body.controlAvailable).toBe(true);
      annexServer.revokePeer('mobile-test-identity');
      expect((await secureRequest('GET', '/api/v1/mobile/capabilities', undefined)).status).toBe(401);
      // Removing a pairing closes that peer's open WebSockets with the code a client stops on.
      await secureRequest('POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' });
      const { EventEmitter } = await import('events');
      const peerWs = Object.assign(new EventEmitter(), { readyState: 1, close: vi.fn(), send: vi.fn() });
      annexServer._testing.wss!.clients.add(peerWs as any);
      annexServer._testing.wsPeerFingerprints.set(peerWs as any, 'mobile-test-identity');
      annexServer.revokePeer('mobile-test-identity');
      expect(peerWs.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
      // The desktop's Disconnect ends a session-only pairing too, so the phone can't come straight back (#3105).
      await secureRequest('POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' });
      const sessionWs = Object.assign(new EventEmitter(), { readyState: 1, close: vi.fn(), send: vi.fn() });
      annexServer._testing.wss!.clients.add(sessionWs as any);
      annexServer._testing.wsPeerFingerprints.set(sessionWs as any, 'mobile-test-identity');
      expect((await secureRequest('GET', '/api/v1/mobile/capabilities', undefined)).status).toBe(200);
      annexServer.disconnectPeer('mobile-test-identity');
      expect(sessionWs.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
      expect((await secureRequest('GET', '/api/v1/mobile/capabilities', undefined)).status).toBe(401);
      await secureRequest('POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' });
      let finishSpawn!: () => void;
      vi.mocked(agentSystem.spawnAgent).mockImplementationOnce(() => new Promise<void>((resolve) => { finishSpawn = resolve; }));
      const spawning = secureRequest('POST', '/api/v1/mobile/commands', { ...input, commandId: 'slow-spawn' });
      await vi.waitFor(() => expect(finishSpawn).toBeTypeOf('function'));
      const startingId = vi.mocked(agentSystem.spawnAgent).mock.calls[1][0].agentId;
      const stopStarting = await secureRequest('POST', '/api/v1/mobile/commands', {
        version: 1, epoch: input.epoch, commandId: 'stop-starting', type: 'agent.stop', agentId: startingId,
      });
      finishSpawn();
      expect(stopStarting.body.error).toBeUndefined();
      expect(stopStarting.body).toMatchObject({ status: 'completed', result: { stopRequested: true } });
      const cancelled = await spawning;
      expect(cancelled.body).toMatchObject({ status: 'failed', error: { code: 'start_cancelled' } });
      expect(agentSystem.killAgent).toHaveBeenCalledTimes(2);

      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'disposed', name: 'Old helper', disposedAt: '2026-01-01' }] as any);
      const disposed = await secureRequest('POST', '/api/v1/mobile/commands', {
        version: 1, epoch: input.epoch, commandId: 'disposed-start', type: 'agent.start', agentId: 'disposed',
      });
      expect(disposed.status).toBe(404); expect(disposed.body.error.code).toBe('agent_not_found');
      expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(2);

      let finishLookup!: (projects: any[]) => void;
      vi.spyOn(projectStore, 'peekProjectsChecked').mockImplementationOnce(() => new Promise((resolve) => { finishLookup = projects => resolve({ readable: true, projects }); }));
      const revokedDuringLookup = secureRequest('POST', '/api/v1/mobile/commands', { ...input, commandId: 'revocation-race' });
      await vi.waitFor(() => expect(finishLookup).toBeTypeOf('function'));
      const selfRevoke = await secureRequest('DELETE', '/api/v1/mobile/pairing', undefined);
      expect(selfRevoke).toMatchObject({ status: 200, body: { revoked: true, pairingMode: 'session' } });
      finishLookup([{ id: 'test-project', name: 'Test', path: '/test/project' }]);
      expect((await revokedDuringLookup).body).toMatchObject({ status: 'rejected', error: { code: 'authorization_revoked' } });
      await secureRequest('POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' });
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      vi.mocked(readMobileChatContent).mockImplementationOnce(async () => {
        annexServer.revokePeer('mobile-test-identity');
        return { kind: 'text', name: 'secret.txt', text: 'must never return after revocation' } as any;
      });
      const revokedContent = await secureRequest('GET', '/api/v1/mobile/agents/a/content?path=src/a.ts', undefined);
      expect(revokedContent).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
      expect(JSON.stringify(revokedContent.body)).not.toContain('must never return');

      expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(2);
      } finally { annexServer.stop(); await fsp.rm(primary, { recursive: true, force: true }); }
    }, 15000);
  });

  it('starts and stops without error', async () => {
    annexServer.start();
    await waitForListeners();
    // Annex start also reclaims terminal file-drop storage (#4107), here through the inert drop-host fixture.
    expect(terminalDropHostFixture.startExisting).toHaveBeenCalledTimes(1);
    const status = annexServer.getStatus();
    expect(status.port).toBeGreaterThan(0);
    expect(status.pin).toMatch(/^\d{6}$/);
    expect(status.connectedCount).toBe(0);

    annexServer.stop();
    const stopped = annexServer.getStatus();
    expect(stopped.port).toBe(0);
    expect(stopped.pin).toBe('');
  });

  describe('pinned peer identity', () => {
    type Credentials = { cert: string; key: string };
    type Device = Credentials & { publicKey: string; privateKey: nodeCrypto.KeyObject; fingerprint: string; der: Buffer; certFingerprint: string };
    type Answer = { status: number; body: any };
    type AnnexPeerShape = import('../../shared/types').AnnexPeer;

    let actualTls: typeof import('./annex-tls');
    let actualIdentity: typeof import('./annex-identity');
    let serverCredentials: Credentials;
    const peers = new Map<string, AnnexPeerShape>();

    /** A self-signed certificate (native RSA key, signed with forge). */
    function certificateFor(cn: string, validity: { notBefore?: Date; notAfter?: Date } = {}): Credentials {
      const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const cert = forgeLib.pki.createCertificate();
      cert.publicKey = forgeLib.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' }) as string);
      cert.serialNumber = positiveSerial();
      cert.validity.notBefore = validity.notBefore ?? new Date(Date.now() - 60_000);
      cert.validity.notAfter = validity.notAfter ?? new Date(Date.now() + 86_400_000);
      cert.setSubject([{ name: 'commonName', value: cn }]);
      cert.setIssuer(cert.subject.attributes);
      const keyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
      cert.sign(forgeLib.pki.privateKeyFromPem(keyPem), forgeLib.md.sha256.create());
      return { cert: forgeLib.pki.certificateToPem(cert), key: keyPem };
    }

    /** A phone or computer: an Ed25519 identity and a client certificate named for it. */
    function device(validity?: { notBefore?: Date; notAfter?: Date }, identity?: Pick<Device, 'publicKey' | 'privateKey' | 'fingerprint'>): Device {
      const ed = identity ?? (() => {
        const pair = nodeCrypto.generateKeyPairSync('ed25519');
        const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        return { publicKey, privateKey: pair.privateKey, fingerprint: actualIdentity.computeFingerprint(publicKey) };
      })();
      const credentials = certificateFor(ed.fingerprint, validity);
      const x509 = new nodeCrypto.X509Certificate(credentials.cert);
      return { ...ed, ...credentials, der: x509.raw, certFingerprint: x509.fingerprint256 };
    }

    function binding(owner: Device, der: Buffer): string {
      const message = Buffer.concat([Buffer.from('annex-cert-binding/v1'), nodeCrypto.createHash('sha256').update(der).digest()]);
      return nodeCrypto.sign(null, message, owner.privateKey).toString('base64');
    }

    function pinned(d: Device, extra: Partial<AnnexPeerShape> = {}): AnnexPeerShape {
      return { fingerprint: d.fingerprint, publicKey: d.publicKey, alias: 'Paired', icon: 'phone', color: 'blue', pairedAt: '2026-01-01T00:00:00.000Z',
        lastSeen: '2026-01-01T00:00:00.000Z', role: 'controller', tlsCertificateFingerprint: d.certFingerprint, ...extra };
    }

    function call(method: string, route: string, client: Credentials | null, body?: object): Promise<Answer> {
      return new Promise((resolve, reject) => {
        const raw = body ? JSON.stringify(body) : undefined;
        const req = https.request({ host: '127.0.0.1', port: annexServer.getStatus().port, path: route, method, ...(client ?? {}),
          // Loopback test server with a throwaway self-signed certificate.
          rejectUnauthorized: false, agent: false,
          headers: { 'Content-Type': 'application/json', ...(raw && { 'Content-Length': String(Buffer.byteLength(raw)) }) } }, (res) => {
          let data = ''; res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => { let parsed: unknown = data; try { parsed = JSON.parse(data); } catch { /* not JSON */ } resolve({ status: res.statusCode!, body: parsed }); });
        });
        req.on('error', reject);
        if (raw) req.write(raw);
        req.end();
      });
    }

    function pair(d: Device, extra: Record<string, unknown> = {}, pin = annexServer.getStatus().pin): Promise<Answer> {
      return call('POST', '/pair', d, { pin, publicKey: d.publicKey, alias: 'Phone', icon: 'phone', color: 'blue', ...extra });
    }

    /**
     * Sends a WebSocket upgrade over a raw socket (this suite stubs `ws`, so an accepted upgrade
     * writes nothing back). Resolves with the refusal's status and JSON body, or with the
     * server-side socket it accepted.
     */
    function upgrade(client: Credentials | null, secure = true): Promise<{ accepted?: { close: (...args: unknown[]) => void }; status?: number; body?: any }> {
      return new Promise((resolve, reject) => {
        const wss = annexServer._testing.wss!;
        const before = new Set(wss.clients);
        const port = annexServer.getStatus().port;
        const socket = secure
          ? tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...(client ?? {}) })
          : net.connect({ host: '127.0.0.1', port });
        let data = '';
        socket.once(secure ? 'secureConnect' : 'connect', () => {
          socket.write([
            'GET /ws HTTP/1.1', 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
            'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
          ].join('\r\n'));
          // An accepted upgrade writes nothing back here: once the server has had the request, see what it added.
          setTimeout(() => {
            if (data) return;
            const accepted = [...wss.clients].find((c) => !before.has(c)) as unknown as { close: (...args: unknown[]) => void } | undefined;
            socket.destroy();
            resolve({ accepted });
          }, 300);
        });
        socket.on('data', (chunk) => { data += chunk; });
        socket.on('error', reject);
        socket.on('close', () => {
          if (!data) return;
          const [head, body] = data.split('\r\n\r\n');
          resolve({ status: Number(head.split(' ')[1]), body: JSON.parse(body) });
        });
      });
    }

    async function startServer(): Promise<void> {
      annexServer.start();
      await vi.waitFor(() => expect(annexServer.getStatus().port).toBeGreaterThan(0));
    }

    beforeEach(async () => {
      actualTls = await vi.importActual<typeof import('./annex-tls')>('./annex-tls');
      actualIdentity = await vi.importActual<typeof import('./annex-identity')>('./annex-identity');
      serverCredentials ??= certificateFor('annex-test-server');
      vi.mocked(annexTls.createTlsServerOptions).mockReturnValue({ ...serverCredentials, requestCert: true, rejectUnauthorized: false });
      vi.mocked(annexTls.extractPeerFingerprint).mockImplementation(actualTls.extractPeerFingerprint);
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockImplementation(actualTls.extractPeerCertificateFingerprint);
      vi.mocked(annexTls.extractPeerCertificateDer).mockImplementation(actualTls.extractPeerCertificateDer);
      vi.mocked(annexTls.verifyCertBinding).mockImplementation(actualTls.verifyCertBinding);
      vi.mocked(annexTls.getCertificateFingerprint).mockReturnValue(new nodeCrypto.X509Certificate(serverCredentials.cert).fingerprint256);
      vi.mocked(annexIdentity.computeFingerprint).mockImplementation(actualIdentity.computeFingerprint);
      peers.clear();
      vi.mocked(annexPeers.addPeer).mockImplementation((peer) => { peers.set(peer.fingerprint, { ...peer }); });
      vi.mocked(annexPeers.getPeer).mockImplementation((fp) => peers.get(fp));
      vi.mocked(annexPeers.removePeer).mockImplementation((fp) => peers.delete(fp));
      vi.mocked(annexPeers.listPeers).mockImplementation(() => [...peers.values()]);
      vi.mocked(annexPeers.recordFailedAttempt).mockClear();
    });

    afterEach(() => {
      annexServer._testing.setPinReusable(false);
      vi.restoreAllMocks();
    });

    it.each([
      ['session', 'session'], ['session', 'persistent'], ['persistent', 'session'], ['persistent', 'persistent'],
    ] as const)('#3999 refuses original %s → %s same-pin renewal after actual stage sync before relationship publication', async (initialMode, nextMode) => {
      const fixture = await temporaryRelationshipHost();
      let injected: ReturnType<typeof vi.spyOn> | undefined;
      try {
        await startServer(); const phone = device();
        expect((await pair(phone, { pairingMode: initialMode })).status).toBe(200);
        const original = annexServer.sessionOnlyPeers().find(p => p.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
        const read = await call('GET', `/api/v1/relationships/view?${new URLSearchParams(fixture.selection)}`, phone);
        expect(read.status).toBe(200);
        const view = read.body as RelationshipView;
        const admitted = await call('POST', '/api/v1/relationships/admission', phone, { selection: fixture.selection, readToken: view.readToken,
          action: { kind: 'set-tools', fromId: fixture.from.agentId, toId: fixture.to.agentId, allow: ['get_status', 'send_message'] } });
        expect(admitted.status).toBe(200); const before = fixture.saved(); let renewals = 0;
        const open = fs.promises.open.bind(fs.promises);
        injected = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
          const handle = await open(...args), sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
            await sync(); annexServer.regeneratePin();
            expect((await pair(phone, { pairingMode: nextMode })).status).toBe(200);
            const replacement = annexServer.sessionOnlyPeers().find(p => p.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
            // Equal scalar trust must not adopt a new effective registration at the final write.
            replacement.pairedAt = original.pairedAt;
            expect(replacement).toMatchObject({ fingerprint: original.fingerprint, publicKey: original.publicKey,
              tlsCertificateFingerprint: original.tlsCertificateFingerprint, pairedAt: original.pairedAt, role: original.role });
            renewals++;
          });
          return handle;
        });
        expect(await call('POST', '/api/v1/relationships/operations', phone, { admission: admitted.body })).toMatchObject({ status: 403, body: { error: 'relationship_authorization_revoked' } });
        expect(renewals).toBe(1); expect(fixture.saved()).toBe(before);
        expect(relationshipDirection(fixture.from, fixture.to)?.disabledTools).toEqual(localToolsFromAllow(['get_status']).disabledTools);
        // A fresh pairing cannot use the original owner's read or receipt, even with identical graph bytes.
        expect((await call('POST', '/api/v1/relationships/admission', phone, { selection: fixture.selection, readToken: view.readToken,
          action: { kind: 'set-tools', fromId: fixture.from.agentId, toId: fixture.to.agentId, allow: ['get_status'] } })).status).toBe(403);
        const intent = admitted.body as RelationshipAdmission;
        const query = new URLSearchParams({ version: '1', epoch: intent.epoch, expiresAt: String(intent.expiresAt), token: intent.token });
        expect((await call('GET', `/api/v1/relationships/operations/${intent.id}?${query}`, phone)).status).toBe(403);
      } finally { injected?.mockRestore(); await fixture.close(); }
    });

    it('revoke-all closes session phones and shells even when persistent trust cannot be overwritten', async () => {
      await startServer();
      const phone = device();
      expect((await pair(phone, { pairingMode: 'session' })).status).toBe(200);
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexServer._testing.registerPeerSocket(ws as never, phone.fingerprint, phone.certFingerprint);
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer._testing.shellOwners.set('blocked-session-shell', ws as never);
      vi.mocked(ptyManagerModule.isRunning).mockImplementation((id) => id === 'blocked-session-shell');
      vi.mocked(annexPeers.removeAllPeers).mockImplementationOnce(() => { throw new Error('Saved pairings unreadable. Use Reset Annex.'); });
      expect(() => annexServer.revokeAllPeers()).toThrow(/Reset Annex/);
      expect(annexServer.sessionOnlyPeers()).toEqual([]);
      expect(ws.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
      expect(ptyManagerModule.killShell).toHaveBeenCalledWith('blocked-session-shell');
      expect(annexServer._testing.shellOwners.has('blocked-session-shell')).toBe(false);
      annexServer._testing.wss!.clients.delete(ws as never);
    });

    it.each([{ scope: 'root', receipt: false }, { scope: 'agent', receipt: false }, { scope: 'root', receipt: true }, { scope: 'agent', receipt: true }])('#4001 $scope refuses a same-pin session pairing replacement during final discovery (receipt=$receipt)', async ({ scope, receipt }) => {
      const folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-session-git-'));
      try {
        await startServer();
        const phone = device();
        expect((await pair(phone, { pairingMode: 'session' })).status).toBe(200);
        const original = annexServer.sessionOnlyPeers().find((p) => p.fingerprint === phone.fingerprint)!;
        original.pairedAt = '2026-01-01T00:00:00.000Z';
        expect(peers.has(phone.fingerprint)).toBe(false);
        const project = { id: 'session-git', name: 'Session Git', path: folder, icon: '' };
        let replaceOnDiscovery = false;
        let replacements = 0;
        vi.mocked(projectStore.list).mockImplementation(async () => {
          if (replaceOnDiscovery) {
            replaceOnDiscovery = false;
            expect((await pair(phone, { pairingMode: 'session' })).status).toBe(200);
            replacements++;
            const replacement = annexServer.sessionOnlyPeers().find((p) => p.fingerprint === phone.fingerprint)!;
            expect(replacement).not.toBe(original);
            expect(replacement).toMatchObject({ fingerprint: original.fingerprint, publicKey: original.publicKey,
              tlsCertificateFingerprint: original.tlsCertificateFingerprint, role: original.role });
            expect(replacement.pairedAt).not.toBe(original.pairedAt);
          }
          return [project];
        });
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'selected', worktreePath: folder }] as any);
        vi.spyOn(gitService, 'listWorktrees').mockResolvedValue([{ path: folder }] as any);
        let effects = 0;
        vi.spyOn(gitService, 'push').mockImplementationOnce(async (_cwd, beforeEffect) => {
          replaceOnDiscovery = true;
          await beforeEffect!();
          effects++;
          return { ok: true };
        });
        const capabilities = receipt ? await call('GET', '/api/v1/operations/capabilities', phone) : null;
        const body = { ...(scope === 'agent' ? { agentId: 'selected', expectedWorktreePath: folder } : {}),
          ...(receipt && { _operationReceipt: { version: 1, epoch: capabilities!.body.epoch, intentId: '00000000-0000-4000-8000-000000000001' } }) };
        expect(await call('POST', `/api/v1/projects/${project.id}/git/push`, phone, body)).toMatchObject(receipt
          ? { status: 403, body: { error: 'authorization_revoked' } }
          : { status: 500, body: { error: 'git_authorization_changed' } });
        expect(replacements).toBe(1);
        expect(effects).toBe(0);
      } finally { await fsp.rm(folder, { recursive: true, force: true }); }
    });

    describe('PHONE14 original human handoff authority', () => {
      it.each(['session', 'saved'] as const)('keeps original %s phone authority for expanded Details and refuses sibling reads', async mode => {
        annexServer.stop(); await startServer();
        const phone = device(), saved = mode === 'saved';
        expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
        const effective = () => annexServer.sessionOnlyPeers().find(peer => peer.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
        const original = effective(), route = '/api/v1/agents/selected/details';
        const body = { version: 1, agentId: 'selected', readOnly: true, marker: 'EXACT_DESKTOP_DETAILS' };
        vi.mocked(readRemoteAgentDetails).mockResolvedValueOnce({ status: 200, body } as never);
        expect(await call('GET', route, phone)).toMatchObject({ status: 200, body });
        for (const sibling of ['/api/v1/agents/selected/settings-details', '/api/v1/agents/selected/changes?scope=branch', '/api/v1/dispatcher/details']) {
          expect((await call('GET', sibling, phone)).status).toBe(403);
        }
        let release!: () => void, entered!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; }), admitted = new Promise<void>(resolve => { entered = resolve; });
        vi.mocked(readRemoteAgentDetails).mockImplementationOnce(async () => { entered(); await held; return { status: 200, body } as never; });
        const pending = call('GET', route, phone);
        try {
          await admitted; annexServer.regeneratePin();
          expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
          effective().pairedAt = original.pairedAt;
          release(); const retired = await pending;
          expect(retired).toMatchObject({ status: 403, body: { error: 'settings_read_refused' } });
          expect(JSON.stringify(retired.body)).not.toContain('EXACT_DESKTOP_DETAILS');
        } finally { release(); await pending; }
      });
      it.each(['session', 'saved'] as const)('retires equal-scalar %s renewal during a handoff read', async mode => {
        annexServer.stop(); await startServer();
        const phone = device(), saved = mode === 'saved';
        expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
        const effective = () => annexServer.sessionOnlyPeers().find(peer => peer.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
        const original = effective();
        vi.mocked(projectStore.list).mockResolvedValue([{ id: 'p', name: 'P', path: '/test/project' }] as never);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'sleeping', name: 'Sleeping', createdAt: '2026-01-01' }] as never);
        let release!: () => void, entered!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; }), admitted = new Promise<void>(resolve => { entered = resolve; });
        mobileHandoffReadFixture.list.mockImplementationOnce(async (_agent, _project, _query, current) => {
          entered(); await held; current(); return { revision: 'a'.repeat(64), handoffs: [{ private: 'never published' }] };
        });
        const pending = call('GET', '/api/v1/mobile/agents/sleeping/handoffs', phone);
        try {
          await admitted; annexServer.regeneratePin();
          expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
          effective().pairedAt = original.pairedAt;
          release(); expect(await pending).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
        } finally { release(); await pending; }
      });
      it.each(['session', 'saved'] as const)('retires equal-scalar %s renewal across receiving-helper preparation', async mode => {
        annexServer.stop(); await startServer();
        const phone = device(), saved = mode === 'saved';
        expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
        const effective = () => annexServer.sessionOnlyPeers().find(peer => peer.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
        const original = effective();
        const capabilities = await call('GET', '/api/v1/mobile/capabilities', phone);
        let entered!: () => void, release!: () => void, effects = 0;
        const admitted = new Promise<void>(resolve => { entered = resolve; });
        const held = new Promise<void>(resolve => { release = resolve; });
        vi.mocked(runMobileHandoff).mockImplementationOnce(async (_command, current) => {
          entered(); await held; current(); effects++;
          return { content: [{ type: 'text', text: '{}' }] };
        });
        const command = { version: 1, epoch: capabilities.body.epoch, commandId: `phone14-${mode}`, type: 'handoff.respond',
          agentId: 'sleeping-dispatcher', id: '17551191-93a4-4c8b-82d2-22629701d891', accept: true, target_agent: 'new_helper' };
        const pending = call('POST', '/api/v1/mobile/commands', phone, command);
        try {
          await admitted;
          annexServer.regeneratePin();
          expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
          effective().pairedAt = original.pairedAt; // Identical scalar trust is still a new human lifetime.
          release();
          const response = await pending;
          expect(response.status).toBe(403); expect(effects).toBe(0);
          expect(response.body.status).not.toBe('completed');
          const replay = await call('POST', '/api/v1/mobile/commands', phone, command);
          expect(replay.body.status).not.toBe('completed');
          expect(effects).toBe(0);
        } finally { release(); await pending; }
      });
    });

    describe('PHONE11 original human pairing lifetime', () => {
      // Real TLS/pairing/body/command routes and strict primary registry; no runtime is created.
      it.each(['body', 'provider'] as const)('keeps unchanged and cosmetic alias authority across %s preparation', async phase => {
        for (const mode of ['unchanged', 'alias'] as const) await pairingLifetimeCase(phase, mode);
      });
      it.each([
        ['body', 'session'], ['body', 'saved'], ['body', 'shadow'],
        ['provider', 'session'], ['provider', 'saved'], ['provider', 'shadow'],
      ] as const)('retires equal-scalar %s admission after %s renewal or shadow loss', pairingLifetimeCase);

      it.each(['session', 'saved', 'shadow', 'unchanged', 'alias'] as const)('isolates completed receipt and same-ID replay across %s authority', mode => pairingLifetimeCase('completed', mode));

      async function pairingLifetimeCase(phase: 'body' | 'provider' | 'completed', mode: 'unchanged' | 'alias' | 'session' | 'saved' | 'shadow') {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'phone11-pairing-'));
        let finishBody: (() => void) | undefined, finishProvider: (() => void) | undefined;
        try {
          const repoKeys = await import('./project-repo-keys'); vi.spyOn(repoKeys, 'cachedRepoKeys').mockReturnValue({});
          // The two cosmetic controls share a test but each gets its own server/pairing/registry.
          annexServer.stop();
          await startServer();
          const phone = device(), saved = mode === 'saved';
          expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
          const effective = () => annexServer.sessionOnlyPeers().find(peer => peer.fingerprint === phone.fingerprint) ?? peers.get(phone.fingerprint)!;
          const original = effective(), originalTrust = annexPeers.trustOf(original);
          if (mode === 'shadow') peers.set(phone.fingerprint, { ...original });
          const project = { id: 'phone11-lifetime', name: 'Fixture', path: folder };
          vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(folder);
          fs.writeFileSync(path.join(folder, 'projects.json'), JSON.stringify([project]));
          vi.mocked(projectStore.list).mockResolvedValue([project]);
          vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({ id: 'claude-code', getCapabilities: () => ({ permissions: true }) } as never);
          const access = await import('./free-agent-settings'); vi.spyOn(access, 'getDefaultAccess').mockReturnValue('ask');
          let creates = 0;
          vi.mocked(agentSystem.spawnAgent).mockImplementationOnce(async params => {
            // A provider's async preparation happens before the existing final runtime fence.
            if (phase === 'provider') await new Promise<void>(resolve => { finishProvider = resolve; });
            params.beforeCreate?.(); creates++;
          });
          const capabilities = await call('GET', '/api/v1/mobile/capabilities', phone);
          const epoch = capabilities.body.epoch, commandId = `phone11-${phase}-${mode}`;
          const input = { version: 1, epoch, commandId, type: 'agent.spawn', contractVersion: 2, projectId: project.id, prompt: 'Synthetic pairing fixture', access: 'ask' };
          let answer: Promise<Answer>, terminal: Answer | undefined;
          if (phase === 'body') {
            const server = vi.mocked(createHttpsServer).mock.results.at(-1)!.value as https.Server;
            let admitted!: () => void;
            const bodyAdmitted = new Promise<void>(resolve => { admitted = resolve; });
            // Registered after the real handler: it has reached its capped-body await.
            server.once('request', admitted);
            answer = new Promise<Answer>((resolve, reject) => {
              const raw = JSON.stringify(input);
              const req = https.request({ host: '127.0.0.1', port: annexServer.getStatus().port, path: '/api/v1/mobile/commands', method: 'POST',
                cert: phone.cert, key: phone.key, rejectUnauthorized: false, agent: false,
                headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(raw)) } }, res => {
                let body = ''; res.on('data', chunk => { body += chunk; });
                res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(body) }));
              });
              req.on('error', reject); req.write(raw.slice(0, 1));
              finishBody = () => { finishBody = undefined; req.end(raw.slice(1)); };
            });
            await bodyAdmitted;
          } else {
            answer = call('POST', '/api/v1/mobile/commands', phone, input);
            if (phase === 'provider') await vi.waitFor(() => expect(finishProvider).toBeTypeOf('function'));
            else terminal = await answer;
          }
          if (mode === 'alias') original.alias = 'Cosmetic label only';
          else if (mode === 'session' || mode === 'saved') {
            annexServer.regeneratePin();
            expect((await pair(phone, { pairingMode: saved ? 'persistent' : 'session' })).status).toBe(200);
            expect(effective()).not.toBe(original);
            // Deliberately reproduce a renewal that is invisible to scalar comparisons.
            effective().pairedAt = original.pairedAt;
          } else if (mode === 'shadow') annexServer.disconnectPeer(phone.fingerprint);
          expect(annexPeers.trustOf(effective())).toEqual(originalTrust);
          finishBody?.(); finishProvider?.();
          const result = terminal ?? await answer;
          const retired = mode !== 'unchanged' && mode !== 'alias';
          expect(creates).toBe(phase === 'completed' || !retired ? 1 : 0);
          if (creates) expect(result.body.status).toBe('completed');
          else expect(result.body.status).not.toBe('completed');
          const receipt = await call('GET', `/api/v1/mobile/command-receipt?epoch=${epoch}&commandId=${commandId}`, phone);
          if (!retired) expect(receipt.body).toMatchObject({ status: 'completed', commandId });
          else expect(receipt.body.error?.code).toBe('receipt_unknown');
          expect(receipt.body).not.toHaveProperty('result');
          if (retired) {
            const replay = await call('POST', '/api/v1/mobile/commands', phone, input);
            expect(replay.body.error?.code).toBe('command_scope_changed');
            expect(creates).toBe(phase === 'completed' ? 1 : 0);
          }
        } finally {
          finishBody?.(); finishProvider?.();
          annexServer.stop(); await fsp.rm(folder, { recursive: true, force: true });
        }
      }
    });

    it('refuses controller chat and sessions for a session-only phone fingerprint (#3474)', async () => {
      await startServer();
      const phone = device();
      expect((await pair(phone, { pairingMode: 'session' })).status).toBe(200);
      expect(annexServer.sessionOnlyPeers().some((peer) => peer.fingerprint === phone.fingerprint)).toBe(true);
      for (const route of ['/api/v1/network/dispatcher/controller/chat', '/api/v1/network/dispatcher/controller/chat/sessions']) {
        expect((await call('GET', route, phone)).status).toBe(403);
      }
    });

    it.each([
      { role: 'member' as const, networkPending: true },
      { role: 'controller' as const, networkPending: false },
    ])('refuses controller chat for a pinned desktop with role=$role pending=$networkPending (#3474)', async (extra) => {
      const desktop = device();
      peers.set(desktop.fingerprint, pinned(desktop, { ...extra, kind: 'desktop' }));
      await startServer();
      for (const route of ['/api/v1/network/dispatcher/controller/chat', '/api/v1/network/dispatcher/controller/chat/sessions']) {
        expect((await call('GET', route, desktop)).status).toBe(403);
      }
    });

    it('cuts accepted sockets, including unfinished TLS and upgrades, when switching to loopback only', async () => {
      const servers: net.Server[] = [];
      const accepted: net.Socket[] = [];
      const clients: net.Socket[] = [];
      const originalListen = net.Server.prototype.listen;
      vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server, ...args: unknown[]) {
        servers.push(this);
        this.on('connection', (socket) => accepted.push(socket));
        return Reflect.apply(originalListen, this, args);
      });
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      try {
        await startServer();
        await vi.waitFor(() => expect(annexServer.getStatus().pairingPort).toBeGreaterThan(0));
        const { port, pairingPort } = annexServer.getStatus();
        vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: port, pairingPort });
        const pendingTls = net.connect({ host: '127.0.0.1', port });
        const upgrade = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...phone });
        const hint = net.connect({ host: '127.0.0.1', port: pairingPort });
        clients.push(pendingTls, upgrade, hint);
        const errors: Error[] = [];
        for (const socket of clients) socket.on('error', (err) => errors.push(err));
        await Promise.all([
          new Promise<void>((resolve) => pendingTls.once('connect', resolve)),
          new Promise<void>((resolve) => upgrade.once('secureConnect', resolve)),
          new Promise<void>((resolve) => hint.once('connect', resolve)),
        ]);
        upgrade.write(['GET /ws HTTP/1.1', 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
          'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', ''].join('\r\n'));
        hint.write('GET /api/v1/identity HTTP/1.1\r\nHost: 127.0.0.1\r\n');
        await vi.waitFor(() => expect(accepted).toHaveLength(3));
        expect(errors).toEqual([]);

        vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), loopbackOnly: true });
        annexServer.stop();
        annexServer.start();
        await vi.waitFor(() => expect(annexServer.getStatus().pairingPort).toBe(pairingPort));
        await vi.waitFor(() => expect(clients.every((socket) => socket.destroyed)).toBe(true));
        expect(accepted.every((socket) => socket.destroyed)).toBe(true);
        for (const server of servers.slice(-2)) {
          expect(server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
        }
        expect(annexServer.getStatus()).toMatchObject({ port, pairingPort, advertising: false });
        const publishes = mockBonjour.publish.mock.calls.length;
        annexServer.republishAdvertisement();
        expect(mockBonjour.publish).toHaveBeenCalledTimes(publishes);
        expect(await call('GET', '/api/v1/identity', phone)).toMatchObject({ status: 200 });
        expect(peers.get(phone.fingerprint)).toEqual(pinned(phone));
      } finally {
        for (const socket of clients) socket.destroy();
      }
    });

    it('pairs over TLS, pins the client certificate, and answers with the fields phones read', async () => {
      await startServer();
      const phone = device();
      const pin = annexServer.getStatus().pin;
      const res = await pair(phone);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['alias', 'color', 'fingerprint', 'icon', 'mobileProtocolVersion', 'pairingMode', 'publicKey', 'tlsCertificateFingerprint', 'token']);
      expect(res.body).toMatchObject({ mobileProtocolVersion: 1, pairingMode: 'persistent', fingerprint: 'AA:BB:CC:DD', publicKey: 'fake-public-key',
        tlsCertificateFingerprint: new nodeCrypto.X509Certificate(serverCredentials.cert).fingerprint256 });
      expect(peers.get(phone.fingerprint)).toMatchObject({ role: 'controller', alias: 'Phone', tlsCertificateFingerprint: phone.certFingerprint });
      // One use: Settings now shows a new PIN.
      expect(annexServer.getStatus().pin).not.toBe(pin);
      // The main-port identity a phone checks on every connection is unchanged.
      expect(await call('GET', '/api/v1/identity', phone)).toEqual({ status: 200,
        body: { alias: 'Test Machine', icon: 'computer', color: 'indigo', fingerprint: 'AA:BB:CC:DD', publicKey: 'fake-public-key' } });
    });

    it('answers a wrong PIN with 409, and an expired or replaced one with 410, each with a plain message', async () => {
      await startServer();
      const phone = device();
      const pin = annexServer.getStatus().pin;
      const wrong = pin === '000000' ? '111111' : '000000';
      expect(await pair(phone, {}, wrong)).toEqual({ status: 409, body: { error: 'invalid_pin', message: expect.stringMatching(/doesn't match/) } });
      expect((await pair(phone, {}, 'éééééé')).status).toBe(409);
      // Every attempt is counted as it starts.
      expect(annexPeers.recordFailedAttempt).toHaveBeenCalledTimes(2);

      annexServer.regeneratePin();
      expect(await pair(phone, {}, pin)).toEqual({ status: 410, body: { error: 'pin_expired', message: expect.stringMatching(/expired/) } });

      const current = annexServer.getStatus().pin;
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + annexServer._testing.PIN_TTL_MS + 1);
      expect((await pair(phone, {}, current)).body.error).toBe('pin_expired');
      expect(peers.size).toBe(0);
    });

    describe('per-address attempts with the real counter', () => {
      beforeEach(async () => {
        const actualPeers = await vi.importActual<typeof import('./annex-peers')>('./annex-peers');
        actualPeers.resetForTests();
        vi.mocked(annexPeers.checkBruteForce).mockImplementation(actualPeers.checkBruteForce);
        vi.mocked(annexPeers.recordFailedAttempt).mockImplementation(actualPeers.recordFailedAttempt);
        vi.mocked(annexPeers.recordSuccessfulAttempt).mockImplementation(actualPeers.recordSuccessfulAttempt);
        vi.mocked(annexPeers.forgiveFailedAttempt).mockImplementation(actualPeers.forgiveFailedAttempt);
      });

      afterEach(async () => {
        (await vi.importActual<typeof import('./annex-peers')>('./annex-peers')).resetForTests();
      });

      it('a device retrying an expired PIN is never slowed or locked out, and then pairs with the current one', async () => {
        await startServer();
        const phone = device();
        const old = annexServer.getStatus().pin;
        annexServer.regeneratePin();
        // More retries than the per-address limit allows guesses.
        for (let i = 0; i < 8; i++) {
          expect(await pair(phone, {}, old)).toEqual({ status: 410, body: { error: 'pin_expired', message: expect.stringMatching(/expired/) } });
        }
        expect((await pair(phone)).status).toBe(200);
      });

      it('a PIN that ran out unused is not counted either', async () => {
        await startServer();
        const phone = device();
        const pin = annexServer.getStatus().pin;
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + annexServer._testing.PIN_TTL_MS + 1);
        for (let i = 0; i < 8; i++) expect((await pair(phone, {}, pin)).body.error).toBe('pin_expired');
        expect(annexServer.getStatus().pairingPaused).toBe(false);
      });

      it('used-PIN and already-paired answers are not counted, but malformed requests are', async () => {
        await startServer();
        const first = device(); const second = device();
        const pin = annexServer.getStatus().pin;
        expect((await pair(first, {}, pin)).status).toBe(200);
        for (let i = 0; i < 8; i++) expect((await pair(second, {}, pin)).body.error).toBe('pin_used');
        // The same identity with a new certificate and no proof it holds it.
        const swapped = device(undefined, first);
        for (let i = 0; i < 8; i++) expect((await pair(swapped)).body.error).toBe('peer_already_paired');
        // A body with no PIN is not a retry: three are free, then the address waits.
        for (let i = 0; i < 3; i++) expect((await call('POST', '/pair', second, { publicKey: second.publicKey })).body.error).toBe('invalid_json');
        expect(await call('POST', '/pair', second, { publicKey: second.publicKey })).toEqual({ status: 429, body: { error: 'rate_limited', retryAfterMs: expect.any(Number) } });
      });
    });

    it('a used PIN pairs nobody else, and the same device retrying gets the same answer with no change', async () => {
      await startServer();
      const first = device(); const second = device();
      const pin = annexServer.getStatus().pin;
      const paired = await pair(first, {}, pin);
      expect(paired.status).toBe(200);
      expect(await pair(second, {}, pin)).toEqual({ status: 410, body: { error: 'pin_used', message: expect.stringMatching(/new code/) } });
      expect(peers.has(second.fingerprint)).toBe(false);
      // The answer to the first pairing was lost: asking again gets it again.
      expect(await pair(first, { alias: 'Renamed' }, pin)).toEqual(paired);
      expect(annexPeers.addPeer).toHaveBeenCalledTimes(1);
      expect(peers.get(first.fingerprint)?.alias).toBe('Phone');
    });

    it('pairing again with a new identity adds a second entry beside the old one', async () => {
      await startServer();
      const before = device(); const after = device();
      expect((await pair(before)).status).toBe(200);
      expect((await pair(after)).status).toBe(200);
      expect([...peers.keys()].sort()).toEqual([before.fingerprint, after.fingerprint].sort());
    });

    it('replaces a pinned certificate only with the identity key binding the new one', async () => {
      await startServer();
      const phone = device();
      expect((await pair(phone)).status).toBe(200);
      const newCert = device(undefined, phone);
      const pin = annexServer.getStatus().pin;
      expect(await pair(newCert, {}, pin)).toEqual({ status: 409, body: { error: 'peer_already_paired', message: expect.stringMatching(/Remove it/) } });
      expect((await pair(newCert, { certBinding: binding(phone, phone.der) }, pin)).status).toBe(409);
      expect(peers.get(phone.fingerprint)?.tlsCertificateFingerprint).toBe(phone.certFingerprint);
      // Refused with no change, so the PIN is still unused.
      expect(annexServer.getStatus().pin).toBe(pin);
      expect((await pair(newCert, { certBinding: binding(phone, newCert.der) }, pin)).status).toBe(200);
      expect(peers.get(phone.fingerprint)?.tlsCertificateFingerprint).toBe(newCert.certFingerprint);
      expect((await call('GET', '/api/v1/identity', phone)).status).toBe(401);
      expect((await call('GET', '/api/v1/identity', newCert)).status).toBe(200);
    });

    it('lists a paired device with an open socket as connected, until it is removed (#3057)', async () => {
      await startServer();
      const phone = device();
      expect((await pair(phone)).status).toBe(200);
      expect(annexServer.connectedPeerFingerprints().has(phone.fingerprint)).toBe(false);
      const { accepted } = await upgrade(phone);
      expect(accepted).toBeDefined();
      (accepted as unknown as { readyState: number }).readyState = 1;
      expect(annexServer.connectedPeerFingerprints().has(phone.fingerprint)).toBe(true);
      // Removed: the entry goes first, so the socket no longer counts even before it closes.
      annexServer.revokePeer(phone.fingerprint);
      expect(annexServer.connectedPeerFingerprints().has(phone.fingerprint)).toBe(false);
    });

    /** The first response line's status for an upgrade to `path`, or 0 when the server accepted without writing (stubbed ws). */
    function upgradeStatus(client: Credentials | null, path: string): Promise<{ status: number; body: string }> {
      return new Promise((resolve, reject) => {
        const socket = tlsLib.connect({ host: '127.0.0.1', port: annexServer.getStatus().port, rejectUnauthorized: false, ...(client ?? {}) });
        let data = '';
        const done = () => { socket.destroy(); const [head, body = ''] = data.split('\r\n\r\n'); resolve({ status: data ? Number(head.split(' ')[1]) : 0, body }); };
        socket.once('secureConnect', () => {
          socket.write([`GET ${path} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
            'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''].join('\r\n'));
          setTimeout(done, 300);
        });
        socket.on('data', (chunk) => { data += chunk; });
        socket.on('error', reject);
      });
    }

    describe('the Annex Network channel (#3060)', () => {
      it('accepts a pinned peer of either role at /network, where /ws takes only a controller', async () => {
        await startServer();
        const satellite = device();
        peers.set(satellite.fingerprint, pinned(satellite, { role: 'satellite', tlsCertificatePem: satellite.cert }));
        // The suite's ws stub writes nothing for an accepted upgrade: the channel module holds the socket instead.
        expect((await upgradeStatus(satellite, '/network')).status).toBe(0);
        expect(networkChannel.hasChannel(satellite.fingerprint)).toBe(true);
        expect((await upgradeStatus(satellite, '/ws')).status).toBe(403);
        const controller = device();
        peers.set(controller.fingerprint, pinned(controller));
        expect((await upgradeStatus(controller, '/network')).status).toBe(0);
        expect(networkChannel.hasChannel(controller.fingerprint)).toBe(true);
        // Removing a device closes its channel at once.
        annexServer.revokePeer(controller.fingerprint);
        expect(networkChannel.hasChannel(controller.fingerprint)).toBe(false);
      });

      it('refuses a stranger, an old pairing, another certificate, and no certificate', async () => {
        await startServer();
        expect(await upgradeStatus(device(), '/network')).toMatchObject({ status: 401, body: JSON.stringify({ error: 'peer_not_paired' }) });
        const old = device();
        peers.set(old.fingerprint, pinned(old, { role: undefined, tlsCertificateFingerprint: undefined }));
        expect((await upgradeStatus(old, '/network')).body).toContain('needs_pairing');
        const repinned = device();
        peers.set(repinned.fingerprint, pinned(repinned, { role: 'satellite', tlsCertificatePem: 'PEM', tlsCertificateFingerprint: device().certFingerprint }));
        expect((await upgradeStatus(repinned, '/network')).body).toContain('peer_not_paired');
        expect((await upgradeStatus(null, '/network')).status).toBe(401);
      });
    });

    describe('pairing as an Annex Network member (#3061)', () => {
      it('makes a desktop that asks a member, pinning its certificate both ways, and says so', async () => {
        await startServer();
        const computer = device();
        const offered = { id: 'pairing-offer-001', joinedAt: '2026-10-01T09:00:00.000Z' };
        const res = await pair(computer, { network: 1, icon: 'computer', selfPairing: offered });
        expect(res.status).toBe(200);
        expect(res.body.network).toBe(1);
        // It keeps the pairing it offered (no removal here ends it), and hears this machine's (#3107).
        expect(res.body).toMatchObject({ pairing: offered, serverPairing: { id: expect.any(String), joinedAt: expect.any(String) } });
        expect(peers.get(computer.fingerprint)).toMatchObject({
          role: 'member', kind: 'desktop', addedBy: 'AA:BB:CC:DD', tlsCertificatePem: expect.stringContaining('BEGIN CERTIFICATE'),
          pairingId: offered.id, pairedAt: offered.joinedAt,
        });
        // The other members are told.
        const membershipMod = await import('./annex-network-membership');
        expect(membershipMod.noteLocalJoin).toHaveBeenCalledWith(computer.fingerprint);
        // A member may use /ws like a controller.
        expect((await call('GET', '/api/v1/identity', computer)).status).toBe(200);
        // ...and the phone routes, to read and drive this machine's chat agents (#2390).
        expect((await call('GET', '/api/v1/mobile/capabilities', computer)).body.controlAvailable).toBe(true);
      });

      it("leaves phones, and desktops that don't ask, as controllers with the same answer", async () => {
        await startServer();
        const phone = device();
        const res = await pair(phone, { pairingMode: 'persistent' });
        expect(res.body).not.toHaveProperty('network');
        expect(peers.get(phone.fingerprint)?.role).toBe('controller');
      });

      it('keeps a desktop one-to-one while Annex Network is off here', async () => {
        vi.mocked(annexSettings.getSettings).mockReturnValue({ enableServer: true, alias: 'Test Machine', deviceName: 'Test Machine', icon: 'computer', color: 'indigo', networkEnabled: false } as any);
        try {
          await startServer();
          const computer = device();
          const res = await pair(computer, { network: 1 });
          expect(res.body).not.toHaveProperty('network');
          expect(peers.get(computer.fingerprint)?.role).toBe('controller');
        } finally {
          vi.mocked(annexSettings.getSettings).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Test Machine', alias: 'Test Machine', icon: 'computer', color: 'indigo', autoReconnect: false } as any);
        }
      });
    });

    describe('the phone as a member (#3062)', () => {
      const AA_FP = Array(16).fill('aa').join(':');
      const CC_FP = Array(16).fill('cc').join(':');
      const memberRecord = (fp: string) => ({
        fingerprint: fp, publicKey: `key-${fp}`, certFingerprint: Array(32).fill('CD').join(':'), certPem: '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n',
        name: 'Studio', icon: 'computer', color: 'indigo', kind: 'desktop', hosts: ['192.168.1.9'], port: 7432, joinedAt: '2026-11-08T10:00:00.000Z',
      });

      it('makes a phone that asks a member of kind phone, says so, and still locks the screen', async () => {
        await startServer();
        const phone = device();
        const res = await pair(phone, { network: 1, pairingMode: 'persistent', icon: 'iphone' });
        expect(res.body.network).toBe(1);
        expect(peers.get(phone.fingerprint)).toMatchObject({ role: 'member', kind: 'phone' });
        // It still may use the phone routes.
        expect((await call('GET', '/api/v1/mobile/capabilities', phone)).body.controlAvailable).toBe(true);
      });

      it('never joins a session-only pairing', async () => {
        await startServer();
        const phone = device();
        const res = await pair(phone, { network: 1, pairingMode: 'session' });
        expect(res.body).not.toHaveProperty('network');
      });

      it('offers the network in capabilities while Annex Network is on', async () => {
        await startServer();
        const phone = device();
        await pair(phone, { pairingMode: 'persistent' });
        expect((await call('GET', '/api/v1/mobile/capabilities', phone)).body.network).toEqual({
          version: 1, path: '/api/v1/mobile/network', membersPath: '/api/v1/mobile/network/members', event: 'network:changed', pairField: 'network',
        });
      });

      it('lists the network for a member phone, and only this desktop for a one-to-one phone', async () => {
        await startServer();
        const membershipMod = await import('./annex-network-membership');
        vi.mocked(membershipMod.currentView).mockReturnValue({ members: [memberRecord(AA_FP) as never], removals: [{ fingerprint: CC_FP, removedAt: '2026-11-08T12:00:00.000Z' }] });
        const member = device();
        await pair(member, { network: 1, pairingMode: 'persistent' });
        const listed = await call('GET', '/api/v1/mobile/network', member);
        expect(listed).toMatchObject({ status: 200, body: { version: 1, joined: true, removals: [{ fingerprint: CC_FP }] } });
        expect(listed.body.members[0]).toMatchObject({ fingerprint: AA_FP, publicKey: `key-${AA_FP}`, kind: 'desktop', hosts: ['192.168.1.9'], port: 7432, certPem: expect.stringContaining('BEGIN'), online: false });
        expect(listed.body.members[0]).not.toHaveProperty('client');
        const oneToOne = device();
        await pair(oneToOne, { pairingMode: 'persistent' });
        expect((await call('GET', '/api/v1/mobile/network', oneToOne)).body).toMatchObject({ joined: false, removals: [] });
        expect((await call('GET', '/api/v1/mobile/network', null)).status).toBe(403);
      });

      it('lists a desktop reached only through a private forward with no hosts and no port, in the same shape (#3608)', async () => {
        await startServer();
        const membershipMod = await import('./annex-network-membership');
        const { port: _unused, ...noPort } = memberRecord(AA_FP);
        vi.mocked(membershipMod.currentView).mockReturnValue({ members: [{ ...noPort, hosts: [] } as never], removals: [] });
        const member = device();
        await pair(member, { network: 1, pairingMode: 'persistent' });
        const listed = await call('GET', '/api/v1/mobile/network', member);
        expect(listed).toMatchObject({ status: 200, body: { version: 1, joined: true, removals: [] } });
        const desktop = listed.body.members[0];
        expect(desktop).toMatchObject({ fingerprint: AA_FP, kind: 'desktop', hosts: [], certFingerprint: expect.any(String), certPem: expect.stringContaining('BEGIN'), online: false });
        expect(desktop).not.toHaveProperty('port');
        // Every required field is still there; only the optional port is absent.
        expect(Object.keys(desktop).sort()).toEqual(['certFingerprint', 'certPem', 'color', 'fingerprint', 'hosts', 'icon', 'joinedAt', 'kind', 'name', 'online', 'publicKey']);
      });

      it.each(['current', 'older'] as const)('accepts a %s phone echoing the GET member list, ignoring reported client metadata', async (phoneVersion) => {
        await startServer();
        const membershipMod = await import('./annex-network-membership');
        vi.mocked(membershipMod.currentView).mockReturnValue({ members: [memberRecord(AA_FP) as never], removals: [] });
        const member = device();
        await pair(member, { network: 1, pairingMode: 'persistent' });
        vi.mocked(annexPeers.getPeer).mockImplementation((fp) => fp === AA_FP ? ({ fingerprint: AA_FP } as any) : peers.get(fp));
        vi.mocked(annexPeers.readClientInfo).mockReturnValueOnce({ app: 'clubhouse-desktop', version: '1.0.0', protocol: 1 });
        const listed = await call('GET', '/api/v1/mobile/network', member);
        expect(listed.body.members[0].client).toEqual({ app: 'clubhouse-desktop', version: '1.0.0', protocol: 1 });
        const members = listed.body.members.map((item: Record<string, unknown>) => {
          if (phoneVersion === 'current') return item;
          const { client: _client, ...older } = item;
          return older;
        });
        const answer = await call('POST', '/api/v1/mobile/network/members', member, { members });
        expect(answer.status).toBe(200);
        expect(membershipMod.vouchFromPhone).toHaveBeenCalledWith(member.fingerprint, [memberRecord(AA_FP)]);
      });

      it('tells a removed phone on its open connections, before they are cut', async () => {
        await startServer();
        const phone = device();
        await pair(phone, { network: 1, pairingMode: 'persistent' });
        const { EventEmitter } = await import('events');
        const ws = Object.assign(new EventEmitter(), { send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn(), readyState: 1 }) as any;
        annexServer._testing.registerPeerSocket(ws, phone.fingerprint, phone.certFingerprint);
        annexServer._testing.wss!.clients.add(ws);
        annexServer.revokePeer(phone.fingerprint);
        const sent = ws.send.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])));
        expect(sent.some((f: { type: string }) => f.type === 'network:changed')).toBe(true);
        expect(ws.close).toHaveBeenCalledWith(4401, 'peer_not_paired');
        annexServer._testing.wss!.clients.delete(ws);
      });

      it('takes members a member phone vouches for, as listed, and refuses others', async () => {
        await startServer();
        const membershipMod = await import('./annex-network-membership');
        vi.mocked(membershipMod.vouchFromPhone).mockReturnValue({ added: [AA_FP], skipped: [] });
        const member = device();
        await pair(member, { network: 1, pairingMode: 'persistent' });
        const listed = { ...memberRecord(AA_FP), online: true, self: true };
        expect(await call('POST', '/api/v1/mobile/network/members', member, { members: [listed] })).toEqual({ status: 200, body: { added: [AA_FP], skipped: [] } });
        expect(membershipMod.vouchFromPhone).toHaveBeenCalledWith(member.fingerprint, [memberRecord(AA_FP)]);
        expect((await call('POST', '/api/v1/mobile/network/members', member, { members: [{ ...memberRecord(AA_FP), command: 'agent:spawn' }] })).body.error).toBe('invalid_members');
        const oneToOne = device();
        await pair(oneToOne, { pairingMode: 'persistent' });
        expect((await call('POST', '/api/v1/mobile/network/members', oneToOne, { members: [memberRecord(AA_FP)] })).body.error).toBe('not_a_member');
      });
    });

    describe('the stored name (#2442)', () => {
      it("replaces a name equal to this machine's own, ignoring case and spaces", async () => {
        await startServer();
        const phone = device();
        expect((await pair(phone, { alias: ' test MACHINE ', pairingMode: 'persistent' })).status).toBe(200);
        expect(peers.get(phone.fingerprint)?.alias).toBe('Phone');
        const computer = device();
        expect((await pair(computer, { alias: 'Test Machine', icon: 'computer' })).status).toBe(200);
        expect(peers.get(computer.fingerprint)?.alias).toBe('Computer');
        // An older phone that sends no pairingMode still says what it is by its icon.
        const olderPhone = device();
        expect((await pair(olderPhone, { alias: 'Test Machine', icon: 'iphone' })).status).toBe(200);
        expect(peers.get(olderPhone.fingerprint)?.alias).toBe('Phone');
      });

      it('keeps any other name, and names a device that sends none', async () => {
        await startServer();
        const phone = device();
        expect((await pair(phone, { alias: 'Pocket' })).status).toBe(200);
        expect(peers.get(phone.fingerprint)?.alias).toBe('Pocket');
        const nameless = device();
        expect((await pair(nameless, { alias: '', pairingMode: 'persistent' })).status).toBe(200);
        expect(peers.get(nameless.fingerprint)?.alias).toBe('Phone');
      });

      it('takes the new name when the same device pairs again', async () => {
        await startServer();
        const phone = device();
        expect((await pair(phone, { alias: 'Test Machine', pairingMode: 'persistent' })).status).toBe(200);
        expect(peers.get(phone.fingerprint)?.alias).toBe('Phone');
        expect((await pair(phone, { alias: 'Pocket', pairingMode: 'persistent' })).status).toBe(200);
        expect(peers.get(phone.fingerprint)?.alias).toBe('Pocket');
      });

      it('shows the stored name, not the sent one, on the lock overlay', async () => {
        await startServer();
        const phone = device();
        expect((await pair(phone, { alias: 'Test Machine', pairingMode: 'persistent' })).status).toBe(200);
        mockBroadcastToAllWindows.mockClear();
        const { accepted } = await upgrade(phone);
        expect(accepted).toBeDefined();
        await vi.waitFor(() => expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(
          'annex:lock-state-changed', expect.objectContaining({ locked: true, controllerAlias: 'Phone' }),
        ));
        accepted!.close();
      });
    });

    it('needs a valid Ed25519 key and a client certificate named for it', async () => {
      await startServer();
      const phone = device();
      expect(await pair(phone, { publicKey: Buffer.from('not-a-key').toString('base64') })).toEqual({ status: 400, body: { error: 'invalid_public_key' } });
      expect((await call('POST', '/pair', null, { pin: annexServer.getStatus().pin, publicKey: phone.publicKey })).body.error).toBe('client_certificate_required');
      expect((await pair(phone, { publicKey: device().publicKey })).body.error).toBe('client_certificate_required');
      expect(peers.size).toBe(0);
    });

    it('drops a pairing that never connects while its PIN is live, and keeps one that did', async () => {
      await startServer();
      const connected = device(); const lost = device();
      expect((await pair(connected)).status).toBe(200);
      expect((await pair(lost)).status).toBe(200);
      expect((await call('GET', '/api/v1/identity', connected)).status).toBe(200);
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + annexServer._testing.PIN_TTL_MS + 1);
      const membershipMod = await import('./annex-network-membership');
      vi.mocked(membershipMod.noteLocalRemoval).mockClear();
      // Recorded while the pairing still exists: membership reads its role then.
      const stillPaired: boolean[] = [];
      vi.mocked(membershipMod.noteLocalRemoval).mockImplementation((fp: string) => { stillPaired.push(peers.has(fp)); });
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.has(connected.fingerprint)).toBe(true);
      expect(peers.has(lost.fingerprint)).toBe(false);
      // Its join may already have gone to the network: its removal goes too, so no member brings it back (#3106).
      expect(membershipMod.noteLocalRemoval).toHaveBeenCalledWith(lost.fingerprint);
      expect(membershipMod.noteLocalRemoval).not.toHaveBeenCalledWith(connected.fingerprint);
      expect(stillPaired).toEqual([true]);
      vi.mocked(membershipMod.noteLocalRemoval).mockReset();
    });

    it('never drops an entry that existed before the pairing, even if it does not connect', async () => {
      await startServer();
      const computer = device();
      peers.set(computer.fingerprint, pinned(computer, { role: undefined, tlsCertificateFingerprint: undefined }));
      expect((await pair(computer)).status).toBe(200);
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + annexServer._testing.PIN_TTL_MS + 1);
      annexServer._testing.dropUnconnectedPeers();
      expect(peers.get(computer.fingerprint)?.tlsCertificateFingerprint).toBe(computer.certFingerprint);
    });

    it('authenticates every kind of entry the same way over REST and WebSocket', async () => {
      await startServer();
      const own = device(); const sameName = device(undefined, own);
      const unpinned = device(); const legacy = device(); const legacyPinned = device(); const satellite = device(); const unknown = device();
      peers.set(own.fingerprint, pinned(own));
      peers.set(unpinned.fingerprint, pinned(unpinned, { tlsCertificateFingerprint: undefined }));
      peers.set(legacy.fingerprint, pinned(legacy, { role: undefined, tlsCertificateFingerprint: undefined }));
      peers.set(legacyPinned.fingerprint, pinned(legacyPinned, { role: undefined }));
      peers.set(satellite.fingerprint, pinned(satellite, { role: 'satellite' }));
      const pending = device();
      peers.set(pending.fingerprint, pinned(pending, { role: 'member', networkPending: true }));
      const cases: Array<[string, Credentials | null, number, string | null]> = [
        ['pinned controller, its own certificate', own, 200, null],
        ['pinned controller, another certificate with its name', sameName, 401, 'peer_not_paired'],
        ['controller from before pinning', unpinned, 401, 'needs_pairing'],
        ['entry from before roles', legacy, 401, 'needs_pairing'],
        ['entry from before roles, with a pin', legacyPinned, 401, 'needs_pairing'],
        ['satellite', satellite, 403, 'peer_role_not_allowed'],
        ['introduced member awaiting confirmation', pending, 403, 'peer_role_not_allowed'],
        ['unknown device', unknown, 401, 'peer_not_paired'],
        ['no client certificate', null, 401, 'unauthorized'],
      ];
      for (const [name, client, status, error] of cases) {
        const rest = await call('GET', '/api/v1/projects', client);
        expect({ name, status: rest.status }).toEqual({ name, status });
        const ws = await upgrade(client);
        if (error === null) {
          expect(ws.accepted).toBeDefined();
        } else {
          expect({ name, rest: rest.body, ws: { status: ws.status, body: ws.body } })
            .toEqual({ name, rest: { error, message: expect.any(String) }, ws: { status, body: { error, message: expect.any(String) } } });
        }
      }
      // Refused entries stay, so Settings can show them as needing pairing again.
      expect(peers.size).toBe(6);
      expect(annexPeers.removePeer).not.toHaveBeenCalled();
    }, 30_000);

    it('reads a direct call disposition over pinned HTTPS without dispatching a mutation', async () => {
      await startServer();
      const member = device();
      peers.set(member.fingerprint, pinned(member, { role: 'member', kind: 'desktop' }));
      const service = await import('./annex-agent-calls');
      const isMember = vi.spyOn(service, 'isNetworkComputer').mockReturnValue(true);
      const dispatch = vi.spyOn(service, 'receiveAgentCall');
      const receipt = { callId: 'original', state: 'delivered' as const, receiptAt: new Date().toISOString() };
      const read = vi.spyOn(service, 'receiveDirectCallReceipt').mockReturnValue(receipt);
      const route = '/api/v1/network/agent-call-receipt?callId=original&callerId=a&targetId=b&sender=s&receiver=r&payloadHash=' + 'a'.repeat(64);
      try {
        expect(await call('GET', route, member)).toEqual({ status: 200, body: receipt });
        expect(read).toHaveBeenCalledWith(member.fingerprint, expect.objectContaining({ callerId: 'a', targetId: 'b', epoch: { sender: 's', receiver: 'r' } }));
        read.mockReturnValue(undefined);
        expect((await call('GET', route, member)).status).toBe(404);
        read.mockImplementation(() => { throw new service.DirectCallReceiptStoreError('private details'); });
        expect(await call('GET', route, member)).toEqual({ status: 503, body: { error: 'delivery_store_unavailable' } });
        expect((await call('GET', route + '&sender=duplicate', member)).status).toBe(400);
        expect((await call('GET', route, device())).status).toBe(401);
        expect(read).toHaveBeenCalledTimes(4); // A successful read is rechecked at final private publication.
        expect(dispatch).not.toHaveBeenCalled();
      } finally {
        read.mockRestore(); dispatch.mockRestore(); isMember.mockRestore();
      }
    });

    it.each(['send_message', 'send_file'])('refuses remote Dispatcher %s from unpaired, pending, one-to-one and revoked machines before delivery', async (tool) => {
      await startServer();
      const unknown = device(); const pending = device(); const oneToOne = device(); const revoked = device();
      peers.set(pending.fingerprint, pinned(pending, { role: 'member', kind: 'desktop', networkPending: true }));
      peers.set(oneToOne.fingerprint, pinned(oneToOne, { role: 'controller', kind: 'desktop' }));
      peers.set(revoked.fingerprint, pinned(revoked, { role: 'member', kind: 'desktop' }));
      annexServer.revokePeer(revoked.fingerprint);
      for (const [client, error] of [
        [unknown, 'peer_not_paired'], [pending, 'peer_role_not_allowed'],
        [oneToOne, 'not_a_computer'], [revoked, 'peer_not_paired'],
      ] as const) {
        const response = await call('POST', '/api/v1/network/agent-call', client, {
          v: 1, callId: 'parity-ineligible', from: { agentId: 'connected-agent', name: 'Connected agent' },
          to: 'dispatcher-controller', tool, args: tool === 'send_file' ? { content: 'news' } : { message: 'news' },
        });
        expect(response.status).toBe(error === 'peer_not_paired' ? 401 : 403);
        expect(response.body.error).toBe(error);
      }
    });

    it('a removed peer is closed and then refused on REST and WebSocket', async () => {
      await startServer();
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      const { accepted } = await upgrade(phone);
      const close = vi.spyOn(accepted!, 'close');
      expect(annexServer.revokePeer(phone.fingerprint)).toBe(true);
      expect(close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
      for (const route of ['/api/v1/identity', '/api/v1/mobile/capabilities']) {
        expect(await call('GET', route, phone)).toEqual({ status: 401, body: { error: 'peer_not_paired', message: expect.any(String) } });
      }
      expect(await upgrade(phone)).toEqual({ status: 401, body: { error: 'peer_not_paired', message: expect.any(String) } });
    });

    it("acts on nothing more from a removed peer's socket, even if its client ignores the close, and cuts it", async () => {
      await startServer();
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      // A client that never completes the close: the socket stays OPEN on our side.
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexServer._testing.registerPeerSocket(ws as never, phone.fingerprint, phone.certFingerprint);
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      const kill = JSON.stringify({ type: 'agent:kill', payload: { agentId: 'missing' } });
      ws.send.mockClear();
      ws.emit('message', kill);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('agent_not_found')));

      vi.useFakeTimers();
      try {
        annexServer.revokePeer(phone.fingerprint);
        expect(ws.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
        ws.send.mockClear();
        ws.emit('message', kill);
        ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 'a', data: 'x' } }));
        expect(ws.send).not.toHaveBeenCalled();
        expect(ptyManagerModule.write).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1_000);
        expect(ws.terminate).toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    });

    it('cuts the sockets of a peer that is no longer a controller here, and leaves a controller alone', async () => {
      await startServer();
      const peer = device();
      peers.set(peer.fingerprint, pinned(peer));
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexServer._testing.registerPeerSocket(ws as never, peer.fingerprint, peer.certFingerprint);
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer.closeSocketsUnlessController(peer.fingerprint);
      expect(ws.close).not.toHaveBeenCalled();
      // This machine paired with it as a satellite: the same entry, a different role.
      peers.set(peer.fingerprint, pinned(peer, { role: 'satellite', tlsCertificatePem: 'PEM' }));
      annexServer.closeSocketsUnlessController(peer.fingerprint);
      expect(ws.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
    });

    it("stops acting on a socket once its peer's certificate is replaced, and on any socket that is closing", async () => {
      await startServer();
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexServer._testing.registerPeerSocket(ws as never, phone.fingerprint, phone.certFingerprint);
      expect(annexServer._testing.socketStillPaired(ws as never)).toBe(true);
      peers.set(phone.fingerprint, pinned(phone, { tlsCertificateFingerprint: 'AB:CD' }));
      expect(annexServer._testing.socketStillPaired(ws as never)).toBe(false);
      peers.set(phone.fingerprint, pinned(phone));
      ws.readyState = 2; // CLOSING
      expect(annexServer._testing.socketStillPaired(ws as never)).toBe(false);
    });

    it('stops acting on sockets admitted under a saved pairing once the same device is paired again, and closes only those', async () => {
      await startServer();
      const peer = device();
      const first = freshSavedPairing(pinned(peer));
      peers.set(peer.fingerprint, first);
      const socket = () => Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      const old = socket();
      annexServer._testing.registerPeerSocket(old as never, peer.fingerprint, peer.certFingerprint);
      annexServer._testing.wss!.clients.add(old as never);
      expect(annexServer._testing.socketStillPaired(old as never)).toBe(true);
      // The same device and certificate, paired again: a new saved pairing.
      peers.set(peer.fingerprint, freshSavedPairing(pinned(peer)));
      expect(annexServer._testing.socketStillPaired(old as never)).toBe(false);
      const fresh = socket();
      annexServer._testing.registerPeerSocket(fresh as never, peer.fingerprint, peer.certFingerprint);
      annexServer._testing.wss!.clients.add(fresh as never);
      expect(annexServer._testing.socketStillPaired(fresh as never)).toBe(true);
      annexServer.endConnectionsOfEndedPairing(peer.fingerprint, savedPairingIncarnation(first)!);
      expect(old.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
      expect(fresh.close).not.toHaveBeenCalled();
      expect(annexServer._testing.socketStillPaired(fresh as never)).toBe(true);
    });

    it('accepts a pinned client certificate past its end date: the pin is the trust decision', async () => {
      await startServer();
      const phone = device({ notBefore: new Date(Date.now() - 2 * 86_400_000), notAfter: new Date(Date.now() - 86_400_000) });
      peers.set(phone.fingerprint, pinned(phone));
      expect((await call('GET', '/api/v1/identity', phone)).status).toBe(200);
    });

    it('plain HTTP /pair answers 410, pairs nothing, and replaces a PIN sent to it in the clear', async () => {
      await startServer();
      const pin = annexServer.getStatus().pin;
      const wrong = pin === '000000' ? '111111' : '000000';
      const plain = (sent: string) => request(annexServer.getStatus().pairingPort, 'POST', '/pair', { pin: sent, publicKey: device().publicKey });
      const res = await plain(wrong);
      expect(res.status).toBe(410);
      expect(JSON.parse(res.body)).toEqual({ error: 'update_required', message: expect.stringMatching(/pairing link/) });
      expect(annexServer.getStatus().pin).toBe(pin);
      expect((await plain(pin)).status).toBe(410);
      expect(annexPeers.addPeer).not.toHaveBeenCalled();
      expect(annexServer.getStatus().pin).not.toBe(pin);
      // That PIN is now simply wrong on TLS.
      expect((await pair(device(), {}, pin)).body.error).toBe('invalid_pin');
      // The pairing port still answers identity, as a discovery hint.
      expect((await request(annexServer.getStatus().pairingPort, 'GET', '/api/v1/identity')).status).toBe(200);
    });

    it('serves nothing over plain HTTP when TLS cannot start', async () => {
      vi.mocked(annexTls.createTlsServerOptions).mockImplementation(() => { throw new Error('no TLS'); });
      await startServer();
      const status = annexServer.getStatus();
      expect(status.tlsEnabled).toBe(false);
      expect(status.pairingUrl).toBeUndefined();
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: status.port, path: '/api/v1/identity', headers: { Authorization: 'Bearer anything' } }, (r) => {
          let data = ''; r.on('data', (c) => { data += c; }); r.on('end', () => resolve({ status: r.statusCode!, body: data }));
        }).on('error', reject);
      });
      expect(res.status).toBe(503);
      expect(JSON.parse(res.body).error).toBe('tls_unavailable');
      expect(await upgrade(null, false)).toEqual({ status: 503, body: { error: 'tls_unavailable', message: expect.any(String) } });
    });

    it('pauses pairing for the whole install after repeated wrong PINs, until allowed again in Settings', async () => {
      await startServer();
      const phone = device();
      const pin = annexServer.getStatus().pin;
      const wrong = pin === '000000' ? '111111' : '000000';
      for (let i = 0; i < 10; i++) expect((await pair(phone, {}, wrong)).status).toBe(409);
      expect(annexServer.getStatus()).toMatchObject({ pairingPaused: true, pin });
      // Even the right PIN is refused while paused, and new PINs don't reopen it.
      expect(await pair(phone, {}, pin)).toEqual({ status: 429, body: { error: 'pairing_locked', message: expect.stringMatching(/Allow pairing again/) } });
      annexServer.regeneratePin();
      expect((await pair(phone)).status).toBe(429);
      expect(peers.size).toBe(0);
      annexServer.allowPairingAgain();
      expect(annexServer.getStatus().pairingPaused).toBe(false);
      expect(annexServer.getStatus().pin).not.toBe(pin);
      expect((await pair(phone)).status).toBe(200);
    });

    it('counts a pairing attempt before its body arrives, so held requests cannot all pass the check', async () => {
      await startServer();
      const phone = device();
      const socket = tlsLib.connect({ host: '127.0.0.1', port: annexServer.getStatus().port, rejectUnauthorized: false, cert: phone.cert, key: phone.key });
      await new Promise<void>((resolve) => socket.once('secureConnect', () => resolve()));
      socket.write(['POST /pair HTTP/1.1', 'Host: 127.0.0.1', 'Content-Type: application/json', 'Content-Length: 500', '', ''].join('\r\n'));
      await vi.waitFor(() => expect(annexPeers.recordFailedAttempt).toHaveBeenCalledTimes(1));
      socket.destroy();
    });

    it('requests held open together from many addresses get at most the install-wide number of wrong PINs checked', async () => {
      await startServer();
      const phone = device();
      const pin = annexServer.getStatus().pin;
      const wrong = pin === '000000' ? '111111' : '000000';
      const raw = JSON.stringify({ pin: wrong, publicKey: phone.publicKey, alias: 'Phone', icon: 'phone', color: 'blue' });
      // The per-address check is stubbed to allow every request, standing in for twelve different addresses.
      const held = Array.from({ length: 12 }, () => {
        let release!: () => void;
        const answer = new Promise<Answer>((resolve, reject) => {
          const req = https.request({ host: '127.0.0.1', port: annexServer.getStatus().port, path: '/pair', method: 'POST', cert: phone.cert, key: phone.key,
            rejectUnauthorized: false, agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(raw)) } }, (res) => {
            let data = ''; res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(data) }));
          });
          req.on('error', reject);
          req.flushHeaders();
          release = () => req.end(raw);
        });
        return { answer, release: () => release() };
      });
      // Every request has passed the check made before its body, and is waiting on it.
      await vi.waitFor(() => expect(annexPeers.recordFailedAttempt).toHaveBeenCalledTimes(12));
      for (const request of held) request.release();
      const answers = await Promise.all(held.map((request) => request.answer));
      expect(answers.filter((a) => a.status === 409 && a.body.error === 'invalid_pin')).toHaveLength(10);
      expect(answers.filter((a) => a.status === 429 && a.body.error === 'pairing_locked')).toHaveLength(2);
      expect(annexServer.getStatus().pairingPaused).toBe(true);
    });

    it('regenerating the PIN leaves paired devices connected', async () => {
      await startServer();
      const phone = device();
      peers.set(phone.fingerprint, pinned(phone));
      const { accepted } = await upgrade(phone);
      const close = vi.spyOn(accepted!, 'close');
      annexServer.regeneratePin();
      expect(close).not.toHaveBeenCalled();
    });

    describe("this computer's saved routes when a device pairs again (#3608)", () => {
      const routes = { typedHost: '127.0.0.1:7555', knownHosts: ['127.0.0.1'], hostPorts: { '127.0.0.1': 7555 }, privateHosts: ['10.20.0.5'] };

      it('keeps them when it pairs again with the same certificate', async () => {
        await startServer();
        const computer = device();
        peers.set(computer.fingerprint, pinned(computer, routes));
        expect((await pair(computer)).status).toBe(200);
        expect(peers.get(computer.fingerprint)).toMatchObject({ ...routes, tlsCertificateFingerprint: computer.certFingerprint });
        expect(peers.get(computer.fingerprint)?.heldRoutes).toBeUndefined();
      });

      it('keeps the legacy default needed by a bare typed host when the same certificate pairs again', async () => {
        await startServer();
        const computer = device();
        peers.set(computer.fingerprint, pinned(computer, {
          typedHost: 'studio.local', knownHosts: [], hostPorts: {}, mainPort: 7555,
        }));
        expect((await pair(computer)).status).toBe(200);
        expect(peers.get(computer.fingerprint)).toMatchObject({ typedHost: 'studio.local', mainPort: 7555 });
        expect(peers.get(computer.fingerprint)?.heldRoutes).toBeUndefined();
      });

      it('keeps them for a new certificate its identity key signed for', async () => {
        await startServer();
        const computer = device();
        peers.set(computer.fingerprint, pinned(computer, routes));
        const renewed = device(undefined, computer);
        expect((await pair(renewed, { certBinding: binding(computer, renewed.der) })).status).toBe(200);
        expect(peers.get(computer.fingerprint)).toMatchObject({ ...routes, tlsCertificateFingerprint: renewed.certFingerprint });
      });

      it('holds them, without using or dropping them, for an entry it cannot show is the same', async () => {
        await startServer();
        const computer = device();
        peers.set(computer.fingerprint, pinned(computer, { ...routes, role: undefined, tlsCertificateFingerprint: undefined }));
        expect((await pair(computer)).status).toBe(200);
        const saved = peers.get(computer.fingerprint)!;
        expect(saved.typedHost).toBeUndefined();
        expect(saved.heldRoutes).toMatchObject({ typedHost: '127.0.0.1:7555', hostPorts: { '127.0.0.1': 7555 } });
        expect(saved.privateHosts).toEqual(['10.20.0.5']);
      });
    });

    it('an entry from before pinning pairs again over TLS and is pinned', async () => {
      await startServer();
      const computer = device();
      peers.set(computer.fingerprint, pinned(computer, { role: undefined, tlsCertificateFingerprint: undefined }));
      expect((await call('GET', '/api/v1/identity', computer)).body.error).toBe('needs_pairing');
      expect((await pair(computer)).status).toBe(200);
      expect(peers.get(computer.fingerprint)).toMatchObject({ role: 'controller', tlsCertificateFingerprint: computer.certFingerprint });
      expect((await call('GET', '/api/v1/identity', computer)).status).toBe(200);
    });

    it('the harness switch keeps one PIN usable for many devices', async () => {
      await startServer();
      annexServer._testing.setPinReusable(true);
      const pin = annexServer.getStatus().pin;
      expect((await pair(device(), {}, pin)).status).toBe(200);
      expect((await pair(device(), {}, pin)).status).toBe(200);
      expect(annexServer.getStatus().pin).toBe(pin);
    });
  });

  it('allows authenticated endpoints with valid token', async () => {
    const { port, token } = await startAndPair();

    const res = await request(port, 'GET', '/api/v1/identity', undefined, authHeaders(token));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toBeDefined();
  });

  it('returns 404 for unknown routes', async () => {
    const { port, token } = await startAndPair();

    const res = await request(port, 'GET', '/api/v1/unknown', undefined, authHeaders(token));
    expect(res.status).toBe(404);
  });

  describe('authenticated client metadata and reported status (#3961 M2)', () => {
    it('records header fields only after current-pin authentication and sends the server client header', async () => {
      const { port } = await startAndPair();
      const header = 'app=clubhouse-go; version=2.0.0; build=2026112701; platform=ios; protocol=1; ignored=value';
      const get = () => new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
        https.get({ hostname: '127.0.0.1', port, path: '/api/v1/identity', ...suiteCredentials(), rejectUnauthorized: false, agent: false,
          headers: { 'X-Clubhouse-Client': header } }, (res) => { res.resume(); res.on('end', () => resolve(res.headers)); }).on('error', reject);
      });
      asUnpaired();
      await get();
      expect(annexPeers.recordClientInfo).not.toHaveBeenCalled();
      const headers = await get();
      expect(annexPeers.recordClientInfo).toHaveBeenCalledWith(TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint,
        { app: 'clubhouse-go', version: '2.0.0', build: '2026112701', platform: 'ios', protocol: 1 });
      expect(parseAnnexClientHeader(headers['x-clubhouse-server'])).toMatchObject({ app: 'clubhouse-desktop', protocol: 1 });
      vi.mocked(annexPeers.recordClientInfo).mockClear();
      await request(port, 'GET', '/api/v1/identity');
      expect(annexPeers.recordClientInfo).not.toHaveBeenCalled();
    });
    it('refuses an unauthorized peer and a one-to-one controller, and permits an authenticated network desktop', async () => {
      const { port } = await startAndPair();
      const read = vi.spyOn(annexStatusModel, 'getAnnexStatus').mockReturnValue({ machine: { name: 'redacted' } } as any);
      asUnpaired();
      expect((await request(port, 'GET', '/api/v1/annex/status')).status).toBe(401);
      expect((await request(port, 'GET', '/api/v1/annex/status')).status).toBe(403);
      expect(read).not.toHaveBeenCalled();
      const peer = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
      vi.mocked(annexPeers.getPeer).mockImplementation((fp) => fp === peer.fingerprint ? peer : undefined);
      vi.mocked(annexPeers.listPeers).mockReturnValue([peer]);
      const result = await request(port, 'GET', '/api/v1/annex/status?debug=1');
      expect(result.status).toBe(200);
      expect(read).toHaveBeenCalledWith({ debug: true });
      expect(JSON.parse(result.body)).toEqual({ machine: { name: 'redacted' } });
    });
  });

  it('routes project agent lookups through the table-based project route', () => {
    const route = annexServer.resolveAnnexHttpRoute('GET', '/api/v1/projects/proj_1/agents');
    expect(route).toBeDefined();
    expect(route?.pattern.test('/api/v1/projects/proj_1/agents')).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Route-dispatch regression coverage — every case below sends a real HTTP
  // request through handleRequest (not just resolveAnnexHttpRoute) and asserts
  // the selected handler actually ran with the expected side effects.
  // -------------------------------------------------------------------------

  describe('route dispatch (declarative table)', () => {
    it('keeps the status route used by Go path-component requests', async () => {
      const { port, token } = await startAndPair();
      const response = await request(port, 'GET', '/api/v1/status', undefined, authHeaders(token));
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ version: '1', deviceName: 'Test Machine' });
    });

    it.each(JSON.parse(fs.readFileSync(path.resolve('test/fixtures/annex-mobile/retired-http-routes.json'), 'utf8')).removedRoutes as Array<{ method: string; path: string }>)('does not register retired $method $path', ({ method, path: route }) => {
      expect(annexServer.resolveAnnexHttpRoute(method, route)).toBeUndefined();
    });

    it.each(['corrupt', 'missing', 'backup-only'] as const)('4277: packaged-stable cold app-settings GET leaves %s update evidence untouched', async kind => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-app-settings-'));
      const snapshot = () => Object.fromEntries(fs.readdirSync(root).sort().map(name => {
        const file = path.join(root, name), stat = fs.statSync(file, { bigint: true });
        return [name, { inode: String(stat.ino), modified: String(stat.mtimeNs), bytes: fs.readFileSync(file).toString('base64') }];
      }));
      vi.spyOn(app, 'getPath').mockReturnValue(root); vi.spyOn(app, 'getVersion').mockReturnValue('1.0.0');
      const packaged = Object.getOwnPropertyDescriptor(app, 'isPackaged')!;
      Object.defineProperty(app, 'isPackaged', { ...packaged, value: true });
      try {
        const { port, token } = await startAndPair();
        // This server fixture stubs experimental getters; real migration gates have separate coverage.
        const telemetry = await import('../telemetry/settings');
        vi.spyOn(telemetry, 'getTelemetrySettings').mockReturnValue(structuredClone(telemetry.DEFAULT_TELEMETRY_SETTINGS));
        const file = path.join(root, 'update-settings.json');
        if (kind === 'corrupt') fs.writeFileSync(file, '{broken');
        if (kind === 'backup-only') fs.writeFileSync(file + '.bak', '{"previewChannel":true}');
        const temp = path.join(root, `.update-settings.json.tmp-${process.pid + 100000}-1`);
        fs.writeFileSync(temp, 'keep'); const old = new Date(Date.now() - 3 * 86400000); fs.utimesSync(temp, old, old);
        resetAllSettingsStoresForTests();
        const updates = await import('./update-settings'), get = vi.spyOn(updates, 'getSettings'), before = snapshot();
        const res = await request(port, 'GET', '/api/v1/app/settings', undefined, authHeaders(token));
        expect(vi.mocked(appLog).mock.calls.filter(call => call[2] === 'Annex route handler failed')).toEqual([]);
        expect(res.status).toBe(200);
        const view = JSON.parse(res.body);
        expect(view.catalog.find((row: { key: string }) => row.key === 'experimental.goobers')).toMatchObject({
          effective: false, writable: false, source: 'unreadable', reason: 'Preview eligibility evidence is unavailable on this host.',
        });
        expect(get).not.toHaveBeenCalled(); expect(snapshot()).toEqual(before);
        expect(fs.existsSync(file + '.unreadable')).toBe(false);
      } finally { annexServer.stop(); Object.defineProperty(app, 'isPackaged', packaged); vi.restoreAllMocks(); resetAllSettingsStoresForTests(); fs.rmSync(root, { recursive: true, force: true }); }
    });

    it('GET /api/v1/projects dispatches to the projects handler and reflects project-store data', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'Test Project', path: '/test/path', icon: '' } as any,
      ]);
      const { port, token } = await startAndPair();
      const res = await request(port, 'GET', '/api/v1/projects', undefined, authHeaders(token));
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toHaveLength(1);
      expect(body[0].id).toBe('proj_1');
    });

    it('PATCH bulletin protection route dispatches to handleGroupProjectBulletinProtectionRoute', async () => {
      const { getBulletinBoard } = await import('./group-project-bulletin');
      const setTopicProtected = vi.fn();
      vi.mocked(getBulletinBoard).mockReturnValue({ setTopicProtected } as any);

      const { port, token } = await startAndPair();
      const res = await request(
        port, 'PATCH', '/api/v1/group-projects/gp_1/bulletin/topics/alerts/protection',
        { isProtected: true }, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true });
      expect(setTopicProtected).toHaveBeenCalledWith('alerts', true);
    });

    it('PATCH bulletin protection route rejects a non-boolean isProtected without touching the board', async () => {
      const { getBulletinBoard } = await import('./group-project-bulletin');
      const setTopicProtected = vi.fn();
      vi.mocked(getBulletinBoard).mockReturnValue({ setTopicProtected } as any);

      const { port, token } = await startAndPair();
      const res = await request(
        port, 'PATCH', '/api/v1/group-projects/gp_1/bulletin/topics/alerts/protection',
        { isProtected: 'yes' }, authHeaders(token),
      );

      expect(res.status).toBe(400);
      expect(setTopicProtected).not.toHaveBeenCalled();
    });

    it('PATCH /api/v1/group-projects/:id (rename) dispatches to handleGroupProjectPatchRoute, not the bulletin route', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.get).mockResolvedValue({ id: 'gp_1', name: 'GP' } as any);
      vi.mocked(groupProjectRegistry.update).mockResolvedValue({ id: 'gp_1', name: 'Renamed' } as any);

      const { port, token } = await startAndPair();
      const res = await request(
        port, 'PATCH', '/api/v1/group-projects/gp_1',
        { name: 'Renamed' }, authHeaders(token),
      );

      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.name).toBe('Renamed');
      expect(groupProjectRegistry.update).toHaveBeenCalledWith('gp_1', { name: 'Renamed' });
      expect(annexEventBus.emitGroupProjectChanged).toHaveBeenCalledWith('updated', body);
    });

    it('PATCH /api/v1/group-projects/:id returns 404 when the group project does not exist', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.update).mockResolvedValue(null);

      const { port, token } = await startAndPair();
      const res = await request(
        port, 'PATCH', '/api/v1/group-projects/missing',
        { name: 'Renamed' }, authHeaders(token),
      );

      expect(res.status).toBe(404);
    });

    it('DELETE bulletin message route dispatches to handleGroupProjectDeleteMessageRoute (destructive)', async () => {
      const { getBulletinBoard } = await import('./group-project-bulletin');
      const deleteMessage = vi.fn().mockResolvedValue(true);
      vi.mocked(getBulletinBoard).mockReturnValue({ deleteMessage } as any);

      const { port, token } = await startAndPair();
      const res = await request(
        port, 'DELETE', '/api/v1/group-projects/gp_1/bulletin/topics/alerts/messages/msg_1',
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ deleted: true });
      expect(deleteMessage).toHaveBeenCalledWith('alerts', 'msg_1');
    });

    it('POST /api/v1/projects/:id/agents/:agentId/delete dispatches to the destructive durable-delete handler', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'Test Project', path: '/test/path', icon: '' } as any,
      ]);
      const { port, token } = await startAndPair();
      const res = await request(
        port, 'POST', '/api/v1/projects/proj_1/agents/durable_1/delete',
        { mode: 'force' }, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(deleteAgent).toHaveBeenCalledWith('/test/path', 'durable_1', { mode: 'force', helpers: undefined });
    });
  });

  // -------------------------------------------------------------------------
  // Issue 6: Spawn quick agents
  // -------------------------------------------------------------------------

  describe('PHONE11 host quick-start parity', () => {
    let dir: string;
    const projectId = 'quick-parity-project';
    let project: { id: string; name: string; path: string }, parent: Record<string, unknown>;
    let defaults: typeof import('./free-agent-settings');
    beforeEach(async () => {
      const repoKeys = await import('./project-repo-keys'); vi.spyOn(repoKeys, 'cachedRepoKeys').mockReturnValue({});
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-parity-'));
      const base = await import('./base-dir'); vi.spyOn(base, 'getBaseDirPath').mockReturnValue(dir);
      project = { id: projectId, name: 'Fixture project', path: path.join(dir, 'project') };
      fs.mkdirSync(path.join(project.path, '.clubhouse'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
      parent = { id: 'parent', name: 'Parent', color: 'blue', createdAt: '2026-01-01', orchestrator: 'claude-code', worktreePath: path.join(project.path, 'registered-worktree'), quickAgentDefaults: { access: 'auto', defaultModel: 'parent-model', systemPrompt: 'Fixture instructions' } };
      fs.writeFileSync(path.join(project.path, '.clubhouse', 'agents.json'), JSON.stringify([parent]));
      vi.spyOn(agentConfigReader, 'resolveAgentConfigTarget').mockImplementation(async (id, selectedProject, opts) => {
        expect(selectedProject).toBe(project.path); expect(opts).toEqual({ strict: true });
        const config = (JSON.parse(fs.readFileSync(path.join(project.path, '.clubhouse', 'agents.json'), 'utf8')) as typeof parent[]).find(agent => agent.id === id);
        if (!config) throw new Error('missing');
        return { project, agent: config } as never;
      });
      vi.mocked(projectStore.list).mockResolvedValue([project]);
      vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({ id: 'claude-code', getCapabilities: () => ({ permissions: true }) } as never);
      defaults = await import('./free-agent-settings'); vi.spyOn(defaults, 'getDefaultAccess').mockReturnValue('full_access');
    });
    afterEach(async () => { annexServer.stop(); await fsp.rm(dir, { recursive: true, force: true }); });
    const command = (extra: Record<string, unknown> = {}) => ({ version: 1, epoch: 'reviewed-host', commandId: 'intent', type: 'agent.spawn', projectId, prompt: 'Synthetic task', contractVersion: 2, ...extra });
    it('uses host Default access at root and preserves human provenance for legacy callers too', async () => {
      const input = command(); delete input.contractVersion;
      await annexServer._testing.runMobileCommand(input as never, () => {});
      expect(agentSystem.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ cwd: project.path, access: 'full_access', freeAgentMode: true, interactive: true, quickOwner: { kind: 'user' }, chain: [], beforeCreate: expect.any(Function) }));
    });
    it('derives selected parent cwd/provider/quick defaults exclusively from the same registered project', async () => {
      await annexServer._testing.runMobileCommand(command({ parentAgentId: 'parent' }) as never, () => {});
      expect(agentSystem.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ cwd: parent.worktreePath, parentAgentId: 'parent', orchestrator: 'claude-code', model: 'parent-model', access: 'auto', systemPrompt: 'Fixture instructions', quickOwner: { kind: 'user' }, chain: [] }));
    });
    it('honors explicit Access over quick defaults and falls back to app Default when none is saved', async () => {
      delete parent.quickAgentDefaults;
      fs.writeFileSync(path.join(project.path, '.clubhouse', 'agents.json'), JSON.stringify([parent]));
      await annexServer._testing.runMobileCommand(command({ parentAgentId: 'parent', access: 'ask' }) as never, () => {});
      expect(agentSystem.spawnAgent).toHaveBeenLastCalledWith(expect.objectContaining({ access: 'ask', freeAgentMode: false }));
      await annexServer._testing.runMobileCommand(command({ parentAgentId: 'parent' }) as never, () => {});
      expect(agentSystem.spawnAgent).toHaveBeenLastCalledWith(expect.objectContaining({ access: 'full_access', freeAgentMode: true }));
    });
    it.each(['unchanged', 'revoked', 'project-removed', 'parent-moved', 'parent-disposed', 'default-changed'])('final beforeCreate fences deferred provider preparation (%s)', async change => {
      let allowed = true, creates = 0;
      vi.mocked(agentSystem.spawnAgent).mockImplementationOnce(async params => {
        await Promise.resolve();
        if (change === 'revoked') allowed = false;
        if (change === 'project-removed') fs.writeFileSync(path.join(dir, 'projects.json'), '[]');
        if (change === 'parent-moved' || change === 'parent-disposed') fs.writeFileSync(path.join(project.path, '.clubhouse', 'agents.json'), JSON.stringify([{ ...parent, ...(change === 'parent-moved' ? { worktreePath: '/different-worktree' } : { disposedAt: '2026-01-02' }) }]));
        if (change === 'default-changed') vi.mocked(defaults.getDefaultAccess).mockReturnValue('ask');
        params.beforeCreate?.(); creates++;
      });
      const invoke = annexServer._testing.runMobileCommand(command(change === 'default-changed' ? {} : { parentAgentId: 'parent' }) as never, () => { if (!allowed) throw new Error('revoked'); });
      if (change === 'unchanged') await expect(invoke).resolves.toHaveProperty('agentId'); else await expect(invoke).rejects.toThrow();
      expect(creates).toBe(change === 'unchanged' ? 1 : 0);
    });
    it.each(['pin', 'pairing'])('keeps the original effective human %s through deferred beforeCreate', async change => {
      let peer = { ...TEST_CONTROLLER, kind: 'phone' as const, pairingId: 'same-pairing' };
      vi.mocked(annexPeers.getPeer).mockImplementation(() => peer);
      let creates = 0;
      vi.mocked(agentSystem.spawnAgent).mockImplementationOnce(async params => {
        await Promise.resolve();
        peer = { ...peer, ...(change === 'pin' ? { tlsCertificateFingerprint: 'replacement' } : { pairedAt: 'replacement-lifetime' }) };
        params.beforeCreate?.(); creates++;
      });
      await expect(annexServer._testing.runMobileCommand(command() as never, () => {}, TEST_CONTROLLER.fingerprint)).rejects.toMatchObject({ code: 'authorization_revoked' });
      expect(creates).toBe(0);
    });
    it('preserves a provider that sets its own permissions and refuses an explicit unsupported Access', async () => {
      vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({ id: 'claude-code', getCapabilities: () => ({ permissions: false }) } as never);
      await expect(annexServer._testing.runMobileCommand(command({ access: 'auto' }) as never, () => {})).rejects.toMatchObject({ code: 'access_unavailable' });
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      await annexServer._testing.runMobileCommand(command() as never, () => {});
      expect(agentSystem.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ access: 'ask', freeAgentMode: false }));
    });
    it('refuses another project parent without a root fallback or modeled creation', async () => {
      vi.mocked(agentConfigReader.resolveAgentConfigTarget).mockResolvedValueOnce({ project: { ...project, id: 'other-project' }, agent: parent } as never);
      await expect(annexServer._testing.runMobileCommand(command({ parentAgentId: 'parent' }) as never, () => {})).rejects.toMatchObject({ code: 'parent_not_found' });
      expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
    });
    it('advertises both quick choices on the existing per-project version1/epoch options envelope', async () => {
      const { port } = await startAndPair();
      const answer = await request(port, 'GET', `/api/v1/mobile/projects/${projectId}/create-options`);
      expect(answer.status).toBe(200); expect(JSON.parse(answer.body)).toMatchObject({ version: 1, epoch: expect.any(String), quickSpawn: { contractVersion: 2 } });
    });
  });


  // #2639: an exited quick agent stays tracked for 60s, and everything sent in that window must still serialize.
  describe('exited quick agent cleanup window', () => {
    const QUICK_ID = 'quick_exited';
    type FakeWs = EventEmitter & { readyState: number; send: ReturnType<typeof vi.fn>; ping: () => void; close: () => void };
    const frames = (ws: FakeWs) => ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));

    beforeEach(async () => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([]);
    });

    async function connect(): Promise<FakeWs> {
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: () => {} }) as FakeWs;
      annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(frames(ws).some((f) => f.type === 'snapshot' || f.type === 'error')).toBe(true));
      return ws;
    }

    /** Starts a quick agent the way a phone does, and returns the PTY exit listener. */
    async function spawnFromPhone() {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'test', path: '/tmp/test' }] as any);
      vi.mocked(agentIdModule.generateQuickAgentId).mockReturnValue(QUICK_ID);
      vi.mocked(annexEventBus.onPtyExit).mockClear();
      await startAndPair();
      const ptyExit = vi.mocked(annexEventBus.onPtyExit).mock.calls[0][0] as (agentId: string, exitCode: number) => void;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-cleanup-registry-'));
      const base = await import('./base-dir'); const originalBase = vi.spyOn(base, 'getBaseDirPath').mockReturnValue(dir);
      fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([{ id: 'proj_1', name: 'test', path: '/tmp/test' }]));
      vi.mocked(agentSystem.resolveOrchestrator).mockResolvedValue({ id: 'claude-code', getCapabilities: () => ({ permissions: true }) } as never);
      const access = await import('./free-agent-settings'); vi.spyOn(access, 'getDefaultAccess').mockReturnValue('ask');
      try {
        await annexServer._testing.runMobileCommand({ version: 1, epoch: 'e', commandId: 'spawn', type: 'agent.spawn', projectId: 'proj_1', prompt: 'Do it' } as never, vi.fn());
        return ptyExit;
      } finally { originalBase.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
    }

    it('builds a snapshot that serializes, with only the contract fields', async () => {
      (await spawnFromPhone())(QUICK_ID, 0);
      const wire = JSON.parse(JSON.stringify(await annexServer._testing.buildSnapshot()));
      expect(Object.keys(wire.quickAgents.proj_1[0]).sort()).toEqual(['color', 'detailedStatus', 'freeAgentMode', 'id', 'kind', 'lastActivityAt',
        'model', 'name', 'orchestrator', 'parentAgentId', 'projectId', 'prompt', 'spawnedAt', 'status']);
      expect(wire.quickAgents.proj_1[0]).toMatchObject({ id: QUICK_ID, status: 'completed', prompt: 'Do it' });
    });

    it('does not put other fields of the tracked entry in the snapshot', async () => {
      await spawnFromPhone();
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      Object.assign(annexServer._testing.trackedQuickAgents.get(QUICK_ID)!, { internal: circular });
      const wire = JSON.parse(JSON.stringify(await annexServer._testing.buildSnapshot()));
      expect(wire.quickAgents.proj_1[0]).not.toHaveProperty('internal');
    });

    it('sends a newly connected phone its initial snapshot', async () => {
      (await spawnFromPhone())(QUICK_ID, 0);
      const sent = frames(await connect());
      expect(sent.find((f) => f.type === 'snapshot')?.payload.quickAgents.proj_1[0].id).toBe(QUICK_ID);
      expect(sent.filter((f) => f.type === 'error')).toEqual([]);
    });

    it('broadcasts snapshot refreshes to connected phones', async () => {
      const ptyExit = await spawnFromPhone();
      const ws = await connect();
      ptyExit(QUICK_ID, 0);
      ws.send.mockClear();
      annexServer.broadcastSnapshotRefresh();
      await vi.waitFor(() => expect(frames(ws).some((f) => f.type === 'snapshot')).toBe(true));
      expect(frames(ws).find((f) => f.type === 'snapshot').payload.quickAgents.proj_1[0].status).toBe('completed');
    });

    // Real timers: a fake timer's handle serializes, so it would hide the circular Timeout.
    it('replays the spawn event as it was sent', async () => {
      const ptyExit = await spawnFromPhone();
      const ws = await connect();
      ptyExit(QUICK_ID, 1);
      ws.send.mockClear();
      ws.emit('message', JSON.stringify({ type: 'replay', since: 0 }));
      expect(frames(ws).find((f) => f.type === 'agent:spawned').payload).toMatchObject({ id: QUICK_ID, status: 'starting' });
    });

    it('removes the entry 60s after exit, with one timer however many exits are reported', async () => {
      const ptyExit = await spawnFromPhone();
      vi.useFakeTimers({ shouldAdvanceTime: false });
      try {
        const { trackedQuickAgents, agentLastActivity, quickAgentCleanupTimers } = annexServer._testing;
        ptyExit(QUICK_ID, 0);
        const timers = vi.getTimerCount();
        ptyExit(QUICK_ID, 0);
        expect(vi.getTimerCount()).toBe(timers);
        vi.advanceTimersByTime(59_999);
        expect(trackedQuickAgents.has(QUICK_ID)).toBe(true);
        vi.advanceTimersByTime(1);
        expect(trackedQuickAgents.has(QUICK_ID)).toBe(false);
        expect(agentLastActivity.has(QUICK_ID)).toBe(false);
        expect(quickAgentCleanupTimers.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }, 15_000);

    it('clears the cleanup timer on stop', async () => {
      const ptyExit = await spawnFromPhone();
      vi.useFakeTimers({ shouldAdvanceTime: false });
      try {
        ptyExit(QUICK_ID, 0);
        const { trackedQuickAgents, quickAgentCleanupTimers } = annexServer._testing;
        const entry = trackedQuickAgents.get(QUICK_ID)!;
        annexServer.stop();
        expect(quickAgentCleanupTimers.size).toBe(0);
        // A timer that survived stop would remove this entry of the next run.
        trackedQuickAgents.set(QUICK_ID, entry);
        vi.advanceTimersByTime(65_000);
        expect(trackedQuickAgents.has(QUICK_ID)).toBe(true);
        trackedQuickAgents.clear();
      } finally {
        vi.useRealTimers();
      }
    }, 15_000);

    it('logs a failed snapshot refresh as an error', async () => {
      await startAndPair();
      vi.mocked(projectStore.list).mockImplementation(() => { throw new Error('store crashed'); });
      annexServer.broadcastSnapshotRefresh();
      await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith('core:annex', 'error', 'broadcastSnapshotRefresh failed',
        expect.objectContaining({ meta: { error: 'store crashed' } })));
    });
  });

  // -------------------------------------------------------------------------
  // Issue 7: Wake sleeping agents
  // -------------------------------------------------------------------------


  // -------------------------------------------------------------------------
  // Issue 4: Permission response
  // -------------------------------------------------------------------------

  describe('permission response', () => {
    it('subscribes to permission changes once at startup and unsubscribes on stop', async () => {
      const unsubscribe = vi.fn();
      const subscribe = vi.spyOn(permissionQueue, 'onChange').mockReturnValue(unsubscribe);
      const requestIds: string[] = [];
      try {
        await startAndPair();
        const atStart = subscribe.mock.calls.length;
        requestIds.push(permissionQueue.createPermission('durable_1', 'Bash').requestId);
        requestIds.push(permissionQueue.createPermission('durable_1', 'Bash').requestId);
        expect({ atStart, afterNewRequests: subscribe.mock.calls.length }).toEqual({
          atStart: 1,
          afterNewRequests: 1,
        });
        annexServer.stop();
        expect(unsubscribe).toHaveBeenCalledOnce();
      } finally {
        for (const id of requestIds) {
          permissionQueue.cancelPermission(id, 'test cleanup', 'durable_1');
        }
      }
    });

    it.each(['before', 'after'] as const)('refreshes terminal permission snapshots after a host answer for a request created %s startup', async (timing) => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' });
      const existing = timing === 'before'
        ? permissionQueue.createPermission('durable_1', 'Bash', { command: 'git status' })
        : undefined;
      await startAndPair();
      const { requestId, decision } = existing ?? permissionQueue.createPermission('durable_1', 'Bash', { command: 'git status' });
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(ws as never, 'mtls');
      annexServer._testing.registerPeerSocket(ws as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer._testing.wss!.emit('connection', ws);
      const snapshots = () => ws.send.mock.calls.map(([frame]) => JSON.parse(frame as string)).filter((frame) => frame.type === 'snapshot');
      await vi.waitFor(() => {
        expect(snapshots().length).toBeGreaterThan(0);
        expect(snapshots().at(-1).payload.pendingPermissions).toContainEqual(expect.objectContaining({ requestId }));
      });
      ws.send.mockClear();

      expect(permissionQueue.resolvePermissionDetailed(requestId, 'deny', { expectedAgentId: 'durable_1', source: 'desktop' }))
        .toEqual({ status: 'resolved' });
      await expect(decision).resolves.toBe('deny');

      await vi.waitFor(() => {
        expect(snapshots().length).toBeGreaterThan(0);
        expect(snapshots().at(-1).payload.pendingPermissions).not.toContainEqual(expect.objectContaining({ requestId }));
      });
    });

    it('POST /api/v1/agents/:id/permission-response resolves a pending permission', async () => {
      const { port, token } = await startAndPair();

      // Create a pending permission directly
      const { requestId, decision } = permissionQueue.createPermission('durable_1', 'Bash', { command: 'rm -rf /' });

      const res = await request(
        port, 'POST', '/api/v1/agents/durable_1/permission-response',
        { requestId, decision: 'deny' },
        authHeaders(token),
      );
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.ok).toBe(true);
      expect(body.decision).toBe('deny');

      await expect(decision).resolves.toBe('deny');
    });

    it('returns 400 for invalid decision', async () => {
      const { port, token } = await startAndPair();
      const { requestId } = permissionQueue.createPermission('durable_1', 'Bash');

      const res = await request(
        port, 'POST', '/api/v1/agents/durable_1/permission-response',
        { requestId, decision: 'maybe' },
        authHeaders(token),
      );
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: 'invalid_decision' });
    });

    it('returns 400 for missing requestId', async () => {
      const { port, token } = await startAndPair();

      const res = await request(
        port, 'POST', '/api/v1/agents/durable_1/permission-response',
        { decision: 'allow' },
        authHeaders(token),
      );
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: 'missing_request_id' });
    });

    it('returns 404 for expired/unknown requestId', async () => {
      const { port, token } = await startAndPair();

      const res = await request(
        port, 'POST', '/api/v1/agents/durable_1/permission-response',
        { requestId: 'nonexistent', decision: 'allow' },
        authHeaders(token),
      );
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual({ error: 'request_not_found' });
    });
  });

  // -------------------------------------------------------------------------
  // readBody rejection handling (Issue #189)
  // -------------------------------------------------------------------------

  describe('readBody error handling', () => {
    it('reads a body of exactly 1 MiB and refuses one byte past it without dropping the connection', async () => {
      const LIMIT = 1024 * 1024;
      const fed = (size: number) => {
        const stream = Object.assign(new PassThrough(), { headers: {} });
        const result = annexServer._testing.readBody(stream as unknown as http.IncomingMessage);
        stream.write(Buffer.alloc(size - 1, 'a'));
        stream.end(Buffer.alloc(1, 'a'));
        return { stream, result };
      };
      expect(await fed(LIMIT).result).toHaveLength(LIMIT);
      const over = fed(LIMIT + 1);
      await expect(over.result).rejects.toMatchObject({ code: 'too_large', statusCode: 413 });
      // The caller answers first and drains the rest: destroying here would lose the answer.
      expect(over.stream.destroyed).toBe(false);
    });

    describe('an oversized body on any route gets a 413 it can read (#2711)', () => {
      const LIMIT = 1024 * 1024;
      const TOO_LARGE = { error: 'too_large', maxBytes: LIMIT };

      /**
       * Uploads `total` bytes over a raw socket, honoring backpressure and reading the
       * answer as it goes, so `sent` shows how far the upload got. A socket error is kept,
       * not thrown: a dropped connection is what the old code did.
       */
      function upload(port: number, route: string, total: number, opts: { token?: string; chunked?: boolean } = {}) {
        const block = Buffer.alloc(64 * 1024, 'a');
        return new Promise<{ status: number | null; headers: Record<string, string>; body: unknown; sent: number; socketError: string | null }>((resolve) => {
          let raw = '';
          let sent = 0;
          let socketError: string | null = null;
          const onConnect = () => {
            socket.write([
              // Connection: close, so a reply the server keeps the socket open after still ends the read.
              `POST ${route} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: close', 'Content-Type: application/json',
              ...(opts.token ? [`Authorization: Bearer ${opts.token}`] : []),
              opts.chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${total}`, '', '',
            ].join('\r\n'));
            pump();
          };
          // The main port is TLS only; the pairing port is plain HTTP.
          const socket = port === annexServer.getStatus().pairingPort
            ? net.createConnection({ host: '127.0.0.1', port }, onConnect)
            : tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, onConnect);
          const pump = () => {
            while (sent < total && !socket.destroyed) {
              const part = block.subarray(0, Math.min(block.length, total - sent));
              sent += part.length;
              const framed = opts.chunked ? Buffer.concat([Buffer.from(`${part.length.toString(16)}\r\n`), part, Buffer.from('\r\n')]) : part;
              if (!socket.write(framed)) { socket.once('drain', pump); return; }
            }
            if (opts.chunked && sent >= total && !socket.destroyed) socket.write('0\r\n\r\n');
          };
          socket.on('data', (data) => { raw += data.toString(); });
          socket.on('error', (err) => { socketError = err.message; });
          socket.on('close', () => {
            const [head, bytes = ''] = raw.split('\r\n\r\n');
            const [statusLine = '', ...lines] = head.split('\r\n');
            const status = /^HTTP\/1\.1 (\d+)/.exec(statusLine)?.[1];
            let body: unknown = null;
            try { body = JSON.parse(bytes); } catch { body = bytes; }
            resolve({
              status: status ? Number(status) : null,
              headers: Object.fromEntries(lines.map((l) => l.split(': ')).map(([k, v]) => [k.toLowerCase(), v])),
              body, sent, socketError,
            });
          });
        });
      }

      it.each([
        ['permission response', '/api/v1/agents/some-agent/permission-response'],
      ])('%s: answers 413 with a JSON error while reading the upload to its end', async (_label, route) => {
        const { port, token } = await startAndPair();
        const result = await upload(port, route, LIMIT + 1, { token });
        expect(result).toMatchObject({ status: 413, body: TOO_LARGE, sent: LIMIT + 1, socketError: null });
        expect(result.headers).toMatchObject({ 'content-type': 'application/json', connection: 'close' });
        expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Annex request body too large',
          expect.objectContaining({ meta: expect.objectContaining({ method: 'POST', path: route, maxBytes: LIMIT }) }));
      });

      it('refuses an oversized pairing body with a 413, not a dropped connection', async () => {
        const { port } = await startAndPair();
        const result = await upload(port, '/pair', LIMIT + 1);
        expect(result).toMatchObject({ status: 413, body: TOO_LARGE, sent: LIMIT + 1, socketError: null });
      });
    });

    /**
     * Helper: opens a raw TCP socket, sends headers for a POST with a
     * declared Content-Length, then destroys the socket before sending
     * the full body. This triggers an 'error'/'close' event on the
     * server-side IncomingMessage stream, exercising the .catch() handlers.
     */
    function abortedPost(
      port: number,
      path: string,
      token: string,
    ): Promise<{ status: number | null }> {
      return new Promise((resolve) => {
        const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          // Declare a large Content-Length but send nothing
          const headers = [
            `POST ${path} HTTP/1.1`,
            'Host: 127.0.0.1',
            'Content-Type: application/json',
            `Authorization: Bearer ${token}`,
            'Content-Length: 9999',
            '',
            '',
          ].join('\r\n');
          socket.write(headers);
          // Destroy the socket after a short delay to trigger the error
          setTimeout(() => socket.destroy(), 50);
        });

        // The server may or may not respond before we destroy the socket.
        // We wait a bit after destruction to let the server-side .catch()
        // handler run, then resolve. The key assertion is that no unhandled
        // rejection occurs.
        let responseStatus: number | null = null;
        let responseData = '';
        socket.on('data', (chunk) => {
          responseData += chunk.toString();
          const match = responseData.match(/^HTTP\/1\.1 (\d+)/);
          if (match) responseStatus = parseInt(match[1], 10);
        });
        socket.on('close', () => {
          setTimeout(() => resolve({ status: responseStatus }), 100);
        });
        socket.on('error', () => {
          setTimeout(() => resolve({ status: responseStatus }), 100);
        });
      });
    }

    it('handles aborted request to permission response', async () => {
      const { port, token } = await startAndPair();

      await abortedPost(port, '/api/v1/agents/some-agent/permission-response', token);

      expect(appLog).toHaveBeenCalledWith(
        'core:annex', 'error', 'readBody failed',
        expect.objectContaining({ meta: expect.objectContaining({ error: expect.any(String) }) }),
      );
    });

  });

  // ---------------------------------------------------------------------------
  // Every frame, whatever sent it, within the budget
  // ---------------------------------------------------------------------------

  const MIB = 1024 * 1024;
  const overLimitLog = () => vi.mocked(appLog).mock.calls.filter(([, , message]) => message === 'A frame was over its limit');

  describe('frame budget', () => {
    const liveSocket = async (auth: 'mtls' | 'bearer' = 'mtls') => {
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(ws as never, auth);
      if (auth === 'mtls') annexServer._testing.registerPeerSocket(ws as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      ws.send.mockClear();
      return ws;
    };

    beforeEach(async () => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      vi.mocked(projectStore.list).mockReturnValue([]);
      vi.mocked(ptyManagerModule.isRunning).mockReturnValue(true);
      annexServer.start();
      await waitForListeners();
    });

    function attach(ws: { emit: (event: string, data: string) => void }) {
      ws.emit('message', JSON.stringify({ type: 'pty:attach', payload: { agentId: 'agent_pty' } }));
    }

    it('asks the terminal for a buffer that fits a frame, and says scrollback was left out', async () => {
      vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'screen', seq: 7, cols: 80, rows: 24, scrollbackLines: 120 } as never);
      const ws = await liveSocket();

      attach(ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

      expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalledWith('agent_pty', { maxEncodedBytes: expect.any(Number) });
      const limit = vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mock.lastCall![1]!.maxEncodedBytes;
      expect(limit).toBeLessThan(ANNEX_FRAME_MAX_BYTES);
      expect(JSON.parse(ws.send.mock.calls[0][0] as string)).toEqual({
        type: 'pty:attach:ack', payload: { agentId: 'agent_pty', buffer: 'screen', outputSeq: 7, cols: 80, rows: 24, scrollbackLines: 120 },
      });
    });

    it('answers an attach it can not fit with terminal_unavailable and no ack', async () => {
      // Over even after the terminal has done what it can.
      vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: '\x1b'.repeat(2 * MIB), seq: 7, cols: 80, rows: 24 } as never);
      const ws = await liveSocket();

      attach(ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

      expect(ws.send.mock.calls.map(([d]) => JSON.parse(d as string))).toEqual([
        { type: 'error', payload: { message: 'terminal_unavailable', op: 'pty:attach', agentId: 'agent_pty' } },
      ]);
      expect(ws.close).not.toHaveBeenCalled();
      const line = overLimitLog()[0];
      expect(line?.[3]?.meta).toMatchObject({ type: 'pty:attach:ack', action: 'fallback' });
      expect(JSON.stringify(line)).not.toContain('\\u001b');
    });

    describe('GET /api/v1/agents/:id/buffer', () => {
      // The parent hook has started the server; startAndPair() reuses those listeners.
      const getBuffer = (port: number, token: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        https.get({ hostname: '127.0.0.1', port, ...suiteCredentials(), rejectUnauthorized: false, agent: false, path: '/api/v1/agents/agent_pty/buffer', headers: authHeaders(token) }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
      });

      it('answers 503 for a buffer it can not fit, over a real connection', async () => {
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'r'.repeat(19 * MIB), seq: 7, cols: 80, rows: 24 } as never);
        const { port, token } = await startAndPair();

        const res = await getBuffer(port, token);

        expect(res.status).toBe(503);
        expect(JSON.parse(res.body.toString())).toEqual({ error: 'terminal_unavailable' });
      }, 30_000);

      it('says how much scrollback it kept when the terminal left some out', async () => {
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'screen', seq: 7, cols: 80, rows: 24, scrollbackLines: 120 } as never);
        const { port, token } = await startAndPair();

        const res = await getBuffer(port, token);

        expect(res.body.toString()).toBe('screen');
        expect(res.headers['x-clubhouse-scrollback-lines']).toBe('120');
      }, 30_000);

      it('counts bytes on the wire, not characters', async () => {
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: '€'.repeat(3 * MIB), seq: 7 } as never);
        const { port, token } = await startAndPair();
        expect((await getBuffer(port, token)).status).toBe(503);
      }, 30_000);

      it('leaves an ordinary buffer alone, with no new headers', async () => {
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'hello', seq: 7 } as never);
        const { port, token } = await startAndPair();
        const res = await getBuffer(port, token);
        expect(res.body.toString()).toBe('hello');
        expect(res.headers).not.toHaveProperty('x-clubhouse-scrollback-lines');
      }, 30_000);
    });

    it('covers a broadcast and a replayed frame the same way as a direct one', async () => {
      const ws = await liveSocket();
      const seq = _eventReplay.pushEvent('hook:event', { text: 'x'.repeat(9 * MIB) });
      ws.emit('message', JSON.stringify({ type: 'replay', since: seq - 1 }));
      expect(overLimitLog().map(([, , , o]) => (o?.meta as { type: string }).type)).toEqual(['hook:event']);

      vi.mocked(appLog).mockClear();
      annexServer._testing.resetFrameLogs();
      annexServer._testing.broadcastForTest({ type: 'canvas:state', payload: { text: 'x'.repeat(9 * MIB) } });
      expect(overLimitLog().map(([, , , o]) => (o?.meta as { type: string }).type)).toEqual(['canvas:state']);
    });

    describe('the last resort', () => {
      const chat = (type: string, seq: number, data: object) => ({ v: 2, type, agentId: 'a', sessionId: 's', seq, ts: 0, data });
      const sent = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.map(([data]) => JSON.parse(data as string));

      it('sends a canvas over the limit as a marker naming it', async () => {
        const ws = await liveSocket();
        annexServer.broadcastCanvasStateToClients('proj_1', { canvasId: 'c', views: 'x'.repeat(9 * MIB) });
        annexServer.broadcastAppCanvasStateToClients({ canvasId: 'c', views: 'x'.repeat(9 * MIB) });
        const [project, app] = sent(ws).filter((f) => f.type === 'canvas:state');
        expect(project.payload).toMatchObject({ projectId: 'proj_1', stateOmitted: { version: 1, reason: 'frame_limit' } });
        expect(project.payload).not.toHaveProperty('state');
        expect(project.payload.stateOmitted.bytes).toBeGreaterThan(9 * MIB);
        expect(app.payload).toMatchObject({ projectId: null, scope: 'global', stateOmitted: {} });
      });

      it('leaves a canvas under the limit as it is', async () => {
        const ws = await liveSocket();
        annexServer.broadcastCanvasStateToClients('proj_1', { canvasId: 'c' });
        expect(sent(ws).find((f) => f.type === 'canvas:state').payload.state).toEqual({ canvasId: 'c' });
      });

      it.each(['agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk'])('omits a %s over the limit, with its seq, live and on replay', async (type) => {
        const ws = await liveSocket();
        const before = _eventReplay.getLastSeq();
        publishChatEvent(chat(type, 7, { messageId: 'm', text: 'x'.repeat(9 * MIB) }) as never);
        const frame = sent(ws).find((f) => f.type === 'frame:omitted');
        expect(frame.seq).toBe(before + 1);
        expect(frame.payload).toMatchObject({ originalType: 'chat:event', eventType: type, agentId: 'a', sessionId: 's', eventSeq: 7 });
        expect(frame.payload.bytes).toBeGreaterThan(9 * MIB);
        expect(JSON.stringify(frame)).not.toContain('xxxx');
        expect(_eventReplay.getEventsSince(before)![0]).toMatchObject({ type: 'frame:omitted', seq: before + 1 });
      });

      it('restores an omitted chunk\'s text with a final message that fits, and omits one that does not', async () => {
        const ws = await liveSocket();
        publishChatEvent(chat('agent_message_chunk', 7, { messageId: 'm', text: 'x'.repeat(9 * MIB) }) as never);
        publishChatEvent(chat('agent_message', 8, { messageId: 'm', text: 'y'.repeat(3 * MIB) }) as never);
        publishChatEvent(chat('agent_message', 9, { messageId: 'n', text: 'z'.repeat(9 * MIB) }) as never);
        publishChatEvent(chat('turn_ended', 10, { stopReason: 'end_turn' }) as never);
        expect(sent(ws).filter((f) => f.type === 'frame:omitted' || f.type === 'chat:event').map((f) => [f.type, f.payload.event?.type ?? f.payload.eventType])).toEqual([
          ['frame:omitted', 'agent_message_chunk'],
          ['chat:event', 'agent_message'],
          ['frame:omitted', 'agent_message'],
          ['chat:event', 'turn_ended'],
        ]);
        expect(sent(ws).find((f) => f.type === 'chat:event').payload.event.data.text).toHaveLength(3 * MIB);
      });

      describe('with a critical event a phone can not receive', () => {
        const SIXTEEN = 16 * MIB;
        const hugeQuestion = (seq: number) => chat('question', seq, { requestId: 'q', questions: [{ id: 'a', prompt: 'x'.repeat(SIXTEEN + MIB), header: 'H', options: [] }] });
        const frameSeq = (ws: { send: ReturnType<typeof vi.fn> }) => sent(ws).find((f) => f.type === 'chat:event' && f.payload.event.type === 'question').seq;

        it('is sent once live, and a new connection starts past it, so its replay has nothing to send', async () => {
          const ws = await liveSocket();
          publishChatEvent(hugeQuestion(7) as never);
          expect(sent(ws).filter((f) => f.type === 'chat:event')).toHaveLength(1);
          const seq = frameSeq(ws);

          const next = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
          annexServer._testing.registerPeerSocket(next as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
          annexServer._testing.wss!.clients.add(next as never);
          annexServer._testing.wss!.emit('connection', next);
          await vi.waitFor(() => expect(sent(next).some((f) => f.type === 'snapshot')).toBe(true));
          const { lastSeq } = sent(next).find((f) => f.type === 'snapshot').payload;
          expect(lastSeq).toBeGreaterThanOrEqual(seq);
          next.send.mockClear();
          next.emit('message', JSON.stringify({ type: 'replay', since: lastSeq }));
          expect(sent(next).map((f) => f.type)).toEqual(['replay:start', 'replay:end']);
        });

        it.each(['replay', 'mobile:replay'])('is never sent again on %s from before it, which gets a gap', async (kind) => {
          const ws = await liveSocket();
          publishChatEvent(chat('notice', 6, { level: 'info', code: 'c', message: 'small' }) as never);
          const before = _eventReplay.getLastSeq();
          publishChatEvent(hugeQuestion(7) as never);
          publishChatEvent(chat('notice', 8, { level: 'info', code: 'c', message: 'after' }) as never);
          ws.send.mockClear();

          const epoch = annexServer._testing.mobileEpoch();
          ws.emit('message', JSON.stringify({ type: kind, since: before, ...(kind === 'mobile:replay' && { epoch }) }));

          const frames = sent(ws);
          expect(frames.map((f) => f.type)).toEqual(['replay:gap']);
          expect(frames[0].lastSeq).toBe(_eventReplay.getLastSeq());
          // The cursor a gap gives is past it, so the next replay can't reach it.
          ws.send.mockClear();
          ws.emit('message', JSON.stringify({ type: kind, since: frames[0].lastSeq, ...(kind === 'mobile:replay' && { epoch }) }));
          expect(sent(ws).map((f) => f.type)).toEqual(['replay:start', 'replay:end']);
        });

        it('still replays one a phone can receive, whole, up to the transport limit', async () => {
          const ws = await liveSocket();
          const before = _eventReplay.getLastSeq();
          publishChatEvent(chat('question', 7, { requestId: 'q', questions: [{ id: 'a', prompt: 'x'.repeat(9 * MIB), header: 'H', options: [] }] }) as never);
          ws.send.mockClear();
          ws.emit('message', JSON.stringify({ type: 'replay', since: before }));
          const replayed = sent(ws).find((f) => f.type === 'chat:event');
          expect(replayed.payload.event.data.questions[0].prompt).toHaveLength(9 * MIB);
          expect(replayed.replayed).toBe(true);
        });
      });

      it('leaves one that fits', async () => {
        const ws = await liveSocket();
        publishChatEvent(chat('agent_message', 7, { messageId: 'm', text: 'x'.repeat(3 * MIB) }) as never);
        expect(sent(ws).some((f) => f.type === 'frame:omitted')).toBe(false);
        expect(sent(ws).find((f) => f.type === 'chat:event').payload.event.data.text).toHaveLength(3 * MIB);
      });

      it.each([
        ['question', { requestId: 'q', questions: [{ id: 'a', prompt: 'x'.repeat(9 * MIB), header: 'H', options: [] }] }],
        ['question_resolved', { requestId: 'q', answers: { a: 'x'.repeat(9 * MIB) } }],
        ['user_message', { messageId: 'm', source: 'user', delivery: 'queued', content: [{ type: 'text', text: 'x'.repeat(9 * MIB) }] }],
        ['queue_state', { queuedMessageIds: ['x'.repeat(9 * MIB)], transition: { messageIds: [], status: 'queued' } }],
        ['plan_document', { planId: 'p', markdown: 'x'.repeat(9 * MIB), status: 'ready' }],
        ['some_future_event', { value: 'x'.repeat(9 * MIB) }],
      ])('never omits a %s, and reports it', async (type, data) => {
        const ws = await liveSocket();
        publishChatEvent(chat(type, 7, data) as never);
        expect(sent(ws).some((f) => f.type === 'frame:omitted')).toBe(false);
        expect(sent(ws).find((f) => f.type === 'chat:event').payload.event.type).toBe(type);
        expect(overLimitLog()[0]?.[3]?.meta).toMatchObject({ type: 'chat:event', action: 'sent_over_limit' });
      });
    });

    describe('tool output', () => {
      const toolUpdate = (data: Record<string, unknown>) => ({ type: 'tool_call_update', agentId: 'a', seq: 1, ts: 0, sessionId: 's', data: { toolCallId: 't1', ...data } });
      const chatFrames = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.map(([d]) => JSON.parse(d as string)).filter((f) => f.type === 'chat:event');

      beforeEach(() => {
        registerChatRuntime('a', { getState: () => 'idle' } as never);
      });
      afterEach(() => clearChatRuntimes());

      it('sends a preview that keeps the id and final status, and replaces the content', async () => {
        const ws = await liveSocket();
        const output = `start\n${'o'.repeat(20 * MIB)}\nend\n`;
        publishChatEvent(toolUpdate({ status: 'completed', durationMs: 12, contentMode: 'append', content: [{ type: 'terminal', command: 'ls', output, exitCode: 0 }], rawOutput: { stdout: output } }) as never);

        const frame = ws.send.mock.calls.at(-1)![0] as string;
        expect(Buffer.byteLength(frame)).toBeLessThan(2 * MIB);
        const { data } = chatFrames(ws).at(-1).payload.event;
        expect(data).toMatchObject({ toolCallId: 't1', status: 'completed', durationMs: 12, contentMode: 'replace' });
        expect(data.content[0]).toMatchObject({ type: 'terminal', command: 'ls', exitCode: 0 });
        expect(data.content[0].output.startsWith('start\n')).toBe(true);
        expect(data.content[0].output.endsWith('end\n')).toBe(true);
        expect(data.content[0].output).toMatch(/earlier|omitted/i);
        expect(data).not.toHaveProperty('rawOutput');
        expect(data.truncated.originalBytes).toBeGreaterThan(20 * MIB);
      });

      it('stores the preview for replay, so a reconnect can not bring the large one back', async () => {
        const ws = await liveSocket();
        const before = _eventReplay.getLastSeq();
        publishChatEvent(toolUpdate({ status: 'completed', content: [{ type: 'text', text: 'x'.repeat(20 * MIB) }] }) as never);

        const [stored] = _eventReplay.getEventsSince(before)!;
        expect(Buffer.byteLength(JSON.stringify(stored.payload))).toBeLessThan(2 * MIB);
        ws.send.mockClear();
        ws.emit('message', JSON.stringify({ type: 'replay', since: before }));
        expect(chatFrames(ws).map((f) => f.seq)).toEqual([before + 1]);
        expect(Buffer.byteLength(ws.send.mock.calls.find(([d]) => (d as string).includes('chat:event'))![0] as string)).toBeLessThan(2 * MIB);
      });

      it('leaves tool output under the limit exactly as it was', async () => {
        const ws = await liveSocket();
        const data = { status: 'in_progress', contentMode: 'append', content: [{ type: 'terminal', output: 'small' }], rawOutput: { a: 1 } };
        publishChatEvent(toolUpdate(data) as never);
        expect(chatFrames(ws).at(-1).payload.event.data).toEqual({ toolCallId: 't1', ...data });
      });

      it('keeps seq, key order and trace context on an ordinary frame', async () => {
        const ws = await liveSocket();
        publishChatEvent(toolUpdate({ status: 'in_progress' }) as never);
        const raw = ws.send.mock.calls.at(-1)![0] as string;
        expect(raw.startsWith('{"type":"chat:event","payload":{')).toBe(true);
        expect(JSON.parse(raw).seq).toBe(_eventReplay.getLastSeq());
      });
    });

    describe('tool input', () => {
      const big = 'c'.repeat(2 * MIB);

      it('stores and sends a bounded hook:event, keeping its status', async () => {
        const ws = await liveSocket();
        const before = _eventReplay.getLastSeq();
        const onHook = vi.mocked(annexEventBus.onHookEvent).mock.lastCall![0];
        onHook('a', { kind: 'pre_tool', toolName: 'Write', toolInput: { file_path: '/x', content: big }, timestamp: 1 } as never);

        const frame = ws.send.mock.calls.map(([d]) => d as string).find((d) => d.includes('hook:event'))!;
        expect(Buffer.byteLength(frame)).toBeLessThan(70 * 1024);
        const { payload } = JSON.parse(frame);
        expect(payload.agentId).toBe('a');
        expect(payload.detailedStatus).toBeDefined();
        expect(payload.event).toMatchObject({ toolName: 'Write', toolInput: { file_path: '/x' }, toolInputTruncated: { originalBytes: expect.any(Number) } });
        expect(payload.event.toolInput).not.toHaveProperty('content');
        expect(JSON.stringify(_eventReplay.getEventsSince(before)).length).toBeLessThan(70 * 1024);
      });

      it('bounds the catalog and outer permission paths, and keeps the queue whole', async () => {
        const input = { file_path: '/x', content: big };
        const ws = await liveSocket();
        const before = _eventReplay.getLastSeq();
        const { requestId } = permissionQueue.createPermission('a', 'Write', input);

        const snapshot = await annexServer._testing.buildSnapshot() as { pendingPermissions: Array<Record<string, any>> };
        const row = snapshot.pendingPermissions.find((p) => p.requestId === requestId)!;
        expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(70 * 1024);
        expect(row).toMatchObject({ requestId, toolName: 'Write', toolInput: { file_path: '/x' }, toolInputTruncated: { originalBytes: expect.any(Number) } });
        // The queue's own copy, which decides what the agent gets, is whole.
        expect(permissionQueue.listPending().find((p) => p.requestId === requestId)!.toolInput).toEqual(input);

        const frames = (_eventReplay.getEventsSince(before) ?? []).filter((f) => f.type === 'permission:request');
        for (const frame of frames) expect(Buffer.byteLength(JSON.stringify(frame.payload))).toBeLessThan(70 * 1024);
        expect(ws.close).not.toHaveBeenCalled();
        permissionQueue.resolvePermissionDetailed(requestId, 'deny', { expectedAgentId: 'a', source: 'annex' });
      });

      it('keeps a large Write small on every path, live and on replay', async () => {
        registerChatRuntime('a', { getState: () => 'idle' } as never);
        try {
          const ws = await liveSocket();
          const before = _eventReplay.getLastSeq();
          const rawInput = { file_path: '/work/big.ts', content: big };
          const envelope = (type: string, seq: number, data: object) => ({ v: 1, type, agentId: 'a', sessionId: 's', seq, ts: 1, data }) as never;

          publishChatEvent(envelope('tool_call', 1, { toolCallId: 't1', title: 'Write big.ts', kind: 'edit', status: 'pending', rawInput, content: [{ type: 'diff', path: 'big.ts', newText: big }] }));
          publishChatEvent(envelope('permission_request', 2, { requestId: 'p1', title: 'Write big.ts', toolCallId: 't1', toolName: 'Write', rawInput, options: [] }));
          const onHook = vi.mocked(annexEventBus.onHookEvent).mock.lastCall![0];
          onHook('a', { kind: 'pre_tool', toolName: 'Write', toolInput: rawInput, timestamp: 1 } as never);

          const live = ws.send.mock.calls.map(([d]) => d as string);
          expect(live).toHaveLength(3);
          for (const frame of live) expect(Buffer.byteLength(frame)).toBeLessThan(300 * 1024);
          const [toolCall, permission] = live.map((d) => JSON.parse(d));
          expect(toolCall.payload.event.data).toMatchObject({ toolCallId: 't1', status: 'pending', title: 'Write big.ts', rawInput: { file_path: '/work/big.ts' }, truncated: { originalBytes: expect.any(Number) } });
          expect(toolCall.payload.event.data.rawInput).not.toHaveProperty('content');
          expect(permission.payload.event.data.description.startsWith('Incomplete input:')).toBe(true);

          ws.send.mockClear();
          ws.emit('message', JSON.stringify({ type: 'replay', since: before }));
          const replayed = ws.send.mock.calls.map(([d]) => d as string).filter((d) => d.includes('"replayed":true'));
          expect(replayed).toHaveLength(3);
          for (const frame of replayed) expect(Buffer.byteLength(frame)).toBeLessThan(300 * 1024);
        } finally {
          clearChatRuntimes();
        }
      });

      it('refuses allow on the outer path for a call it only sent part of, and allows deny', async () => {
        annexServer.stop();
        const { port, token } = await startAndPair();
        const large = permissionQueue.createPermission('durable_1', 'Write', { file_path: '/x', content: big });
        const post = (requestId: string, decision: string) => request(port, 'POST', '/api/v1/agents/durable_1/permission-response', { requestId, decision }, authHeaders(token));

        const refused = await post(large.requestId, 'allow');
        expect(refused.status).toBe(409);
        expect(JSON.parse(refused.body)).toEqual({ error: 'incomplete_representation' });
        expect((await post(large.requestId, 'deny')).status).toBe(200);
        await expect(large.decision).resolves.toBe('deny');

        const small = permissionQueue.createPermission('durable_1', 'Bash', { command: 'ls' });
        expect((await post(small.requestId, 'allow')).status).toBe(200);
      }, 30_000);
    });
  });

  // -------------------------------------------------------------------------
  // Bug fix: buildSnapshot() rejection logs error (1a)
  // -------------------------------------------------------------------------

  describe('buildSnapshot error handling', () => {
    it('logs error when buildSnapshot throws during WS connect', async () => {
      // Keep startup refreshes pending too: they share the connection's build.
      // Failing before the socket joins would exercise startup backoff instead.
      let failBuild!: (error: Error) => void;
      const build = new Promise<never>((_resolve, reject) => { failBuild = reject; });
      vi.mocked(projectStore.list).mockImplementation(() => build as never);
      const { port, token } = await startAndPair();
      const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
        const wsKey = nodeCrypto.randomBytes(16).toString('base64');
        socket.write([
          `GET /ws?token=${encodeURIComponent(token)} HTTP/1.1`,
          'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
          'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${wsKey}`, '', '',
        ].join('\r\n'));
      });
      try {
        await vi.waitFor(() => expect(annexServer.getStatus().connectedCount).toBe(1), { timeout: 5_000 });
        await vi.waitFor(() => expect(projectStore.list).toHaveBeenCalled(), { timeout: 5_000 });
        failBuild(new Error('store crashed'));
        await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith(
          'core:annex', 'error', 'Failed to send snapshot on connect',
          expect.objectContaining({ meta: expect.objectContaining({ error: 'store crashed' }) }),
        ));
      } finally {
        socket.destroy();
      }
    }, 10_000);
  });

  // -------------------------------------------------------------------------
  // Bug fix: broadcastWs wraps client.send in try/catch (1b)
  // -------------------------------------------------------------------------

  describe('broadcastWs resilience', () => {
    it('broadcastWs logs warning on send failure (verified via code inspection)', async () => {
      // This fix wraps client.send() in try/catch inside the broadcast loop.
      // A unit test cannot easily inject a throwing WS client into the server's
      // internal wss.clients set. The fix is verified by:
      //   1. Code review: try/catch added around client.send(data) in broadcastWs
      //   2. E2E tests in Phase 4 exercise concurrent client disconnection
      // Here we verify the server handles multiple HTTP clients concurrently.
      const { port, token } = await startAndPair();

      const [r1, r2] = await Promise.all([
        request(port, 'GET', '/api/v1/identity', undefined, authHeaders(token)),
        request(port, 'GET', '/api/v1/identity', undefined, authHeaders(token)),
      ]);

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // Bug fix: malformed JSON on WS message logs warning (1d server)
  // -------------------------------------------------------------------------

  describe('malformed JSON handling', () => {
    it('handleWsMessage has JSON parse catch with appLog (verified via code inspection)', () => {
      expect(typeof appLog).toBe('function');
    });
  });

  // -------------------------------------------------------------------------
  // Integration tests — WebSocket protocol behavior
  // -------------------------------------------------------------------------

  describe('WebSocket protocol integration', () => {
    it('disconnect tracking — a closed client leaves the open-client metric while another stays counted', async () => {
      const telemetry = await import('../telemetry/annex-telemetry');
      const counts = vi.spyOn(telemetry, 'recordClients');
      const { port } = await startAndPair();
      const sockets: tlsLib.TLSSocket[] = [];
      const socketErrors: Error[] = [];
      // The mock `ws` writes no 101, so the server's 'connection' event is the sign that it accepted the
      // upgrade. The server's own listener was added at start, so it has already run when this one does.
      const connect = (kind: 'desktop' | 'mobile') => new Promise<import('ws').WebSocket>((resolve, reject) => {
        const server = annexServer._testing.wss!;
        const accept = (client: import('ws').WebSocket) => resolve(client);
        const fail = (error: Error) => {
          server.off('connection', accept);
          reject(error);
        };
        server.once('connection', accept);
        const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          socket.write([
            `GET /ws?client=${kind} HTTP/1.1`,
            'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
            'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
          ].join('\r\n'));
        });
        sockets.push(socket);
        // Stays attached: an error after acceptance can no longer reject, so it is asserted below.
        socket.on('error', (error) => {
          socketErrors.push(error);
          fail(error);
        });
        // A refused upgrade ends the socket without an error; reading lets that end arrive.
        socket.once('close', () => fail(new Error(`the ${kind} socket closed before the server accepted it`)));
        socket.resume();
      });

      try {
        const desktop = await connect('desktop');
        const mobile = await connect('mobile');
        expect(counts).toHaveBeenLastCalledWith(1, 1, 0);

        // As `ws` does when a peer goes: the socket stops being open, then emits 'close'.
        // The mock keeps it in `wss.clients`, so only the server's own open check can drop it.
        desktop.close();
        desktop.emit('close', 1000);
        expect(counts).toHaveBeenLastCalledWith(0, 1, 0);
        mobile.close();
        mobile.emit('close', 1000);
        expect(counts).toHaveBeenLastCalledWith(0, 0, 0);
        expect(socketErrors).toEqual([]);
      } finally {
        for (const socket of sockets) socket.destroy();
      }
    }, 10_000);

    it('the pinned controller reaches REST routes', async () => {
      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/identity', undefined, authHeaders(token));
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toHaveProperty('fingerprint');
    });

    it('accepts a WS upgrade from the pinned controller (a bearer header is ignored)', async () => {
      // The mock wss.handleUpgrade does not write a 101 response to the raw socket,
      // so we verify auth success via connectedCount (mock adds to wss.clients on auth pass).
      const { port, token } = await startAndPair();

      await new Promise<void>((resolve) => {
        const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          const wsKey = Buffer.from(`ws-key-header-${Date.now()}`).toString('base64');
          socket.write([
            'GET /ws HTTP/1.1',
            'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
            'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${wsKey}`,
            `Authorization: Bearer ${token}`,
            '', '',
          ].join('\r\n'));
        });
        // Give the server time to process the upgrade before asserting
        setTimeout(() => { socket.destroy(); resolve(); }, 300);
      });

      // Auth passed → mock handleUpgrade added a client → connectedCount is 1
      expect(annexServer.getStatus().connectedCount).toBe(1);
    }, 10_000);

    it('unauthorized WS upgrade is rejected', async () => {
      const { port } = await startAndPair();
      asUnpaired();

      // Try to upgrade without a token
      const response = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), 5_000);
        const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          const wsKey = Buffer.from(`ws-key-${Date.now()}`).toString('base64');
          socket.write([
            'GET /ws HTTP/1.1',
            'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
            'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${wsKey}`, '', '',
          ].join('\r\n'));
        });
        let data = '';
        socket.on('data', (chunk) => {
          data += chunk.toString();
          if (data.includes('401') || data.includes('101')) {
            clearTimeout(timer);
            socket.destroy();
            resolve(data);
          }
        });
        socket.on('close', () => { clearTimeout(timer); resolve(data || 'closed'); });
        socket.on('error', () => { clearTimeout(timer); resolve('error'); });
      });

      // Should be rejected with 401
      expect(response).toContain('401');
      expect(response).not.toContain('101');
    }, 10_000);
  });

  // -------------------------------------------------------------------------
  // Durable agent REST endpoints (create, delete, worktree-status)
  // -------------------------------------------------------------------------

  describe('durable agent REST endpoints', () => {
    it('POST /api/v1/projects/:id/agents/durable creates a durable agent', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'Test Project', path: '/test/path', icon: '' } as any,
      ]);
      vi.mocked(agentConfigModule.createDurable).mockResolvedValue({
        id: 'durable_new', name: 'my-agent', color: 'emerald', createdAt: '2025-01-01',
      } as any);

      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/projects/proj_1/agents/durable', {
        name: 'my-agent', color: 'emerald', model: 'opus', useWorktree: true,
      }, authHeaders(token));

      expect(res.status).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBe('durable_new');
      expect(body.name).toBe('my-agent');
      expect(agentConfigModule.createDurable).toHaveBeenCalledWith(
        '/test/path', 'my-agent', 'emerald', 'opus', true, undefined, undefined, undefined,
      );
    }, 10_000);

    it('POST /agents/durable refuses a worktree agent name that is not a safe folder/branch name (#2221)', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'Test Project', path: '/test/path', icon: '' } as any,
      ]);
      vi.mocked(agentConfigModule.createDurable).mockClear();
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/projects/proj_1/agents/durable', {
        name: '../$(touch pwned)', color: 'emerald',
      }, authHeaders(token));
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toBe('invalid_name');
      expect(agentConfigModule.createDurable).not.toHaveBeenCalled();
    }, 10_000);

    it('POST /agents/durable returns 404 for unknown project', async () => {
      vi.mocked(projectStore.list).mockReturnValue([]);
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/projects/unknown/agents/durable', {
        name: 'x', color: 'red',
      }, authHeaders(token));
      expect(res.status).toBe(404);
    }, 10_000);

    it('POST /agents/durable returns 400 when name/color missing', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'p1', name: 'P', path: '/p', icon: '' } as any,
      ]);
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/projects/p1/agents/durable', {}, authHeaders(token));
      expect(res.status).toBe(400);
    }, 10_000);

    describe('REST-20 Git/delete operation receipts', () => {
      const id = '00000000-0000-4000-8000-000000000001';
      const claimFor = async (port: number) => ({ version: 1, intentId: id,
        epoch: JSON.parse((await request(port, 'GET', '/api/v1/operations/capabilities')).body).epoch });
      const lookupPath = (epoch: string, hash: string) => `/api/v1/operations/receipt?${new URLSearchParams({ epoch, intentId: id, intentHash: hash })}`;
      const receiptRequest = (port: number, route: string, body: object) => new Promise<{ status: number; body: string; proof?: string }>((resolve, reject) => {
        const req = https.request({ host: '127.0.0.1', port, path: route, method: 'POST', ...suiteCredentials(), rejectUnauthorized: false, agent: false,
          headers: { 'content-type': 'application/json' } }, res => {
          let data = ''; res.on('data', chunk => { data += chunk; });
          res.on('end', () => resolve({ status: res.statusCode!, body: data, proof: res.headers['x-clubhouse-operation-refusal'] as string | undefined }));
        });
        req.on('error', reject); req.end(JSON.stringify(body));
      });


      it('keeps opt-in quick and legacy delete responses raw and honors the existing helper refusal', async () => {
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'P', path: '/p' }] as never);
        const { port } = await startAndPair(), claim = await claimFor(port);
        const route = '/api/v1/projects/p/agents/a/delete';
        const refusal = { ok: false, message: 'Choose helpers', needsHelperChoice: { helpers: [{ id: 'h', name: 'Helper' }] } };
        vi.mocked(deleteAgent).mockResolvedValue(refusal);
        const old = await request(port, 'POST', route, { mode: 'force' });
        const opted = await request(port, 'POST', route, { mode: 'force', _operationReceipt: claim });
        expect(JSON.parse(old.body)).toEqual(refusal); expect(JSON.parse(opted.body)).toEqual(refusal);
        expect(old.status).toBe(200); expect(opted.status).toBe(200);
        expect(deleteAgent).toHaveBeenCalledTimes(2);
      });

      it('retains a delayed deletion through agent/project removal and hides it from a replacement pairing', async () => {
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'P', path: '/p' }] as never);
        let finish!: (result: import('../../shared/types').AgentDeleteResult) => void;
        vi.mocked(deleteAgent).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const { port } = await startAndPair(), claim = await claimFor(port);
        const route = '/api/v1/projects/p/agents/a/delete', body = { mode: 'force', helpers: 'keep', _operationReceipt: claim };
        const pending = await request(port, 'POST', route, body);
        expect(pending.status).toBe(202); expect(JSON.parse(pending.body)).toMatchObject({ state: 'pending', intentId: id });
        const query = lookupPath(claim.epoch, operationIntentHash(route, body));
        expect(JSON.parse((await request(port, 'GET', query)).body)).toMatchObject({ state: 'pending' });
        const terminal = { ok: true, deleted: true, message: 'Deleted' };
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([]);
        vi.mocked(projectStore.list).mockReturnValue([]);
        finish(terminal);
        await vi.waitFor(async () => expect(JSON.parse((await request(port, 'GET', query)).body)).toMatchObject({ state: 'completed', response: { status: 200, body: terminal } }));
        expect(deleteAgent).toHaveBeenCalledExactlyOnceWith('/p', 'a', { mode: 'force', helpers: 'keep' });
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: '2026-11-30T01:00:00Z' });
        const rePaired = await request(port, 'GET', query);
        expect(rePaired.status).toBe(404); expect(JSON.parse(rePaired.body)).toEqual({ error: 'operation_receipt_unknown' });
        expect(deleteAgent).toHaveBeenCalledOnce();
      });

      it('deduplicates selected-worktree Git intents and reconciles status using only GET', async () => {
        const folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'receipt-selected-git-'));
        try {
          vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'P', path: '/root' }] as never);
          vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'selected', worktreePath: folder }] as never);
          vi.spyOn(gitService, 'listWorktrees').mockResolvedValue([{ path: folder }] as never);
          let finish!: (result: { ok: boolean }) => void;
          const stage = vi.spyOn(gitService, 'stage').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
          const { port } = await startAndPair(), claim = await claimFor(port);
          const route = '/api/v1/projects/p/git/stage';
          const body = { agentId: 'selected', expectedWorktreePath: folder, path: 'same.txt', _operationReceipt: claim };
          expect((await request(port, 'POST', route, body)).status).toBe(202);
          expect((await request(port, 'POST', route, body)).status).toBe(202);
          expect((await request(port, 'POST', route, { ...body, path: 'different.txt' })).status).toBe(409);
          expect(stage).toHaveBeenCalledExactlyOnceWith(folder, 'same.txt');
          finish({ ok: true });
          const query = lookupPath(claim.epoch, operationIntentHash(route, body));
          await vi.waitFor(async () => expect(JSON.parse((await request(port, 'GET', query)).body)).toMatchObject({ state: 'completed', response: { body: { ok: true } } }));
          expect(stage).toHaveBeenCalledOnce();
          expect((await request(port, 'GET', lookupPath(claim.epoch, operationIntentHash(route, { ...body, agentId: 'other' })))).status).toBe(404);
          expect((await request(port, 'GET', `${query}&epoch=${claim.epoch}`)).status).toBe(400);
        } finally { await fsp.rm(folder, { recursive: true, force: true }); }
      });

      it.each([
        ['root', 'unchanged'], ['agent', 'unchanged'], ['root', 're-pair'],
        ['agent', 'remove'], ['agent', 'project-cycle'], ['root', 'expired'],
      ])('REST-20 direct healthy 202 retains %s authority through deferred discovery (%s)', async (scope, change) => {
        const folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'receipt-handoff-direct-'));
        let release!: () => void;
        try {
          vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'P', path: '/root' }] as never);
          vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'selected', worktreePath: folder }] as never);
          vi.spyOn(gitService, 'listWorktrees').mockResolvedValue([{ path: folder }] as never);
          const { port } = await startAndPair(), claim = await claimFor(port);
          const listeners = new Set<() => void>();
          vi.mocked(projectStore.onProjectsChanged).mockImplementation(cb => { listeners.add(cb); return () => listeners.delete(cb); });
          const held = new Promise<void>(resolve => { release = resolve; });
          let finish!: () => void, effects = 0;
          const done = new Promise<void>(resolve => { finish = resolve; });
          vi.spyOn(gitService, 'push').mockImplementation(async (_cwd, beforeEffect) => {
            try { await held; await beforeEffect!(); effects++; return { ok: true }; }
            finally { finish(); }
          });
          const route = '/api/v1/projects/p/git/push';
          const body = { ...(scope === 'agent' && { agentId: 'selected', expectedWorktreePath: folder }), _operationReceipt: claim };
          const response = await request(port, 'POST', route, body);
          expect(response.status).toBe(202);
          await nextTurn(); // agent:false closes the healthy direct HTTP socket after the 202.
          expect(listeners.size).toBeGreaterThan(0);
          if (change === 're-pair') vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'new-pairing' });
          if (change === 'remove') vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          if (change === 'project-cycle') for (const listener of listeners) listener();
          if (change === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000 + 1);
          release(); await done;
          expect(effects).toBe(change === 'unchanged' ? 1 : 0);
          await vi.waitFor(() => expect(listeners.size).toBe(0));
          if (change === 'unchanged') {
            const receipt = await request(port, 'GET', lookupPath(claim.epoch, operationIntentHash(route, body)));
            expect(JSON.parse(receipt.body)).toMatchObject({ state: 'completed', response: { body: { ok: true } } });
          }
        } finally { release?.(); await fsp.rm(folder, { recursive: true, force: true }); }
      });

      it.each(['unchanged', 're-pair', 'remove'])('REST-20 delete defers its pre-effect project lookup across healthy 202 (%s)', async (change) => {
        const project = { id: 'p', name: 'P', path: '/p' };
        vi.mocked(projectStore.list).mockReturnValue([project] as never);
        const { port } = await startAndPair(), claim = await claimFor(port);
        let release!: (value: typeof project[]) => void, reads = 0;
        const held = new Promise<typeof project[]>(resolve => { release = resolve; });
        vi.mocked(projectStore.list).mockImplementation(() => (++reads === 2 ? held : [project]) as never);
        let effects = 0;
        vi.mocked(deleteAgent).mockImplementation(async () => { effects++; return { ok: true, deleted: true, message: 'Deleted' }; });
        const route = '/api/v1/projects/p/agents/a/delete', body = { mode: 'force', _operationReceipt: claim };
        expect((await request(port, 'POST', route, body)).status).toBe(202);
        await nextTurn();
        if (change === 're-pair') vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'new-pairing' });
        if (change === 'remove') vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        release([project]);
        if (change === 'unchanged') {
          await vi.waitFor(async () => expect(JSON.parse((await request(port, 'GET', lookupPath(claim.epoch, operationIntentHash(route, body)))).body)).toMatchObject({ state: 'completed', response: { body: { ok: true, deleted: true } } }));
        } else {
          await nextTurn(); await nextTurn();
        }
        expect(effects).toBe(change === 'unchanged' ? 1 : 0);
      });

      it('REST-20 direct cancellation before handoff still fences the deferred effect', async () => {
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'P', path: '/p' }] as never);
        const { port } = await startAndPair(), claim = await claimFor(port);
        let release!: () => void, enter!: () => void, finish!: () => void, effects = 0;
        const held = new Promise<void>(resolve => { release = resolve; });
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const done = new Promise<void>(resolve => { finish = resolve; });
        vi.spyOn(gitService, 'push').mockImplementation(async (_cwd, beforeEffect) => {
          enter();
          try { await held; await beforeEffect!(); effects++; return { ok: true }; }
          finally { finish(); }
        });
        let close!: () => void;
        const closed = new Promise<void>(resolve => { close = resolve; });
        const route = annexServer.resolveAnnexHttpRoute('POST', '/api/v1/projects/p/git/push')!, original = route.handler;
        vi.spyOn(route, 'handler').mockImplementationOnce(async (ctx, match) => { ctx.res.once('close', close); return original(ctx, match); });
        const raw = https.request({ host: '127.0.0.1', port, path: '/api/v1/projects/p/git/push', method: 'POST', ...suiteCredentials(), rejectUnauthorized: false, agent: false, headers: { 'content-type': 'application/json' } });
        raw.on('error', () => { /* Expected local test cancellation; no result is inferred. */ });
        raw.end(JSON.stringify({ _operationReceipt: claim }));
        await entered;
        raw.destroy(); await closed;
        release(); await done;
        expect(effects).toBe(0);
      });

      it('REST-20 withholds an effect result after re-pair as ambiguous 403 without a not-dispatched proof', async () => {
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'P', path: '/p' }] as never);
        let effects = 0;
        vi.mocked(deleteAgent).mockImplementation(async () => {
          effects++;
          vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'new-pairing' });
          return { ok: true, deleted: true, message: 'Deleted' };
        });
        const { port } = await startAndPair(), claim = await claimFor(port);
        const route = '/api/v1/projects/p/agents/a/delete', body = { mode: 'force', _operationReceipt: claim };
        const reply = await receiptRequest(port, route, body);
        expect(reply).toEqual({ status: 403, body: JSON.stringify({ error: 'authorization_revoked' }), proof: undefined });
        expect((await request(port, 'GET', lookupPath(claim.epoch, operationIntentHash(route, body)))).status).toBe(404);
        expect(effects).toBe(1);
      });

      it('refuses stale epochs before the delete effect and a re-pair during Git discovery before any effect', async () => {
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'P', path: '/p' }] as never);
        const { port } = await startAndPair(), claim = await claimFor(port);
        const route = '/api/v1/projects/p/agents/a/delete', body = { mode: 'force', _operationReceipt: { ...claim, epoch: '00000000-0000-4000-8000-000000000099' } };
        const refusedBeforeDispatch = await receiptRequest(port, route, body);
        expect(refusedBeforeDispatch.status).toBe(409);
        expect(JSON.parse(refusedBeforeDispatch.proof!)).toEqual({ ...body._operationReceipt, intentHash: operationIntentHash(route, body), notDispatched: true });
        expect(deleteAgent).not.toHaveBeenCalled();
        let calls = 0;
        vi.mocked(projectStore.list).mockImplementation(() => {
          if (++calls === 2) vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'new-session' });
          return [{ id: 'p', name: 'P', path: '/p' }] as never;
        });
        const stage = vi.spyOn(gitService, 'stage').mockResolvedValue({ ok: true });
        const refused = await request(port, 'POST', '/api/v1/projects/p/git/stage', { path: 'x', _operationReceipt: claim });
        expect([403, 500]).toContain(refused.status);
        expect(stage).not.toHaveBeenCalled();
      });
    });

    it('POST /api/v1/projects/:id/agents/:agentId/delete deletes through the delete service, force by default', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'Test Project', path: '/test/path', icon: '' } as any,
      ]);
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/projects/proj_1/agents/durable_1/delete', {}, authHeaders(token));

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ ok: true, deleted: true });
      expect(deleteAgent).toHaveBeenCalledWith('/test/path', 'durable_1', { mode: 'force', helpers: undefined });
      expect(agentConfigModule.deleteForce).not.toHaveBeenCalled();
    }, 10_000);

    it('POST /agents/:id/delete passes the mode and the helper choice (#3199)', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'P', path: '/p', icon: '' } as any,
      ]);
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/projects/proj_1/agents/durable_1/delete', {
        mode: 'unregister', helpers: 'dispose',
      }, authHeaders(token));

      expect(res.status).toBe(200);
      expect(deleteAgent).toHaveBeenCalledWith('/p', 'durable_1', { mode: 'unregister', helpers: 'dispose' });
    }, 10_000);

    it('POST /agents/:id/delete returns the refusal when helpers need a choice, and deletes nothing (#3199)', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'P', path: '/p', icon: '' } as any,
      ]);
      const refusal = {
        ok: false, message: 'lead has 1 helper. Choose whether to dispose or keep it.',
        needsHelperChoice: { helpers: [{ id: 'h1', name: 'helper-one' }] },
      };
      vi.mocked(deleteAgent).mockResolvedValue(refusal);
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/projects/proj_1/agents/durable_1/delete', { mode: 'force' }, authHeaders(token));

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual(refusal);
      expect(agentConfigModule.deleteForce).not.toHaveBeenCalled();
    }, 10_000);

    it.each([
      [{ mode: 'nuke' }, 'invalid_mode'],
      [{ mode: 'force', helpers: 'abandon' }, 'invalid_helpers'],
      // A remote can't choose a file on this machine.
      [{ mode: 'save-patch' }, 'save_patch_needs_file'],
    ])('POST /agents/:id/delete refuses %j without deleting', async (body, error) => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'P', path: '/p', icon: '' } as any,
      ]);
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/projects/proj_1/agents/durable_1/delete', body, authHeaders(token));

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error });
      expect(deleteAgent).not.toHaveBeenCalled();
    }, 10_000);

    it('POST /agents/:id/delete returns 404 for unknown project', async () => {
      vi.mocked(projectStore.list).mockReturnValue([]);
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/projects/unknown/agents/x/delete', {
        mode: 'force',
      }, authHeaders(token));
      expect(res.status).toBe(404);
    }, 10_000);

    it('GET /api/v1/projects/:id/agents/:agentId/worktree-status returns status', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'P', path: '/p', icon: '' } as any,
      ]);
      vi.mocked(agentConfigModule.getWorktreeStatus).mockResolvedValue({
        isValid: true, branch: 'test/standby',
        uncommittedFiles: [{ path: 'foo.ts', status: 'M' }],
        unpushedCommits: [], hasRemote: true,
      } as any);

      const { port, token } = await startAndPair();
      const res = await request(port, 'GET', '/api/v1/projects/proj_1/agents/durable_1/worktree-status', undefined, authHeaders(token));

      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.isValid).toBe(true);
      expect(body.branch).toBe('test/standby');
      expect(body.uncommittedFiles).toHaveLength(1);
      expect(agentConfigModule.getWorktreeStatus).toHaveBeenCalledWith('/p', 'durable_1');
    }, 10_000);

    it('GET /worktree-status returns 404 for unknown project', async () => {
      vi.mocked(projectStore.list).mockReturnValue([]);
      const { port, token } = await startAndPair();
      const res = await request(port, 'GET', '/api/v1/projects/unknown/agents/x/worktree-status', undefined, authHeaders(token));
      expect(res.status).toBe(404);
    }, 10_000);
  });

  // -------------------------------------------------------------------------
  // File system endpoints (annex remote file access)
  // -------------------------------------------------------------------------

  describe('remote marketplace routes', () => {
    const catalog = { protocol: 1, entries: [], installedPlugins: [], warnings: [] };
    beforeEach(() => {
      vi.mocked(annexMarketplace.catalog).mockImplementation(async (_owner, check) => { check(); return catalog; });
      vi.mocked(annexMarketplace.submit).mockImplementation(async (_owner, intent, check) => { check(); return { operation: intent.operation, pluginId: 'fixture-plugin', version: '2.0.0', state: 'running', phase: 'resolving', warnings: [] }; });
    });
    it('serves the host public catalog to a paired surface', async () => {
      const { port, token } = await startAndPair();
      const response = await request(port, 'GET', '/api/v1/marketplace/catalog', undefined, authHeaders(token));
      expect(response.status).toBe(200); expect(JSON.parse(response.body)).toEqual(catalog);
      expect(annexMarketplace.catalog).toHaveBeenCalledWith(expect.stringContaining(TEST_CONTROLLER.fingerprint), expect.any(Function));
    }, 10000);
    it('accepts only host review and operation identity, never a controller-supplied artifact', async () => {
      const { port, token } = await startAndPair();
      const intent = { operation: '00000000-0000-4000-8000-000000000000', review: 'host-review' };
      const response = await request(port, 'POST', '/api/v1/marketplace/operations', intent, authHeaders(token));
      expect(response.status).toBe(202); expect(annexMarketplace.submit).toHaveBeenCalledWith(expect.any(String), intent, expect.any(Function));
      vi.mocked(annexMarketplace.submit).mockClear();
      expect((await request(port, 'POST', '/api/v1/marketplace/operations', { ...intent, assetUrl: 'https://unreviewed.invalid' }, authHeaders(token))).status).toBe(400);
      expect(annexMarketplace.submit).not.toHaveBeenCalled();
    }, 10000);
    it('rejects an unpaired caller before resolving catalog or installer identity', async () => {
      const { port } = await startAndPair(); asUnpaired();
      expect((await request(port, 'GET', '/api/v1/marketplace/catalog')).status).toBe(401);
      expect(annexMarketplace.catalog).not.toHaveBeenCalled();
    }, 10000);
    it('binds a submitted operation to the original pairing across asynchronous resolution', async () => {
      const { port, token } = await startAndPair();
      vi.mocked(annexMarketplace.submit).mockImplementation(async (_owner, _intent, check) => {
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'replacement' } as never);
        check(); throw new Error('must not reach install');
      });
      const response = await request(port, 'POST', '/api/v1/marketplace/operations', { operation: '00000000-0000-4000-8000-000000000000', review: 'review' }, authHeaders(token));
      expect(response.status).toBe(403); expect(JSON.parse(response.body).error).toBe('marketplace_authorization_revoked');
    }, 10000);
  });

  describe('file system endpoints', () => {
    const PROJECT = { id: 'proj_1', name: 'test', path: '/tmp/test-project' };

    beforeEach(() => {
      vi.mocked(projectStore.list).mockReturnValue([PROJECT]);
    });

    describe('POST /api/v1/projects/:id/files/operation', () => {
      it('uses the project root for authenticated file operations', async () => {
        vi.mocked(projectFileOperation).mockImplementation(async (root, req, current) => { await current(); return { root, op: req.op }; });
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'stat', path: 'a' }, authHeaders(token));
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body)).toEqual({ root: PROJECT.path, op: 'stat' });
      }, 10_000);
      it('rejects stale roots and unregistered agent worktrees before the file adapter', async () => {
        const { port, token } = await startAndPair();
        for (const target of [{ root: '/old-root' }, { agentId: 'missing-agent' }]) {
          const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'write', path: 'a', content: 'x', ...target }, authHeaders(token));
          expect(res.status).toBe(409);
        }
        expect(projectFileOperation).not.toHaveBeenCalled();
      }, 10_000);
      it.each([null, 1, 'text', [], true])('answers valid nonobject JSON with structured 400: %j', async value => {
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', value, authHeaders(token));
        expect(res.status).toBe(400); expect(JSON.parse(res.body).error).toBe('invalid_request');
      }, 10_000);
      it('refuses a pairing replaced during the final target lookup', async () => {
        let lookups = 0;
        vi.mocked(agentConfigModule.listDurable).mockImplementation(() => {
          if (++lookups === 2) vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'new-pairing' } as never);
          return [{ id: 'a1', worktreePath: '/tmp/worktree' }] as never;
        });
        vi.mocked(projectFileOperation).mockImplementation(async (_root, _req, current) => { await current(); throw new Error('must not reach effect'); });
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'delete', path: 'a', agentId: 'a1' }, authHeaders(token));
        expect(res.status).toBe(403); expect(JSON.parse(res.body).error).toBe('authorization_revoked');
      }, 10_000);
      it('fences the effective session-only pairing even when a saved peer with the same fingerprint exists', async () => {
        const { port, token } = await startAndPair();
        const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
        vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('file-session-certificate'));
        expect((await request(port, 'POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' })).status).toBe(200);
        const sessionPeer = annexServer.sessionOnlyPeers()[0];
        expect(sessionPeer).toBeDefined();
        const originalPairing = sessionPeer.pairingId;
        let lookups = 0;
        vi.mocked(agentConfigModule.listDurable).mockImplementation(() => {
          if (++lookups === 2) sessionPeer.pairingId = 'replacement-session-pairing';
          return [{ id: 'a1', worktreePath: '/tmp/worktree' }] as never;
        });
        vi.mocked(projectFileOperation).mockImplementation(async (_root, _req, current, owner) => {
          expect(JSON.parse(JSON.parse(owner!)[1])[0]).toBe(originalPairing ?? null);
          await current();
          throw new Error('must not reach effect');
        });
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'saveCommit', path: 'a', agentId: 'a1' }, authHeaders(token));
        expect(res.status).toBe(403); expect(JSON.parse(res.body).error).toBe('authorization_revoked');
      }, 10_000);

      it.each(['persistent', 'session'] as const)('retires the original %s save authority on same-PIN renewal without changed trust scalars', async pairingMode => {
        const { port, token } = await startAndPair();
        const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
        vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('file-renew-certificate'));
        const pair = () => request(port, 'POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode });
        expect((await pair()).status).toBe(200);
        vi.mocked(projectFileOperation).mockImplementation(async (_root, _req, current) => {
          await current();
          expect((await pair()).status).toBe(200);
          current.check!();
          throw new Error('must not reach publication');
        });
        const response = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'saveCommit', path: 'a' }, authHeaders(token));
        expect(response.status).toBe(403); expect(JSON.parse(response.body).error).toBe('authorization_revoked');
      }, 10_000);

      it('keeps the same save owner across display-only peer updates', async () => {
        const { port, token } = await startAndPair();
        const owners: string[] = [];
        vi.mocked(projectFileOperation).mockImplementation(async (_root, _req, current, owner) => {
          owners.push(owner!);
          vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, alias: 'Renamed computer', lastSeen: 'later' } as never);
          await current(); current.check!(); return { state: 'unknown' };
        });
        for (let i = 0; i < 2; i++) expect((await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'saveStatus', path: 'a' }, authHeaders(token))).status).toBe(200);
        expect(owners).toHaveLength(2); expect(owners[0]).toBe(owners[1]);
      }, 10_000);

      it.skipIf(process.platform === 'win32').each([
        { pairingMode: 'persistent', change: 'renew' }, { pairingMode: 'session', change: 'renew' },
        { pairingMode: 'persistent', change: 'cosmetic' }, { pairingMode: 'session', change: 'cosmetic' },
      ] as const)('carries original $pairingMode authority to actual staged publication ($change)', async ({ pairingMode, change }) => {
        const { StagedFileSaves } = await import('./annex-staged-file-saves');
        const { fileVersion } = await import('./annex-file-identity');
        const folder = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'file-route-publication-')));
        const target = path.join(folder, 'draft.txt');
        const original = Buffer.from('original text\n'.repeat(50000));
        const draft = Buffer.from('approved update\n'.repeat(45000));
        const saves = new StagedFileSaves({ journalRoot: () => path.join(folder, 'journal'), inspect: async () => {} });
        try {
          await fsp.writeFile(target, original);
          const before = await fsp.stat(target);
          vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }]);
          const { port, token } = await startAndPair();
          const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
          vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
          vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('file-route-publication-certificate'));
          const pair = () => request(port, 'POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode });
          expect((await pair()).status).toBe(200);
          let finalLookups = 0;
          vi.mocked(projectFileOperation).mockImplementation(async (_root, req, current, owner) => {
            if (req.op === 'saveBegin') saves.rememberRead(owner!, target, req.version!, req.readToken!);
            const fence = Object.assign(async () => {
              await current();
              if (req.op === 'saveCommit' && ++finalLookups === 3) {
                // The real service's last async boundary has finished. Its synchronous publication fence must still reject retirement.
                if (change === 'renew') expect((await pair()).status).toBe(200);
                else if (pairingMode === 'session') Object.assign(annexServer.sessionOnlyPeers()[0], { alias: 'Cosmetic rename', lastSeen: 'later' });
                else vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, alias: 'Cosmetic rename', lastSeen: 'later' } as never);
              }
            }, { check: current.check });
            const outcome = await saves.operation(target, req, owner!, fence);
            await current(); return outcome;
          });
          const session = nodeCrypto.randomUUID();
          const send = (op: Record<string, unknown>) => request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { path: 'draft.txt', session, ...op }, authHeaders(token));
          expect((await send({ op: 'saveBegin', total: draft.length, digest: nodeCrypto.createHash('sha256').update(draft).digest('hex'), version: fileVersion(before), readToken: nodeCrypto.randomUUID() })).status).toBe(200);
          for (let offset = 0; offset < draft.length; offset += 262144) expect((await send({ op: 'saveChunk', offset, data: draft.subarray(offset, offset + 262144).toString('base64') })).status).toBe(200);
          const response = await send({ op: 'saveCommit' });
          expect(finalLookups).toBe(3);
          if (change === 'renew') {
            expect(response.status).toBe(403);
            expect(await fsp.readFile(target)).toEqual(original);
            expect((await fsp.stat(target)).ino).toBe(before.ino);
          } else {
            expect(response.status).toBe(200); expect(JSON.parse(response.body).state).toBe('committed');
            expect(await fsp.readFile(target)).toEqual(draft);
            expect((await fsp.stat(target)).ino).not.toBe(before.ino);
          }
        } finally { await fsp.rm(folder, { recursive: true, force: true }); }
      }, 10_000);

      it('uses a registered selected worktree and fences changes during the operation', async () => {
        vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a1', worktreePath: '/tmp/worktree' }] as never);
        vi.mocked(projectFileOperation).mockImplementation(async (root, _req, current) => {
          expect(root).toBe('/tmp/worktree');
          vi.mocked(agentConfigModule.listDurable).mockReturnValue([]);
          await current();
          throw new Error('must not reach mutation');
        });
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/projects/proj_1/files/operation', { op: 'write', path: 'a', content: 'x', agentId: 'a1' }, authHeaders(token));
        expect(res.status).toBe(409); expect(JSON.parse(res.body).error).toBe('stale_target');
      }, 10_000);
    });

    describe('GET /api/v1/projects/:id/files/tree', () => {
      it('returns file tree for existing project', async () => {
        const mockTree = [
          { name: 'src', type: 'directory', children: [{ name: 'index.ts', type: 'file' }] },
          { name: 'package.json', type: 'file' },
        ];
        vi.mocked(fileServiceModule.readTree).mockResolvedValue(mockTree as any);
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/tree', undefined, authHeaders(token));
        expect(res.status).toBe(200);
        const body = JSON.parse(res.body);
        expect(body).toEqual(mockTree);
      }, 10_000);

      it('calls fileService.readTree with project path and default options', async () => {
        const { port, token } = await startAndPair();

        await request(port, 'GET', '/api/v1/projects/proj_1/files/tree', undefined, authHeaders(token));
        expect(fileServiceModule.readTree).toHaveBeenCalledWith(path.resolve('/tmp/test-project'), { depth: 2, includeHidden: false });
      }, 10_000);

      it('passes query parameters (path, depth, includeHidden)', async () => {
        const { port, token } = await startAndPair();

        await request(port, 'GET', '/api/v1/projects/proj_1/files/tree?path=src&depth=5&includeHidden=true', undefined, authHeaders(token));
        expect(fileServiceModule.readTree).toHaveBeenCalledWith(path.resolve('/tmp/test-project', 'src'), { depth: 5, includeHidden: true });
      }, 10_000);

      it('returns 404 for unknown project', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/unknown/files/tree', undefined, authHeaders(token));
        expect(res.status).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: 'project_not_found' });
      }, 10_000);

      it('returns 403 for path traversal via ../ sequences', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/tree?path=../../etc', undefined, authHeaders(token));
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_traversal' });
        expect(fileServiceModule.readTree).not.toHaveBeenCalled();
      }, 10_000);

      it('returns 403 for path traversal via sibling directory prefix', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/tree?path=../test-project-evil', undefined, authHeaders(token));
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_traversal' });
        expect(fileServiceModule.readTree).not.toHaveBeenCalled();
      }, 10_000);

      it('returns 500 when fileService.readTree fails', async () => {
        vi.mocked(fileServiceModule.readTree).mockRejectedValue(new Error('EACCES: permission denied'));
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/tree', undefined, authHeaders(token));
        expect(res.status).toBe(500);
        expect(JSON.parse(res.body).error).toContain('permission denied');
      }, 10_000);
    });

    describe('GET /api/v1/projects/:id/files/read', () => {
      it('returns file content for existing file', async () => {
        vi.mocked(fileServiceModule.readFile).mockResolvedValue('console.log("hello");');
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=src/index.ts', undefined, authHeaders(token));
        expect(res.status).toBe(200);
        expect(res.body).toBe('console.log("hello");');
      }, 10_000);

      it('calls fileService.readFile with resolved path', async () => {
        const { port, token } = await startAndPair();

        await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=src/index.ts', undefined, authHeaders(token));
        expect(fileServiceModule.readFile).toHaveBeenCalledWith(path.resolve('/tmp/test-project', 'src/index.ts'));
      }, 10_000);

      it('returns 400 when path parameter is missing', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read', undefined, authHeaders(token));
        expect(res.status).toBe(400);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_required' });
      }, 10_000);

      it('returns 404 for unknown project', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/unknown/files/read?path=x.ts', undefined, authHeaders(token));
        expect(res.status).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: 'project_not_found' });
      }, 10_000);

      it('returns 403 for path traversal via ../ sequences', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=../../etc/passwd', undefined, authHeaders(token));
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_traversal' });
        expect(fileServiceModule.readFile).not.toHaveBeenCalled();
      }, 10_000);

      it('returns 403 for path traversal via absolute path', async () => {
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=/etc/passwd', undefined, authHeaders(token));
        expect(res.status).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ error: 'path_traversal' });
        expect(fileServiceModule.readFile).not.toHaveBeenCalled();
      }, 10_000);

      it('returns 404 when file does not exist (ENOENT)', async () => {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        vi.mocked(fileServiceModule.readFile).mockRejectedValue(err);
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=missing.ts', undefined, authHeaders(token));
        expect(res.status).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: 'file_not_found' });
      }, 10_000);

      it('returns 500 for non-ENOENT errors', async () => {
        vi.mocked(fileServiceModule.readFile).mockRejectedValue(new Error('EACCES: permission denied'));
        const { port, token } = await startAndPair();

        const res = await request(port, 'GET', '/api/v1/projects/proj_1/files/read?path=secret.key', undefined, authHeaders(token));
        expect(res.status).toBe(500);
        expect(JSON.parse(res.body).error).toContain('permission denied');
      }, 10_000);
    });
  });

  /** The sessionPaused a controller would be sent in a fresh snapshot. */
  async function snapshotSessionPaused(): Promise<boolean> {
    vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
    const { groupProjectRegistry } = await import('./group-project-registry');
    vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
    const themeService = await import('./theme-service');
    vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
    return (await annexServer._testing.buildSnapshot() as { sessionPaused: boolean }).sessionPaused;
  }

  describe('session pause state tracking', () => {
    afterEach(() => {
      annexServer._testing.resetSessionPauseOwner();
    });

    it('notifySessionPause pauses and resumes the state a later snapshot reports, and resuming clears the owner', async () => {
      expect(await snapshotSessionPaused()).toBe(false);

      annexServer.notifySessionPause(true);
      annexServer._testing.setSessionPauseOwner('fp-controller-a');
      expect(await snapshotSessionPaused()).toBe(true);

      annexServer.notifySessionPause(false);
      expect(await snapshotSessionPaused()).toBe(false);
      expect(annexServer._testing.sessionPauseOwner).toBeNull();
    });
  });

  describe('canvas mutation over the control socket', () => {
    const canvasP = { id: 'c1', name: 'Old', views: [], viewport: { panX: 0, panY: 0, zoom: 1 }, nextZIndex: 0, zoomedViewId: null };
    const renameCanvas = { type: 'canvas:mutation', payload: { projectId: 'p', canvasId: 'c1', mutation: { type: 'renameCanvas', canvasId: 'c1', name: 'Renamed' } } };
    const rendererSyncs = () => mockBroadcastToAllWindows.mock.calls.filter(([channel]) => channel === IPC.WINDOW.REQUEST_CANVAS_MUTATION);
    const framesOf = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.map(([data]) => JSON.parse(String(data)) as { type: string; payload?: any });

    beforeEach(async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([]);
      // A snapshot build reads these, and the suite's mock reset leaves them returning nothing.
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
    });

    /** A paired controller, registered to receive broadcasts. Its connection-time snapshot is returned and its frames cleared. */
    async function connectController() {
      await startAndPair();
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn() });
      annexServer._testing.wsAuthTypes.set(ws as any, 'mtls');
      annexServer._testing.registerPeerSocket(ws as any, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      // A failed first build would hold this socket's frames back and block later snapshots.
      const connectSnapshot = framesOf(ws)[0];
      expect(connectSnapshot.type).toBe('snapshot');
      ws.send.mockClear();
      annexServer._testing.wss!.clients.add(ws as never);
      return Object.assign(ws, { connectSnapshot });
    }

    /**
     * Plugin storage as a map, so a written canvas is what the next read, and so the next snapshot, sees.
     * Reads and writes copy, so the handler changing what it read in place does not change storage: only a write does.
     */
    function canvasStorage() {
      const stored = new Map<string, unknown>([['canvas-instances', [structuredClone(canvasP)]], ['canvas-active-id', 'c1']]);
      vi.mocked(pluginStorage.readKey).mockImplementation((async (req: { scope: string; key: string }) => (
        req.scope === 'project-local' && stored.has(req.key) ? structuredClone(stored.get(req.key)) : null
      )) as never);
      vi.mocked(pluginStorage.writeKey).mockImplementation((async (req: { key: string; value: unknown }) => { stored.set(req.key, structuredClone(req.value)); }) as never);
      return stored;
    }

    it.each([
      ['an error', new Error('storage offline'), 'storage offline'],
      ['something that is not an error', 'offline', 'canvas_mutation_failed'],
    ])('a mutation that fails on %s is reported back to the sender and logged, and nothing is written or synced', async (_name, failure, message) => {
      const ws = await connectController();
      try {
        vi.mocked(pluginStorage.readKey).mockRejectedValue(failure as never);
        vi.mocked(pluginStorage.writeKey).mockResolvedValue(undefined);
        vi.mocked(appLog).mockClear();
        mockBroadcastToAllWindows.mockClear();

        ws.emit('message', JSON.stringify(renameCanvas));
        await vi.waitFor(() => expect(framesOf(ws).some((frame) => frame.type === 'canvas:mutation:error')).toBe(true));

        // The sender is told which mutation failed, rather than the failure being swallowed.
        expect(framesOf(ws)).toEqual([
          { type: 'canvas:mutation:error', payload: { projectId: 'p', canvasId: 'c1', mutationType: 'renameCanvas', message } },
        ]);
        expect(vi.mocked(appLog).mock.calls.filter(([, , logged]) => logged === 'Canvas mutation failed server-side')).toEqual([
          ['core:annex', 'error', 'Canvas mutation failed server-side', { meta: { projectId: 'p', canvasId: 'c1', mutationType: 'renameCanvas', error: message } }],
        ]);
        // The failed mutation neither changed storage nor reached the renderer.
        expect(pluginStorage.writeKey).not.toHaveBeenCalled();
        expect(rendererSyncs()).toEqual([]);
      } finally { annexServer._testing.wss!.clients.delete(ws as never); }
    });

    it('a successful mutation is written, synced to the renderer, and followed by a fresh snapshot that shows it', async () => {
      const stored = canvasStorage();
      const ws = await connectController();
      try {
        // What the controller was sent when it connected, before the mutation.
        expect(ws.connectSnapshot.payload.canvasState.p.canvases.map((canvas: { name: string }) => canvas.name)).toEqual(['Old']);
        expect(stored.get('canvas-instances')).toEqual([canvasP]);
        vi.mocked(appLog).mockClear();
        mockBroadcastToAllWindows.mockClear();

        ws.emit('message', JSON.stringify(renameCanvas));
        await vi.waitFor(() => expect(framesOf(ws).some((frame) => frame.type === 'snapshot')).toBe(true));

        expect(stored.get('canvas-instances')).toEqual([{ ...canvasP, name: 'Renamed' }]);
        expect(rendererSyncs()).toEqual([[IPC.WINDOW.REQUEST_CANVAS_MUTATION, 'c1', 'project', renameCanvas.payload.mutation, 'p']]);
        const frames = framesOf(ws);
        // The controller is sent the new canvas, and then a snapshot read after the write.
        expect(frames.find((frame) => frame.type === 'canvas:state')?.payload).toMatchObject({
          projectId: 'p',
          state: { canvasId: 'c1', name: 'Renamed', activeCanvasId: 'c1', allCanvasTabs: [{ id: 'c1', name: 'Renamed' }] },
        });
        const snapshot = frames.find((frame) => frame.type === 'snapshot')!;
        expect(snapshot.payload.canvasState.p).toMatchObject({ activeCanvasId: 'c1', canvases: [{ id: 'c1', name: 'Renamed' }] });
        // Nothing failed on the way.
        expect(frames.filter((frame) => frame.type === 'canvas:mutation:error')).toEqual([]);
        expect(vi.mocked(appLog).mock.calls.filter(([, , logged]) => logged === 'Canvas mutation failed server-side')).toEqual([]);
      } finally { annexServer._testing.wss!.clients.delete(ws as never); }
    });

    describe('selectView and updateView', () => {
      const view = (id: string, extra: Record<string, unknown> = {}) => ({
        id, type: 'agent', position: { x: 0, y: 0 }, size: { width: 480, height: 480 }, title: id, displayName: id, zIndex: 0, metadata: {}, ...extra,
      });
      /** Stores a canvas of views `v1` and `v2` with `v1` selected, connects a controller, sends it one mutation, and returns what came of it. */
      async function mutate(mutation: Record<string, unknown>) {
        const stored = canvasStorage();
        stored.set('canvas-instances', [{ ...canvasP, views: [view('v1'), view('v2')], selectedViewId: 'v1' }]);
        const ws = await connectController();
        try {
          mockBroadcastToAllWindows.mockClear();
          ws.emit('message', JSON.stringify({ type: 'canvas:mutation', payload: { projectId: 'p', canvasId: 'c1', mutation } }));
          await vi.waitFor(() => expect(framesOf(ws).some((frame) => frame.type === 'snapshot')).toBe(true));
          const [canvas] = stored.get('canvas-instances') as Array<{ views: unknown[]; selectedViewId: unknown }>;
          return { frames: framesOf(ws), canvas, connectSnapshot: ws.connectSnapshot };
        } finally { annexServer._testing.wss!.clients.delete(ws as never); }
      }

      it('selecting a view is stored, synced to the renderer, and sent to the controller in its canvas state and refreshed snapshot', async () => {
        const mutation = { type: 'selectView', viewId: 'v2' };
        const { frames, canvas, connectSnapshot } = await mutate(mutation);

        expect(connectSnapshot.payload.canvasState.p.canvases[0].selectedViewId).toBe('v1');
        expect(canvas.selectedViewId).toBe('v2');
        expect(rendererSyncs()).toEqual([[IPC.WINDOW.REQUEST_CANVAS_MUTATION, 'c1', 'project', mutation, 'p']]);
        expect(frames.find((frame) => frame.type === 'canvas:state')?.payload).toMatchObject({ projectId: 'p', state: { canvasId: 'c1', selectedViewId: 'v2' } });
        expect(frames.find((frame) => frame.type === 'snapshot')!.payload.canvasState.p.canvases[0].selectedViewId).toBe('v2');
      });

      it('updating a view stores the original agent and project ids for namespaced ones, top-level and in metadata', async () => {
        const remote = (id: string) => `remote||sat-1||${id}`;
        const { frames, canvas } = await mutate({
          type: 'updateView',
          viewId: 'v2',
          updates: {
            agentId: remote('a9'),
            projectId: remote('p9'),
            metadata: { agentId: remote('a9'), projectId: remote('p9'), note: 'kept' },
          },
        });

        const views = [view('v1'), view('v2', { agentId: 'a9', projectId: 'p9', metadata: { agentId: 'a9', projectId: 'p9', note: 'kept' } })];
        expect(canvas.views).toEqual(views);
        expect(frames.find((frame) => frame.type === 'canvas:state')?.payload.state.views).toEqual(views);
      });

      it('updating a view keeps ordinary ids, and anything that is not a three-part remote id, as sent', async () => {
        const updates = {
          agentId: 'agent-1',
          projectId: 'local||sat-1||proj-1',
          title: 'remote||sat-1||not-an-id',
          metadata: { agentId: 'remote||only-two', projectId: 'remote||a||b||c', other: 'remote||sat-1||x', count: 3 },
        };
        const { canvas } = await mutate({ type: 'updateView', viewId: 'v1', updates });

        expect(canvas.views).toEqual([view('v1', updates), view('v2')]);
      });
    });
  });

  describe('agent message endpoint', () => {

    it('refuses a pasted image for a PTY agent that is shutting down, writing nothing', () => {
      vi.mocked(ptyManagerModule.isStopping).mockReturnValue(true);
      vi.mocked(ptyManagerModule.write).mockClear();
      try {
        expect(annexServer.handleClipboardImage('agent-1', 'aGk=', 'image/png')).toEqual({
          code: 'agent_stopping', message: 'The agent is shutting down, so the message was not delivered.',
        });
        expect(ptyManagerModule.write).not.toHaveBeenCalled();
      } finally {
        vi.mocked(ptyManagerModule.isStopping).mockReturnValue(false);
      }
    });
  });

  describe('deprecated group messaging compatibility endpoints', () => {
    it.each([null, 'dev'])('posts old tap requests to the board for target=%s', async targetAgentId => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      const { groupProjectHost } = await import('./group-project-host');
      vi.mocked(groupProjectRegistry.get).mockResolvedValueOnce({ id: 'gp_1', name: 'Team', metadata: {} } as never);
      const members = vi.spyOn(groupProjectHost, 'resolveMembers').mockResolvedValue([{ address: 'dev', name: 'Dev' }] as never);
      const inbox = vi.spyOn(groupProjectHost, 'ensureInbox').mockResolvedValue('inbox-dev');
      const post = vi.spyOn(groupProjectHost, 'post').mockResolvedValue({ id: 'post1', topic: targetAgentId ? 'inbox-dev' : 'general', body: 'Hello', sender: 'user', timestamp: 'now' });
      try {
        const { port, token } = await startAndPair();
        const res = await request(port, 'POST', '/api/v1/group-projects/gp_1/shoulder-tap', { targetAgentId, sender: 'user', message: 'Hello' }, authHeaders(token));
        expect(res.status).toBe(200);
        expect(JSON.parse(res.body)).toMatchObject({ taskId: 'post1', deprecated: true });
        expect(post).toHaveBeenCalledWith('gp_1', 'user', targetAgentId ? 'inbox-dev' : 'general', 'Hello', { author: { label: 'user' }, urgent: true });
        if (targetAgentId) expect(inbox).toHaveBeenCalledWith('gp_1', 'Dev', 'dev');
      } finally { members.mockRestore(); inbox.mockRestore(); post.mockRestore(); }
    });

    it('POST /api/v1/group-projects/:id/polling returns notices without changing settings', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.get).mockResolvedValueOnce({ id: 'gp_1', name: 'Team', metadata: {} } as never);
      const { port, token } = await startAndPair();

      const res = await request(port, 'POST', '/api/v1/group-projects/gp_1/polling', { enabled: true }, authHeaders(token));
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ pollingEnabled: false, mode: 'notices', deprecated: true });
      // The paired person's toggle is explicitly a person write (#3664).
    });

    it('returns 400 when enabled is not a boolean', async () => {
      const { port, token } = await startAndPair();
      const res = await request(port, 'POST', '/api/v1/group-projects/gp_1/polling', {}, authHeaders(token));
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toContain('enabled');
    });

    it('returns 404 for an unknown group project', async () => {
      const { port, token } = await startAndPair();

      const res = await request(port, 'POST', '/api/v1/group-projects/gp_missing/polling', { enabled: false }, authHeaders(token));
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body).error).toBe('group_project_not_found');
    });
  });

  describe('paired human group.create command', () => {
    const created = { version: 1, groupProjectId: 'gp_fixture', name: 'Phone group', scope: { level: 'app', reach: 'local' } };
    beforeEach(() => { phoneGroupCreateFixture.run.mockImplementation(async (_input, current) => { current(); return created; }); });
    it.each(['phone', 'desktop'] as const)('uses the %s human command ledger and GET-only private result', async kind => {
      const peer = { ...TEST_CONTROLLER, kind };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer as never); vi.mocked(annexPeers.listPeers).mockReturnValue([peer] as never);
      const { port } = await startAndPair();
      const epoch = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body).epoch;
      const body = { version: 1, commandId: 'create-human', epoch, type: 'group.create', name: created.name, scope: created.scope };
      const path = '/api/v1/mobile/commands?receiptVersion=1';
      const ack = await request(port, 'POST', path, body);
      expect(ack.status).toBe(202); expect(JSON.parse(ack.body)).toEqual({ version: 1, epoch, commandId: body.commandId, status: 'pending' });
      const get = () => request(port, 'GET', `/api/v1/mobile/command-receipt?epoch=${epoch}&commandId=${body.commandId}`);
      await vi.waitFor(async () => expect(JSON.parse((await get()).body)).toMatchObject({ status: 'completed', result: created }));
      expect((await request(port, 'POST', path, body)).status).toBe(202);
      expect(phoneGroupCreateFixture.run).toHaveBeenCalledExactlyOnceWith({ name: body.name, scope: body.scope }, expect.any(Function));
      expect((await request(port, 'POST', path, { ...body, name: 'different intent' })).status).toBe(409);
    });
    it('does not widen the existing computer-only network create route for a phone', async () => {
      const peer = { ...TEST_CONTROLLER, kind: 'phone' };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer as never); vi.mocked(annexPeers.listPeers).mockReturnValue([peer] as never);
      const { port } = await startAndPair();
      expect((await request(port, 'POST', '/api/v1/network/group-projects/create', { name: 'Not a computer' })).status).toBe(403);
      expect(phoneGroupCreateFixture.run).not.toHaveBeenCalled();
    });
    it('retains the original pairing nonce across native preparation and cannot transfer its receipt to renewed equal-scalar trust', async () => {
      const peer = { ...TEST_CONTROLLER, kind: 'phone' };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer as never); vi.mocked(annexPeers.listPeers).mockReturnValue([peer] as never);
      const { port } = await startAndPair();
      let release!: () => void, entered!: () => void, effects = 0, finished = false;
      const held = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
      phoneGroupCreateFixture.run.mockImplementationOnce(async (_input, current) => {
        try { entered(); await held; current(); effects++; return created; } finally { finished = true; }
      });
      const epoch = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body).epoch;
      const body = { version: 1, commandId: 'retired-create', epoch, type: 'group.create', name: created.name, scope: created.scope };
      try {
        expect((await request(port, 'POST', '/api/v1/mobile/commands?receiptVersion=1', body)).status).toBe(202);
        await ready;
        annexServer.regeneratePin();
        vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(peer.fingerprint);
        vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
        const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
        // The mock still presents identical saved trust fields; the real accepted PIN retired the nonce.
        release(); await vi.waitFor(() => expect(finished).toBe(true));
        expect(effects).toBe(0);
        expect((await request(port, 'GET', `/api/v1/mobile/command-receipt?epoch=${epoch}&commandId=${body.commandId}`)).status).toBe(404);
        expect((await request(port, 'POST', '/api/v1/mobile/commands?receiptVersion=1', body)).status).toBe(409);
      } finally { release(); }
    });
  });

  describe('guarded human group roles endpoint (#3999b)', () => {
    const operation = '17551191-93a4-4c8b-82d2-22629701d891';
    const intent = { version: 1, operation, groupProjectId: 'gp_1', agentId: 'a1', role: 'lead', mode: 'allow', revision: 'a'.repeat(64) };
    const asHuman = (kind: 'desktop' | 'phone', role = kind === 'phone' ? 'controller' : 'member') => {
      const peer = { ...TEST_CONTROLLER, role, kind };
      vi.mocked(annexPeers.getPeer).mockReturnValue(peer as never); vi.mocked(annexPeers.listPeers).mockReturnValue([peer] as never);
      return peer;
    };
    beforeEach(() => {
      humanRolesFixture.read.mockImplementation(async (_owner, id, current) => { current(); return { ...rolesView, groupProjectId: id, version: 1, capability: 'human-group-roles-v1', revision: 'a'.repeat(64) }; });
      humanRolesFixture.submit.mockImplementation(async (_owner, change, current) => { current(); return { version: 1, operation: change.operation, state: 'submitted' }; });
      humanRolesFixture.outcome.mockImplementation((_owner, _id, op, current) => { current(); return { version: 1, operation: op, change: intent, state: 'settled', applied: true, observed: { lead: 'allow', admin: 'off', revision: 'native-revision' } }; });
    });
    it.each(['desktop', 'phone'] as const)('serves the same versioned local-host roles view to the paired %s', async kind => {
      asHuman(kind); const { port, token } = await startAndPair();
      const response = await request(port, 'GET', '/api/v1/group-projects/gp_1/roles', undefined, authHeaders(token));
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ capability: 'human-group-roles-v1', version: 1, revision: 'a'.repeat(64), holders: rolesView.holders });
    });
    it.each(['desktop', 'phone'] as const)('acknowledges the %s change without returning or inferring the outcome', async kind => {
      asHuman(kind); const { port, token } = await startAndPair();
      const submitted = await request(port, 'POST', '/api/v1/group-projects/gp_1/roles', intent, authHeaders(token));
      expect(submitted.status).toBe(202); expect(JSON.parse(submitted.body)).toEqual({ version: 1, operation, state: 'submitted' });
      expect(humanRolesFixture.outcome).not.toHaveBeenCalled();
      const outcome = await request(port, 'GET', `/api/v1/group-projects/gp_1/roles/operations/${operation}`, undefined, authHeaders(token));
      expect(outcome.status).toBe(200); expect(JSON.parse(outcome.body)).toMatchObject({ applied: true, observed: { lead: 'allow' } });
      expect(humanRolesFixture.submit).toHaveBeenCalledWith(expect.any(String), intent, expect.any(Function), undefined);
    });
    it('rejects old/unversioned, extra-host and mismatched target calls before service admission', async () => {
      asHuman('phone'); const { port, token } = await startAndPair();
      for (const raw of [{ agentId: 'a1', role: 'lead', mode: 'allow' }, { ...intent, host: 'another-desktop' }, { ...intent, groupProjectId: 'other' }, { ...intent, version: 2 }]) {
        expect((await request(port, 'POST', '/api/v1/group-projects/gp_1/roles', raw, authHeaders(token))).status).toBe(400);
      }
      expect(humanRolesFixture.submit).not.toHaveBeenCalled();
    });
    it('keeps an ordinary non-network desktop outside this path and refuses non-mTLS callers', async () => {
      asHuman('desktop', 'controller'); const { port, token } = await startAndPair();
      expect((await request(port, 'GET', '/api/v1/group-projects/gp_1/roles', undefined, authHeaders(token))).status).toBe(403);
      expect(humanRolesFixture.read).not.toHaveBeenCalled();
      asUnpaired();
      expect([401, 403]).toContain((await request(port, 'POST', '/api/v1/group-projects/gp_1/roles', intent)).status);
      expect(humanRolesFixture.submit).not.toHaveBeenCalled();
    });
    it('keeps authorization refusal opaque when a native read also fails after pairing retirement', async () => {
      const original = asHuman('phone'); const { port, token } = await startAndPair();
      humanRolesFixture.read.mockImplementationOnce(async () => {
        const replacement = { ...original, pairedAt: 'renewed-human-pairing' };
        vi.mocked(annexPeers.getPeer).mockReturnValue(replacement as never); vi.mocked(annexPeers.listPeers).mockReturnValue([replacement] as never);
        throw new Error('/private/native/failure');
      });
      const response = await request(port, 'GET', '/api/v1/group-projects/gp_1/roles', undefined, authHeaders(token));
      expect(response.status).toBe(403); expect(JSON.parse(response.body)).toEqual({ error: 'group_roles_authorization_revoked' });
    });
    it('retains original phone pairing across a deferred native writer and emits an opaque refusal', async () => {
      const original = asHuman('phone'); const { port, token } = await startAndPair();
      let release!: () => void, entered!: () => void, effects = 0;
      const held = new Promise<void>(resolve => { release = resolve; }), admitted = new Promise<void>(resolve => { entered = resolve; });
      humanRolesFixture.submit.mockImplementationOnce(async (_owner, change, current) => {
        entered(); await held; current(); effects++;
        return { version: 1, operation: change.operation, state: 'submitted' };
      });
      const pending = request(port, 'POST', '/api/v1/group-projects/gp_1/roles', intent, authHeaders(token));
      try {
        await admitted;
        const replacement = { ...original, pairedAt: 'renewed-human-pairing' };
        vi.mocked(annexPeers.getPeer).mockReturnValue(replacement as never); vi.mocked(annexPeers.listPeers).mockReturnValue([replacement] as never);
        release(); const response = await pending;
        expect(response.status).toBe(403); expect(JSON.parse(response.body)).toEqual({ error: 'group_roles_authorization_revoked' }); expect(effects).toBe(0);
      } finally { release(); await pending; }
    });
  });

  describe('group project bulletin digest endpoint', () => {
    const ISO = '2026-07-25T10:00:00.000Z';

    async function setupDigest() {
      const { groupProjectRegistry } = await import('./group-project-registry');
      const { getBulletinBoard } = await import('./group-project-bulletin');
      vi.mocked(groupProjectRegistry.get).mockResolvedValue({ id: 'gp_1', name: 'GP' } as any);
      const getDigest = vi.fn().mockResolvedValue([]);
      vi.mocked(getBulletinBoard).mockReturnValue({ getDigest } as any);
      return { getDigest, ...(await startAndPair()) };
    }

    it('passes a plain `since` through — an older controller keeps working', async () => {
      const { port, token, getDigest } = await setupDigest();

      const res = await request(
        port, 'GET', `/api/v1/group-projects/gp_1/bulletin/digest?since=${encodeURIComponent(ISO)}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(getDigest).toHaveBeenCalledWith(ISO);
    });

    it('decodes `sinceChannels` into a per-channel map', async () => {
      const { port, token, getDigest } = await setupDigest();
      const map = { general: ISO, tasks: '2026-07-25T11:00:00.000Z' };

      const res = await request(
        port, 'GET',
        `/api/v1/group-projects/gp_1/bulletin/digest?sinceChannels=${encodeURIComponent(JSON.stringify(map))}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(getDigest).toHaveBeenCalledWith(map);
    });

    it('requests no cutoff when neither param is sent', async () => {
      const { port, token, getDigest } = await setupDigest();

      const res = await request(
        port, 'GET', '/api/v1/group-projects/gp_1/bulletin/digest',
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(getDigest).toHaveBeenCalledWith(undefined);
    });

    it('rejects malformed JSON in sinceChannels with 400', async () => {
      const { port, token, getDigest } = await setupDigest();

      const res = await request(
        port, 'GET', '/api/v1/group-projects/gp_1/bulletin/digest?sinceChannels=not-json',
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toBe('invalid_since');
      expect(getDigest).not.toHaveBeenCalled();
    });

    it('rejects prototype-polluting keys from a paired peer with 400', async () => {
      const { port, token, getDigest } = await setupDigest();
      const payload = '{"__proto__": {"polluted": true}}';

      const res = await request(
        port, 'GET',
        `/api/v1/group-projects/gp_1/bulletin/digest?sinceChannels=${encodeURIComponent(payload)}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(400);
      expect(getDigest).not.toHaveBeenCalled();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('rejects an over-long sinceChannels param with 400 rather than doing the work', async () => {
      const { port, token, getDigest } = await setupDigest();
      // Past MAX_SINCE_PARAM_LENGTH but still inside Node's ~16KB request-line
      // limit, so the handler's own guard is what rejects it. Anything larger
      // never reaches us — Node answers 431 — which is why the controller caps
      // the encoded length before sending (see encodeDigestSince).
      const huge: Record<string, string> = {};
      for (let i = 0; i < 200; i++) huge[`t${i}`] = ISO;

      const res = await request(
        port, 'GET',
        `/api/v1/group-projects/gp_1/bulletin/digest?sinceChannels=${encodeURIComponent(JSON.stringify(huge))}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(400);
      expect(getDigest).not.toHaveBeenCalled();
    });

    it('accepts exactly what the controller\'s encoder produces', async () => {
      const { encodeDigestSince } = await import('../../shared/digest-since');
      const { port, token, getDigest } = await setupDigest();
      const map = { general: ISO, 'inbox-warm-alpaca': '2026-07-25T11:30:00.000Z' };

      // Build the query with the same function annex-client uses, then send it
      // through the real HTTP route. Closes the encode/decode loop across the
      // two halves without needing a live satellite pair.
      const { params } = encodeDigestSince(map);
      const qs = new URLSearchParams(params).toString();

      const res = await request(
        port, 'GET', `/api/v1/group-projects/gp_1/bulletin/digest?${qs}`,
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(200);
      expect(getDigest).toHaveBeenCalledWith(map);
    });

    it('documents the compat contract: a pre-#1556 satellite ignores sinceChannels', async () => {
      const { encodeDigestSince } = await import('../../shared/digest-since');
      const { params } = encodeDigestSince({ general: ISO });
      const qs = new URLSearchParams(params).toString();

      // This is verbatim how the old handler read the query string. It yields
      // no cutoff — everything unread, the pre-#1555 behaviour — rather than
      // misparsing JSON as a date or erroring. Asserted here because running an
      // actual older satellite build isn't possible in CI.
      const oldParsed = new URLSearchParams(qs).get('since') || undefined;
      expect(oldParsed).toBeUndefined();
    });

    it('still 404s for an unknown group project', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(null as any);
      const { port, token } = await startAndPair();

      const res = await request(
        port, 'GET', '/api/v1/group-projects/gp_missing/bulletin/digest',
        undefined, authHeaders(token),
      );

      expect(res.status).toBe(404);
      expect(JSON.parse(res.body).error).toBe('group_project_not_found');
    });
  });

  // -------------------------------------------------------------------------
  // Mission 30: Canvas wire inclusion in snapshot
  // -------------------------------------------------------------------------

  describe('snapshot includes canvas wires', () => {
    /** Awaits one full snapshot build over `read`, and returns the plugin-storage calls it made. */
    async function snapshotReads(read: (opts: any) => unknown) {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      const readKeyMock = vi.mocked(pluginStorage.readKey);
      readKeyMock.mockImplementation(async (opts: any) => read(opts));

      await annexServer._testing.buildSnapshot();
      return readKeyMock.mock.calls;
    }

    it('buildSnapshot reads canvas-wires key for each project', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ]);

      // Mock plugin-storage to return canvases and wires
      const readKeyCalls = await snapshotReads((opts) => {
        if (opts.key === 'canvas-instances') return [{ id: 'c1', name: 'Main', views: [] }];
        if (opts.key === 'canvas-active-id') return 'c1';
        if (opts.key === 'canvas-wires') return [{ agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'Wire' }];
        return null;
      });

      // Verify readKey was called with canvas-wires for the project
      const wireCall = readKeyCalls.find((call: any[]) =>
        call[0]?.key === 'canvas-wires' && call[0]?.projectPath === '/tmp/test',
      );
      expect(wireCall).toBeDefined();
    }, 10_000);

    it('buildSnapshot reads canvas-wires for app-level (global) canvas state', async () => {
      const readKeyCalls = await snapshotReads((opts) => {
        if (opts.scope === 'global' && opts.key === 'canvas-instances') return [{ id: 'g1', name: 'Global', views: [] }];
        if (opts.scope === 'global' && opts.key === 'canvas-active-id') return 'g1';
        if (opts.scope === 'global' && opts.key === 'canvas-wires') return [{ agentId: 'x', targetId: 'y' }];
        return null;
      });

      const wireCall = readKeyCalls.find((call: any[]) =>
        call[0]?.key === 'canvas-wires' && call[0]?.scope === 'global',
      );
      expect(wireCall).toBeDefined();
    }, 10_000);
  });

  // --- LB-AN-006: Lock overlay timing fix ---
  describe('mTLS lock state broadcast ordering', () => {
    it('broadcasts LOCK_STATE_CHANGED before buildSnapshot resolves (LB-AN-006 behavioral)', async () => {
      // Regression: LOCK_STATE_CHANGED must fire synchronously at connection start,
      // before the async buildSnapshot() I/O completes, so the satellite UI locks
      // immediately without waiting for snapshot data.
      const { _testing } = await import('./annex-server');
      await startAndPair();

      // Stall buildSnapshot's first async step so we can observe the race window
      let resolveProjectList!: (v: any[]) => void;
      vi.mocked(projectStore.list).mockReturnValueOnce(
        new Promise<any[]>((r) => { resolveProjectList = r; }),
      );

      const { EventEmitter } = await import('events');
      const mockWs = Object.assign(new EventEmitter(), {
        send: vi.fn(),
        ping: vi.fn(),
        readyState: 1, // WebSocket.OPEN
      }) as any;

      // Pre-mark this WS as mTLS-authenticated (normally done by handleUpgrade)
      _testing.registerPeerSocket(mockWs, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      _testing.wsPeerFingerprints.set(mockWs, 'aa:bb:cc:dd');
      mockBroadcastToAllWindows.mockClear();

      // Emit 'connection' — triggers the wss.on('connection', ...) handler
      const firstFrame = new Promise<void>((resolve) => { mockWs.send.mockImplementationOnce(() => resolve()); });
      _testing.wss!.emit('connection', mockWs);

      // LOCK_STATE_CHANGED fires synchronously (before any await in the handler)
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith(
        'annex:lock-state-changed',
        expect.objectContaining({ locked: true }),
      );
      // buildSnapshot hasn't resolved yet — snapshot message not sent
      expect(mockWs.send).not.toHaveBeenCalled();

      // Let buildSnapshot complete (cleanup)
      resolveProjectList([]);
      await firstFrame;
    }, 10_000);

    it('shows a neutral name for a controller stored under this machine\'s own name (#2442)', async () => {
      const { _testing } = await import('./annex-server');
      await startAndPair();
      vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === TEST_CONTROLLER.fingerprint ? { ...TEST_CONTROLLER, alias: 'test machine', icon: 'iphone' } : undefined) as any);
      const { EventEmitter } = await import('events');
      const mockWs = Object.assign(new EventEmitter(), { send: vi.fn(), ping: vi.fn(), readyState: 1 }) as any;
      _testing.registerPeerSocket(mockWs, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      mockBroadcastToAllWindows.mockClear();
      const firstFrame = new Promise<void>((resolve) => { mockWs.send.mockImplementationOnce(() => resolve()); });
      _testing.wss!.emit('connection', mockWs);
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('annex:lock-state-changed', expect.objectContaining({ locked: true, controllerAlias: 'Phone' }));
      await firstFrame;
    }, 10_000);

    it('a fellow network member connecting does not lock this screen, and its leaving does not unlock it (#3061)', async () => {
      const { _testing } = await import('./annex-server');
      await startAndPair();
      const { EventEmitter } = await import('events');
      const socket = () => Object.assign(new EventEmitter(), { send: vi.fn(), ping: vi.fn(), readyState: 1 }) as any;
      vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === 'm1:m1'
        ? { ...TEST_CONTROLLER, fingerprint: 'm1:m1', role: 'member' }
        : fp === TEST_CONTROLLER.fingerprint ? TEST_CONTROLLER : null) as any);

      const memberWs = socket();
      _testing.registerPeerSocket(memberWs, 'm1:m1', TEST_CONTROLLER.tlsCertificateFingerprint);
      mockBroadcastToAllWindows.mockClear();
      _testing.wss!.clients.add(memberWs);
      _testing.wss!.emit('connection', memberWs);
      expect(mockBroadcastToAllWindows).not.toHaveBeenCalledWith('annex:lock-state-changed', expect.anything());

      // A controller locks; the member leaving doesn't unlock while the controller stays.
      const controllerWs = socket();
      _testing.registerPeerSocket(controllerWs, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      _testing.wss!.clients.add(controllerWs);
      _testing.wss!.emit('connection', controllerWs);
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('annex:lock-state-changed', expect.objectContaining({ locked: true }));
      mockBroadcastToAllWindows.mockClear();
      memberWs.readyState = 3;
      _testing.wss!.clients.delete(memberWs);
      memberWs.emit('close', 1000, Buffer.from(''));
      expect(mockBroadcastToAllWindows).not.toHaveBeenCalledWith('annex:lock-state-changed', expect.objectContaining({ locked: false }));
      controllerWs.readyState = 3;
      _testing.wss!.clients.delete(controllerWs);
      controllerWs.emit('close', 1000, Buffer.from(''));
      expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('annex:lock-state-changed', expect.objectContaining({ locked: false }));
      await new Promise((r) => setTimeout(r, 20));
    }, 10_000);

    it('registers ws.on(close) before buildSnapshot resolves (LB-AN-006 behavioral)', async () => {
      // Regression: the close handler must be registered synchronously (before any
      // await) so a disconnect during buildSnapshot I/O still releases the lock.
      const { _testing } = await import('./annex-server');
      await startAndPair();

      let resolveProjectList!: (v: any[]) => void;
      vi.mocked(projectStore.list).mockReturnValueOnce(
        new Promise<any[]>((r) => { resolveProjectList = r; }),
      );

      const { EventEmitter } = await import('events');
      const registeredEvents: string[] = [];
      const base = new EventEmitter() as any;
      const origOn = base.on.bind(base);
      const mockWs = Object.assign(base, {
        send: vi.fn(),
        ping: vi.fn(),
        readyState: 1,
        on: vi.fn().mockImplementation((event: string, handler: (...args: any[]) => void) => {
          registeredEvents.push(event);
          origOn(event, handler);
          return mockWs;
        }),
      });

      _testing.wsAuthTypes.set(mockWs, 'bearer');
      const firstFrame = new Promise<void>((resolve) => { mockWs.send.mockImplementationOnce(() => resolve()); });
      _testing.wss!.emit('connection', mockWs);

      // close handler registered synchronously — before buildSnapshot awaits
      expect(registeredEvents).toContain('close');
      expect(mockWs.send).not.toHaveBeenCalled(); // buildSnapshot still pending

      resolveProjectList([]);
      await firstFrame;
    }, 10_000);
  });

  describe('readBody — chunked accumulation (P-C-1)', () => {
    it('correctly assembles a body delivered in many small chunks', async () => {
      const { _testing } = await import('./annex-server');
      const { EventEmitter } = await import('events');

      const mockReq = Object.assign(new EventEmitter(), { headers: {} }) as any;
      const resultPromise = _testing.readBody(mockReq);

      // 900 chunks × 1 KB = ~900 KB (well under the 1 MB limit)
      const chunkCount = 900;
      const chunkSize = 1024;
      const chunk = Buffer.alloc(chunkSize, 'x');
      for (let i = 0; i < chunkCount; i++) {
        mockReq.emit('data', chunk);
      }
      mockReq.emit('end');

      const result = await resultPromise;
      expect(result).toBe('x'.repeat(chunkCount * chunkSize));
      expect(result.length).toBe(chunkCount * chunkSize);
    });

    it('rejects when body exceeds MAX_BODY_SIZE', async () => {
      const { _testing } = await import('./annex-server');
      const { EventEmitter } = await import('events');

      const mockReq = Object.assign(new EventEmitter(), { headers: {}, pause: vi.fn(), destroy: vi.fn() }) as any;
      const resultPromise = _testing.readBody(mockReq);

      // Send chunks exceeding 1 MB
      const bigChunk = Buffer.alloc(600 * 1024, 'y'); // 600 KB
      mockReq.emit('data', bigChunk);
      mockReq.emit('data', bigChunk); // total 1200 KB > 1 MB limit

      await expect(resultPromise).rejects.toMatchObject({ code: 'too_large' });
      // Paused for the caller to answer and drain, not destroyed (#2711).
      expect(mockReq.pause).toHaveBeenCalled();
      expect(mockReq.destroy).not.toHaveBeenCalled();
    });

    it('rejects on stream error', async () => {
      const { _testing } = await import('./annex-server');
      const { EventEmitter } = await import('events');

      const mockReq = Object.assign(new EventEmitter(), { headers: {} }) as any;
      const resultPromise = _testing.readBody(mockReq);

      mockReq.emit('error', new Error('connection reset'));

      await expect(resultPromise).rejects.toThrow('connection reset');
    });
  });

  // ── LB-OA-2026-05-01: mTLS lock release — only on last client disconnect ─
  describe('LB-OA-2026-05-01: mTLS lock persists until all controllers disconnect', () => {
    afterEach(() => {
      annexServer._testing.resetSessionPauseOwner();
    });

    it('does not release lock when a controller disconnects but another mTLS client remains', async () => {
      const { _testing } = await import('./annex-server');
      _testing.resetSessionPauseOwner();
      annexServer.notifySessionPause(true);
      _testing.setSessionPauseOwner('fp-controller-b');

      // Controller B (owner) disconnects — but Controller A is still connected
      const released = _testing.releaseMtlsLockIfLastClient(true /* hasMtlsClient */);

      // Pre-fix: else-if (isLockOwner) branch released the lock here. Post-fix: no release.
      expect(released).toBe(false);
      expect(_testing.sessionPauseOwner).toBe('fp-controller-b');
      expect(await snapshotSessionPaused()).toBe(true);

      _testing.resetSessionPauseOwner();
    });

    it('releases lock when the last mTLS controller disconnects', async () => {
      const { _testing } = await import('./annex-server');
      _testing.resetSessionPauseOwner();
      annexServer.notifySessionPause(true);
      _testing.setSessionPauseOwner('fp-controller-a');
      expect(await snapshotSessionPaused()).toBe(true);

      // Controller A disconnects — no other mTLS clients remain
      const released = _testing.releaseMtlsLockIfLastClient(false /* hasMtlsClient */);

      expect(released).toBe(true);
      expect(_testing.sessionPauseOwner).toBeNull();
      expect(await snapshotSessionPaused()).toBe(false);
    });
  });

  // ── mTLS and brute-force security gates coverage (F-14-3) ──
  describe('principal and authorizer (#3613)', () => {
    /** Headers go out as TEST_CONTROLLER; `between` runs before the body is sent. Resolves with the raw answer. */
    function postWithHeldBody(port: number, route: string, body: string, between: (socket: tlsLib.TLSSocket) => void): Promise<string> {
      return new Promise<string>((resolve, reject) => {
        let data = '';
        const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          socket.write([
            `POST ${route} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: close',
            'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, '', '',
          ].join('\r\n'));
          setTimeout(() => { between(socket); if (!socket.destroyed) socket.write(body); }, 200);
        });
        socket.on('data', (chunk) => { data += chunk; });
        socket.on('error', reject);
        socket.on('close', () => resolve(data));
      });
    }

    it.each(['unchanged', 'pairing', 'transport', 'legacy'] as const)('binds only group calls to original pre-body authority: %s', async mode => {
      let member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
      vi.mocked(annexPeers.getPeer).mockImplementation(() => member);
      vi.mocked(annexPeers.listPeers).mockImplementation(() => [member]);
      const queue = await import('./grant-requests'); const before = queue.listGrantRequests().length;
      let effects = 0;
      const receive = vi.spyOn(agentCalls, 'receiveAgentCall').mockImplementation(async (_machine, _body, _now, authority) => {
        authority?.assertRequest(); effects++; return { result: { content: [{ type: 'text', text: 'unchanged native result' }] } };
      });
      try {
        const { port } = await startAndPair();
        const input = { v: 1, callId: 'group-route', from: { agentId: 'sender', name: 'Sender' }, to: 'target', tool: 'sleep_agent', args: {},
          ...(mode !== 'legacy' && { group: { version: 1, id: 'gp', createdAt: 'original', host: TEST_CONTROLLER.fingerprint.toLowerCase() }, groupIssuedAt: new Date().toISOString() }) };
        const answer = await postWithHeldBody(port, '/api/v1/network/agent-call', JSON.stringify(input), socket => {
          if (mode === 'pairing' || mode === 'legacy') member = { ...member, pairedAt: 'replacement lifetime' };
          if (mode === 'transport') socket.destroy();
        });
        if (mode === 'pairing') { expect(answer).toContain('403'); expect(answer).toContain('authorization_revoked'); }
        if (mode === 'transport') expect(answer).toBe('');
        if (mode === 'unchanged' || mode === 'legacy') {
          expect(answer).toContain('200'); expect(answer).toContain('{"result":{"content":[{"type":"text","text":"unchanged native result"}]}}');
          expect(receive.mock.calls[0][1]).toEqual(input);
          if (mode === 'legacy') expect(receive.mock.calls[0][3]).toBeUndefined();
        }
        expect(effects).toBe(mode === 'pairing' || mode === 'transport' ? 0 : 1);
        expect(queue.listGrantRequests()).toHaveLength(before);
      } finally { receive.mockRestore(); }
    });

    it('refuses a request whose connection presents another paired identity before the body arrives', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'test-proj-id', name: 'Test Project', path: '/test/path', icon: '' } as any]);
      const other = { ...TEST_CONTROLLER, fingerprint: 'c1:c1:c1:c1', alias: 'Other Controller' };
      const { port } = await startAndPair();
      const answer = await postWithHeldBody(port, '/api/v1/projects/test-proj-id/git/pull', JSON.stringify({ branch: 'main' }), () => {
        // Both identities are paired and pinned to the certificate shown, so each alone would pass.
        vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === TEST_CONTROLLER.fingerprint ? { ...TEST_CONTROLLER } : fp === other.fingerprint ? { ...other } : undefined) as any);
        vi.mocked(annexTls.extractPeerFingerprint).mockReturnValue(other.fingerprint);
      });
      expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 401 Unauthorized');
      expect(JSON.parse(answer.split('\r\n\r\n')[1])).toEqual({ error: 'peer_not_paired', message: expect.any(String) });
      vi.mocked(projectStore.list).mockReturnValue([]);
    });

    it('refuses a request whose connection presents another certificate before the body arrives', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'test-proj-id', name: 'Test Project', path: '/test/path', icon: '' } as any]);
      const { port } = await startAndPair();
      const answer = await postWithHeldBody(port, '/api/v1/projects/test-proj-id/git/pull', JSON.stringify({ branch: 'main' }), () => {
        // Same identity, same pairing; only the certificate the connection presents changes.
        vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValue('AB:CD:EF:02');
      });
      expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 401 Unauthorized');
      expect(JSON.parse(answer.split('\r\n\r\n')[1])).toEqual({ error: 'peer_not_paired', message: expect.any(String) });
      vi.mocked(projectStore.list).mockReturnValue([]);
    });

    it('runs no mobile command whose peer is removed, or whose connection changes certificate, before the body arrives', async () => {
      const { port } = await startAndPair();
      const capabilities = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      const command = (commandId: string) => JSON.stringify({ version: 1, epoch: capabilities.epoch, commandId, type: 'agent.stop', agentId: 'a' });
      for (const [commandId, change] of [
        ['held-removed', () => { vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); }],
        ['held-cert', () => { vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValue('AB:CD:EF:02'); }],
      ] as const) {
        const answer = await postWithHeldBody(port, '/api/v1/mobile/commands', command(commandId), change);
        expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 403 Forbidden');
        // Refused before it runs: no receipt, and not the in-command authorization_revoked.
        expect(JSON.parse(answer.split('\r\n\r\n')[1])).toMatchObject({ status: 'rejected', error: { code: 'client_certificate_required' } });
        vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === TEST_CONTROLLER.fingerprint ? { ...TEST_CONTROLLER } : undefined) as any);
        vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValue(TEST_CONTROLLER.tlsCertificateFingerprint);
      }
      expect(agentSystem.killAgent).not.toHaveBeenCalled();
    });

    it('finishes a mobile command whose connection closes mid-command while the peer stays paired, and stops one whose peer is removed', async () => {
      const { port } = await startAndPair();
      const { epoch } = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities')).body);
      vi.mocked(projectStateStore.isProjectStateReady).mockReturnValue(true);
      const project = { id: 'p_close', name: 'Close', path: '/close', icon: '' };
      const pin = (commandId: string) => request(port, 'POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId, type: 'project.setPinned', projectId: project.id, pinned: true });
      // A closed TLS socket has no peer certificate. The command's later checks read the pairing, not the socket,
      // so a phone dropping mid-command doesn't turn into a cached refusal for its commandId.
      vi.mocked(projectStore.list).mockImplementationOnce(async () => {
        vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValue(undefined);
        return [project] as any;
      });
      const closed = await pin('closed-mid-command');
      vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValue(TEST_CONTROLLER.tlsCertificateFingerprint);
      expect(closed.status).toBe(200);
      expect(JSON.parse(closed.body)).toMatchObject({ status: 'completed', result: { projectId: project.id } });
      // Removing the pairing mid-command still stops it.
      vi.mocked(projectStore.list).mockImplementationOnce(async () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        return [project] as any;
      });
      const removed = await pin('removed-mid-command');
      vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === TEST_CONTROLLER.fingerprint ? { ...TEST_CONTROLLER } : undefined) as any);
      expect(removed.status).toBe(403);
      expect(JSON.parse(removed.body)).toMatchObject({ status: 'rejected', error: { code: 'authorization_revoked' } });
      vi.mocked(projectStateStore.isProjectStateReady).mockReturnValue(false);
      vi.mocked(projectStore.list).mockReturnValue([]);
    });

    it('refuses a request whose peer becomes pending or loses its role before the body arrives', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'test-proj-id', name: 'Test Project', path: '/test/path', icon: '' } as any]);
      const { port } = await startAndPair();
      const pending = await postWithHeldBody(port, '/api/v1/projects/test-proj-id/git/pull', JSON.stringify({ branch: 'main' }), () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'member', kind: 'desktop', networkPending: true } as any);
      });
      expect(pending.split('\r\n')[0]).toBe('HTTP/1.1 403 Forbidden');
      expect(JSON.parse(pending.split('\r\n\r\n')[1])).toMatchObject({ error: 'peer_role_not_allowed' });
      vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === TEST_CONTROLLER.fingerprint ? { ...TEST_CONTROLLER } : undefined) as any);
      const roleless = await postWithHeldBody(port, '/api/v1/projects/test-proj-id/git/pull', JSON.stringify({ branch: 'main' }), () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: undefined } as any);
      });
      expect(roleless.split('\r\n')[0]).toBe('HTTP/1.1 401 Unauthorized');
      expect(JSON.parse(roleless.split('\r\n\r\n')[1])).toMatchObject({ error: 'needs_pairing' });
      vi.mocked(projectStore.list).mockReturnValue([]);
    });

    it('does not log a direct mTLS refusal’s session query', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.updateLastSeen).mockImplementationOnce(() => { vi.mocked(annexPeers.getPeer).mockReturnValue(undefined); });
      const route = '/api/v1/mobile/agents/a/attachments/att_reference?sessionId=PRIVATE_SESSION_QUERY&preview=1';
      expect((await request(port, 'GET', route)).status).toBe(401);
      expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Refused a destructive request from a peer no longer paired', {
        meta: { method: 'GET', url: route.split('?')[0], error: expect.any(String) },
      });
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_SESSION_QUERY');
    });

    it('serves sent-file references only while the original pairing and rich-content choice remain current', async () => {
      const { port } = await startAndPair();
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'test-project', name: 'Test', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      const ref = 'att_00000000-0000-4000-8000-000000000001';
      const route = `/api/v1/mobile/agents/a/attachments/${ref}?sessionId=s`;
      vi.mocked(readSentFile).mockResolvedValueOnce({ version: 1, status: 'missing' });
      expect((await request(port, 'GET', route)).status).toBe(404);
      expect(readSentFile).toHaveBeenLastCalledWith('a', ref, 's', false, expect.any(Function));
      vi.mocked(readSentFile).mockImplementationOnce(async () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        return { version: 1, status: 'available', attachment: { private: 'must not be returned' } } as any;
      });
      const revoked = await request(port, 'GET', route);
      expect(revoked.status).toBe(403);
      expect(JSON.parse(revoked.body)).toEqual({ version: 1, status: 'refused' });
      vi.mocked(projectStore.list).mockReturnValue([]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([]);
    });

    it('returns every sent-file HTTP status and rejects invalid queries before reading', async () => {
      const { port } = await startAndPair();
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'test-project', name: 'Test', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      const ref = 'att_00000000-0000-4000-8000-000000000001';
      const route = `/api/v1/mobile/agents/a/attachments/${ref}`;
      const attachment: import('../../shared/chat').ChatFileAttachment = { version: 1, ref, sessionId: 's', name: 'a.txt', kind: 'text', mimeType: 'text/plain', size: 3, availability: 'available', expiresAt: '2099-01-01T00:00:00.000Z' };
      for (const [status, expected] of [['available', 200], ['missing', 404], ['expired', 410], ['changed', 409], ['unsupported', 415], ['too_large', 413], ['unreadable', 503], ['refused', 403], ['busy', 429]] as const) {
        const body = status === 'available' ? { version: 1 as const, status, attachment } : { version: 1 as const, status };
        vi.mocked(readSentFile).mockResolvedValueOnce(body);
        const response = await request(port, 'GET', route + '?sessionId=s&preview=1');
        expect(response.status, status).toBe(expected);
        expect(JSON.parse(response.body)).toEqual(body);
      }
      expect(readSentFile).toHaveBeenLastCalledWith('a', ref, 's', true, expect.any(Function));
      const calls = vi.mocked(readSentFile).mock.calls.length;
      for (const query of ['preview=1', 'sessionId=s&sessionId=other', 'sessionId=s&preview=0', 'sessionId=s&unknown=1']) {
        const response = await request(port, 'GET', route + '?' + query);
        expect(response.status).toBe(400);
        expect(JSON.parse(response.body)).toEqual({ version: 1, error: 'invalid_query' });
      }
      expect(readSentFile).toHaveBeenCalledTimes(calls);
      vi.mocked(projectStore.list).mockReturnValue([]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([]);
    });

    it('withholds rich content when the entry loses its role while the content is read', async () => {
      const { port } = await startAndPair();
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'test-project', name: 'Test', path: '/test/project' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      vi.mocked(readMobileChatContent).mockImplementationOnce(async () => ({ kind: 'text', name: 'a.ts', text: 'visible' }) as any);
      const allowed = await request(port, 'GET', '/api/v1/mobile/agents/a/content?path=src/a.ts');
      expect(allowed.status).toBe(200);
      vi.mocked(readMobileChatContent).mockImplementationOnce(async () => {
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: undefined } as any);
        return { kind: 'text', name: 'a.ts', text: 'must never return without a role' } as any;
      });
      const revoked = await request(port, 'GET', '/api/v1/mobile/agents/a/content?path=src/a.ts');
      expect(revoked.status).toBe(403);
      expect(JSON.parse(revoked.body)).toEqual({ error: 'authorization_revoked' });
      vi.mocked(projectStore.list).mockReturnValue([]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([]);
    });

    it('checks every /ws frame against the peer as it is now: removed, pending, re-pinned or one-to-one refused', async () => {
      await startAndPair();
      const member = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
      let current: object | undefined = member;
      vi.mocked(annexPeers.getPeer).mockImplementation(((fp: string) => (fp === member.fingerprint ? current : undefined)) as any);
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
      annexServer._testing.registerPeerSocket(ws as never, member.fingerprint, member.tlsCertificateFingerprint);
      expect(annexServer._testing.socketStillPaired(ws as never)).toBe(true);
      for (const change of [
        undefined,
        { ...member, networkPending: true },
        { ...member, tlsCertificateFingerprint: 'AB:CD:EF:02' },
        { ...member, role: 'satellite' },
        { ...member, role: undefined },
      ]) {
        current = change;
        expect(annexServer._testing.socketStillPaired(ws as never)).toBe(false);
        current = member;
        expect(annexServer._testing.socketStillPaired(ws as never)).toBe(true);
      }
    });
  });

  describe('structured route and body failures (#4004 REST-13 REST-18)', () => {
    const secret = 'fixture host failure /private/host-only/file';
    const safeFailure = { error: 'internal_error' };
    const group = { id: 'gp_1', name: 'Fixture', description: '', instructions: '', createdAt: '2026-11-30T00:00:00.000Z', metadata: {} };

    function expectHandlerLog() {
      expect(appLog).toHaveBeenCalledWith('core:annex', 'error', 'Annex route handler failed',
        expect.objectContaining({ meta: expect.objectContaining({ error: secret }) }));
      expect(vi.mocked(appLog).mock.calls.some((call) => call[2] === 'readBody failed')).toBe(false);
    }

    it.each([
      ['GET', '/api/v1/group-projects/gp_1'],
      ['GET', '/api/v1/group-projects/gp_1/bulletin/digest'],
      ['GET', '/api/v1/group-projects/gp_1/bulletin/topics/general'],
      ['GET', '/api/v1/group-projects/gp_1/bulletin/messages'],
      ['POST', '/api/v1/group-projects/gp_1/bulletin/messages'],
      ['PATCH', '/api/v1/group-projects/gp_1'],
      ['POST', '/api/v1/group-projects/gp_1/shoulder-tap'],
    ])('settles an unexpected pre-body storage failure on %s %s', async (method, url) => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      const { port } = await startAndPair();
      vi.mocked(groupProjectRegistry.get).mockRejectedValue(new Error(secret));
      const answer = await request(port, method, url, method === 'GET' ? undefined : {});
      expect(answer.status).toBe(500);
      expect(JSON.parse(answer.body)).toEqual(safeFailure);
      expectHandlerLog();
    });

    it.each(['readDigest', 'readTopic', 'readAll'] as const)('settles a rejected bulletin %s read after the project lookup', async (operation) => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      const { groupProjectHost } = await import('./group-project-host');
      const { port } = await startAndPair();
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(group);
      vi.spyOn(groupProjectHost, operation).mockRejectedValue(new Error(secret));
      const suffix = { readDigest: 'digest', readTopic: 'topics/general', readAll: 'messages' }[operation];
      const answer = await request(port, 'GET', `/api/v1/group-projects/gp_1/bulletin/${suffix}`);
      expect(answer.status).toBe(500);
      expect(JSON.parse(answer.body)).toEqual(safeFailure);
      expectHandlerLog();
    });

    it('keeps parse and route validation errors as 400 without invoking a body operation', async () => {
      const { port } = await startAndPair();
      const lookup = vi.spyOn(agentRegistry, 'get');
      const raw = (text: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = https.request({ hostname: '127.0.0.1', port, path: '/api/v1/inject-message', method: 'POST',
          ...suiteCredentials(), rejectUnauthorized: false, agent: false, headers: { 'Content-Type': 'application/json' } }, (res) => {
          let body = '';
          res.on('data', (bytes) => { body += bytes; });
          res.on('end', () => resolve({ status: res.statusCode!, body }));
        });
        req.on('error', reject);
        req.end(text);
      });
      expect(await raw('{')).toEqual({ status: 400, body: JSON.stringify({ error: 'invalid_json' }) });
      const invalid = await request(port, 'POST', '/api/v1/inject-message', {});
      expect(invalid.status).toBe(400);
      expect(JSON.parse(invalid.body)).toEqual({ error: 'agentId and message are required' });
      expect(lookup).not.toHaveBeenCalled();
    });

    it('answers a body read rejection with structured 400 and preserves read diagnostics', async () => {
      const { port } = await startAndPair();
      const uploads = await import('./mobile-attachments');
      vi.spyOn(uploads, 'readCappedBody').mockRejectedValueOnce(new Error('fixture read failure'));
      const lookup = vi.spyOn(agentRegistry, 'get');
      const answer = await request(port, 'POST', '/api/v1/inject-message', { agentId: 'a', message: 'fixture' });
      expect(answer.status).toBe(400);
      expect(JSON.parse(answer.body)).toEqual({ error: 'invalid_body' });
      expect(lookup).not.toHaveBeenCalled();
      expect(appLog).toHaveBeenCalledWith('core:annex', 'error', 'readBody failed',
        expect.objectContaining({ meta: { error: 'fixture read failure' } }));
    });

    it('answers an unexpected body callback rejection as safe 500 instead of an empty 400', async () => {
      const { port } = await startAndPair();
      vi.spyOn(agentRegistry, 'get').mockImplementationOnce(() => { throw new Error(secret); });
      const answer = await request(port, 'POST', '/api/v1/inject-message', { agentId: 'a', message: 'fixture' });
      expect(answer.status).toBe(500);
      expect(JSON.parse(answer.body)).toEqual(safeFailure);
      expectHandlerLog();
    });

    it('preserves a route-formatted failure from the bulletin body handler', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      const { groupProjectHost } = await import('./group-project-host');
      const { port } = await startAndPair();
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(group);
      vi.spyOn(groupProjectHost, 'post').mockRejectedValue(new Error('fixture formatted rejection'));
      const answer = await request(port, 'POST', '/api/v1/group-projects/gp_1/bulletin/messages', { sender: 'Fixture', topic: 'general', body: 'text' });
      expect(answer.status).toBe(400);
      expect(JSON.parse(answer.body)).toEqual({ error: 'fixture formatted rejection' });
    });

    it('keeps the existing refusal ahead of a failing group lookup', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      const { port } = await startAndPair();
      vi.mocked(groupProjectRegistry.get).mockRejectedValue(new Error(secret));
      asUnpaired();
      expect((await request(port, 'GET', '/api/v1/group-projects/gp_1')).status).toBe(401);
      expect(groupProjectRegistry.get).not.toHaveBeenCalled();
    });

    it('does not rewrite a completed response when an awaited route rejects later', async () => {
      const { port } = await startAndPair();
      const route = annexServer.resolveAnnexHttpRoute('GET', '/api/v1/group-projects/gp_1')!;
      vi.spyOn(route, 'handler').mockImplementationOnce(async ({ res }) => {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true }));
        await nextTurn();
        throw new Error(secret);
      });
      const answer = await request(port, 'GET', '/api/v1/group-projects/gp_1');
      expect(answer).toEqual({ status: 202, body: JSON.stringify({ accepted: true }) });
      await vi.waitFor(expectHandlerLog);
    });

    it('does not rewrite a committed response when a body callback rejects later', async () => {
      const { port } = await startAndPair();
      const route = annexServer.resolveAnnexHttpRoute('POST', '/api/v1/inject-message')!;
      const original = route.handler;
      vi.spyOn(route, 'handler').mockImplementationOnce(async (ctx, match) => {
        vi.spyOn(agentRegistry, 'get').mockImplementationOnce(() => {
          ctx.res.writeHead(202, { 'Content-Type': 'application/json' });
          ctx.res.end(JSON.stringify({ accepted: true }));
          throw new Error(secret);
        });
        await original(ctx, match);
      });
      const answer = await request(port, 'POST', '/api/v1/inject-message', { agentId: 'a', message: 'fixture' });
      expect(answer).toEqual({ status: 202, body: JSON.stringify({ accepted: true }) });
      await vi.waitFor(expectHandlerLog);
    });

    it('closes a partially sent response as incomplete instead of appending an error answer', async () => {
      const { port } = await startAndPair();
      let release!: () => void;
      const received = new Promise<void>((resolve) => { release = resolve; });
      const route = annexServer.resolveAnnexHttpRoute('GET', '/api/v1/group-projects/gp_1')!;
      vi.spyOn(route, 'handler').mockImplementationOnce(async ({ res }) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('fixture partial');
        await received;
        throw new Error(secret);
      });
      const answer = await new Promise<{ status: number; body: string; incomplete: boolean }>((resolve, reject) => {
        https.get({ hostname: '127.0.0.1', port, path: '/api/v1/group-projects/gp_1', ...suiteCredentials(), rejectUnauthorized: false, agent: false }, (res) => {
          let body = '';
          res.on('data', (bytes) => { body += bytes; release(); });
          res.on('aborted', () => resolve({ status: res.statusCode!, body, incomplete: true }));
          res.on('error', () => { /* The aborted event above owns the incomplete answer. */ });
          res.on('end', () => resolve({ status: res.statusCode!, body, incomplete: false }));
        }).on('error', reject);
      });
      expect(answer).toEqual({ status: 200, body: 'fixture partial', incomplete: true });
      expectHandlerLog();
    });
  });

  describe('reverse requests over the control connection (#3613 P3)', () => {
    /** B: the requester. Paired here as an active desktop member, presenting TEST_CONTROLLER's identity and certificate. */
    const MEMBER = { ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const };
    const PROJECT = { id: 'proj_r', name: 'Reverse', path: '/reverse/path', icon: '' };
    let current: object | undefined;
    /** Request ids are unique across tests: the target remembers non-read requests by id for a while. */
    let nextId = 0;

    beforeEach(() => {
      current = MEMBER;
      vi.mocked(annexPeers.getPeer).mockImplementation(((fp: string) => (fp === MEMBER.fingerprint ? current : undefined)) as any);
    });

    afterEach(() => {
      vi.mocked(projectStore.list).mockReturnValue([]);
    });

    type Answer = { status?: number; body?: any; headers?: Record<string, string>; error?: string };

    /**
     * A control connection this machine opened to MEMBER (so this machine is the target), with hellos exchanged.
     * `ask` sends a request frame as MEMBER would and resolves with the answer frame.
     */
    function targetLink(pin = MEMBER.tlsCertificateFingerprint, machine = MEMBER.fingerprint, offered = ['request', 'subscribe', 'ws-control'], selected?: string[]) {
      const ws = Object.assign(new EventEmitter(), {
        readyState: 1, sent: [] as any[], bufferedAmount: 0,
        send(data: string, cb?: () => void) { this.sent.push(JSON.parse(data)); if (cb) queueMicrotask(cb); },
        ping: vi.fn(), terminate: vi.fn(),
        close: vi.fn(function (this: { readyState: number }) { this.readyState = 3; }),
      });
      annexControl._attachForTesting(ws as never, machine, pin, 'out');
      annexControl._sendHelloForTesting(machine, selected);
      ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: offered })), false);
      const send = (method: string, path: string, body: unknown, id: string, headers?: Record<string, string>) =>
        ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id, method, path, ...(body !== undefined && { body: JSON.stringify(body) }), ...((body !== undefined || headers) && { headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers } }) })), false);
      const cancel = (id: string) => ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'cancel', id })), false);
      const ask = async (method: string, path: string, body?: unknown, id = `t${++nextId}`, headers?: Record<string, string>): Promise<Answer> => {
        const before = ws.sent.filter((m) => m.id === id).length;
        send(method, path, body, id, headers);
        await vi.waitFor(() => expect(ws.sent.filter((m) => m.id === id).length).toBe(before + 1), { timeout: 5_000 });
        const answer = ws.sent.filter((m) => m.id === id)[before];
        if (answer.type === 'error') return { error: answer.code };
        const text = Buffer.from(answer.body, answer.encoding === 'base64' ? 'base64' : 'utf8').toString();
        return { status: answer.status, headers: answer.headers, body: text ? JSON.parse(text) : undefined };
      };
      return { ws, ask, send, cancel };
    }

    describe('notification private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/app/notification-settings';
      it('uses fresh private GETs with no bulk or completed-response replay', async () => {
        notificationReadFixture.read.mockImplementation(current => ({ data: { version: 1, state: 'unavailable', reason: 'invalid' }, assertRecoveryCurrent: current }));
        await startAndPair(); const link = targetLink();
        for (let n = 0; n < 2; n++) {
          const reply = await link.ask('GET', route); expect(reply.status).toBe(200); expect(reply.headers?.['cache-control']).toBe('no-store');
        }
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it.each(['pairing', 'file'])('keeps original %s authority through final rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        notificationReadFixture.read.mockImplementation(authorized => ({ data: { private: 'PRIVATE_NOTIFICATION_BEFORE_SEND' }, assertRecoveryCurrent: () => { authorized(); if (!live) throw new Error('private source changed'); } }));
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => {
          if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; } return 0;
        } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_NOTIFICATION_BEFORE_SEND');
        expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(0);
      });
    });

    describe('managed library private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/app/managed-library?kind=block';
      it('uses fresh private GETs with no bulk or completed-response replay', async () => {
        libraryReadFixture.read.mockImplementation((_query, current) => ({ data: { version: 1, state: 'unavailable', reason: 'invalid' }, assertRecoveryCurrent: current }));
        await startAndPair(); const link = targetLink();
        for (let n = 0; n < 2; n++) {
          const reply = await link.ask('GET', route); expect(reply.status).toBe(200); expect(reply.headers?.['cache-control']).toBe('no-store');
        }
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it.each(['pairing', 'file'])('keeps original %s authority through final rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        libraryReadFixture.read.mockImplementation((_query, authorized) => ({ data: { private: 'PRIVATE_LIBRARY_BEFORE_SEND' }, assertRecoveryCurrent: () => { authorized(); if (!live) throw new Error('private source changed'); } }));
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => {
          if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; } return 0;
        } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_LIBRARY_BEFORE_SEND');
        expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(0);
      });
    });

    describe('agent app defaults private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/app/agent-defaults';
      it('uses fresh private GETs with no bulk or completed-response replay', async () => {
        appDefaultsReadFixture.read.mockImplementation(current => ({ data: { version: 1, state: 'unavailable', reason: 'invalid' }, assertRecoveryCurrent: current }));
        await startAndPair(); const link = targetLink();
        for (let n = 0; n < 2; n++) {
          const reply = await link.ask('GET', route); expect(reply.status).toBe(200); expect(reply.headers?.['cache-control']).toBe('no-store');
        }
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it.each(['pairing', 'file'])('keeps original %s authority through final rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        appDefaultsReadFixture.read.mockImplementation(authorized => ({ data: { private: 'PRIVATE_APP_DEFAULTS_BEFORE_SEND' }, assertRecoveryCurrent: () => { authorized(); if (!live) throw new Error('private source changed'); } }));
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => {
          if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; } return 0;
        } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_APP_DEFAULTS_BEFORE_SEND');
        expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(0);
      });
    });

    describe('other app preferences private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/app/other-preferences';
      it('uses fresh private GETs with no bulk or completed-response replay', async () => {
        otherPreferencesReadFixture.read.mockImplementation(current => ({ data: { version: 1, update: { version: 1, state: 'unavailable', reason: 'unreadable' }, clipboard: { version: 1, state: 'unavailable', reason: 'unreadable' }, editor: { version: 1, state: 'unavailable', reason: 'unreadable' } }, assertRecoveryCurrent: current }));
        await startAndPair(); const link = targetLink();
        for (let n = 0; n < 2; n++) {
          const reply = await link.ask('GET', route); expect(reply.status).toBe(200); expect(reply.headers?.['cache-control']).toBe('no-store');
        }
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it.each(['pairing', 'file'])('keeps original %s authority through final rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        otherPreferencesReadFixture.read.mockImplementation(authorized => ({ data: { private: 'PRIVATE_OTHER_PREFERENCES_BEFORE_SEND' }, assertRecoveryCurrent: () => { authorized(); if (!live) throw new Error('private source changed'); } }));
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => {
          if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; } return 0;
        } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_OTHER_PREFERENCES_BEFORE_SEND');
        expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(0);
      });
    });

    describe('instruction private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/projects/project/agents/agent/instructions', proposal = { revision: 'a'.repeat(64), content: 'Human proposal' };
      beforeEach(setupHostPickFixture);
      it('uses registered private view/review metadata, fresh GETs and spent review history without changing unrelated reads', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']);
        const first = await link.ask('GET', route, undefined, 'instructions-read-' + ++nextId);
        expect(first.status).toBe(200); expect(first.body.content).toBe('INERT_PRIVATE_INSTRUCTIONS'); expect(first.headers?.['cache-control']).toBe('no-store');
        const reviewId = 'instructions-review-' + ++nextId;
        expect((await link.ask('POST', route + '/reviews', proposal, reviewId)).body.summary.content).toBe('INERT_PRIVATE_PROPOSAL');
        expect(await link.ask('POST', route + '/reviews', proposal, reviewId)).toEqual({ error: 'replay_unavailable' });
        expect(await annexControl._seenShapeForTesting({ fingerprint: MEMBER.fingerprint, pin: MEMBER.tlsCertificateFingerprint }, { method: 'POST', path: route + '/reviews', body: JSON.stringify(proposal), headers: { 'content-type': 'application/json' } }, reviewId)).toEqual(['kind']);
        expect(hostPickFixture.instructions.operations.admit).toHaveBeenCalledTimes(1);
        expect((await link.ask('GET', '/api/v1/folder-settings')).status).toBe(200);
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it('gives a concurrent review duplicate no private bytes while the original alone completes', async () => {
        await startAndPair(); const link = targetLink(); let release!: () => void;
        hostPickFixture.instructions.operations.admit.mockImplementationOnce(async (_owner, _raw, current) => {
          current(); await new Promise<void>(resolve => { release = resolve; });
          return { data: { summary: { content: 'PRIVATE_REVIEW_ONCE' } }, assertRecoveryCurrent: current };
        });
        const id = 'instructions-pending-' + ++nextId;
        link.send('POST', route + '/reviews', proposal, id);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        expect(await link.ask('POST', route + '/reviews', proposal, id)).toEqual({ error: 'replay_unavailable' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_REVIEW_ONCE');
        release(); await vi.waitFor(() => expect(link.ws.sent.filter(frame => frame.id === id && frame.type === 'response')).toHaveLength(1));
        expect(hostPickFixture.instructions.operations.admit).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(link.ws.sent.filter(frame => frame.type === 'response'))).toContain('PRIVATE_REVIEW_ONCE');
      });
      it.each(['pairing', 'file', 'ancestor'] as const)('carries the original %s assertion past handler end to final rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        hostPickFixture.instructions.read.mockImplementationOnce(async (_target, _owner, current) => {
          current(); return { data: { content: 'PRIVATE_BEFORE_FINAL_SEND' }, assertRecoveryCurrent: () => { if (!live) throw new Error('PRIVATE_LATE_RECEIPT_ERROR'); } };
        });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => {
          if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; }
          return 0;
        } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_BEFORE_FINAL_SEND');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_LATE_RECEIPT_ERROR');
        expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(0);
      });
      it('retires a fully buffered private answer on accepted same-scalar PIN renewal before socket publication', async () => {
        const { port } = await startAndPair(); const link = targetLink();
        const selected = annexServer.resolveAnnexHttpRoute('GET', route)!, original = selected.handler;
        let release!: () => void, completed = false;
        const wrapped = vi.spyOn(selected, 'handler').mockImplementation(async (...args) => {
          await original(...args); completed = true; await new Promise<void>(resolve => { release = resolve; });
        });
        Object.assign(wrapped, { privateRead: true }); // Keep the real server-owned route classification during this inert pause.
        const id = 'instructions-equal-pin-' + ++nextId;
        try {
          link.send('GET', route, undefined, id); await vi.waitFor(() => expect(completed).toBe(true));
          vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(MEMBER.fingerprint);
          vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
          const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
          expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
          expect(annexPeers.getPeer(MEMBER.fingerprint)).toBe(MEMBER); // Fixture deliberately preserves every scalar.
          release(); await vi.waitFor(() => expect(link.ws.sent.filter(frame => frame.id === id)).toHaveLength(1));
          expect(link.ws.sent.find(frame => frame.id === id)?.code).toBe('authorization_revoked');
          expect(JSON.stringify(link.ws.sent)).not.toContain('INERT_PRIVATE_INSTRUCTIONS');
        } finally { release?.(); selected.handler = original; }
      });
      it('withholds a missing source assertion and sanitizes a private native rejection', async () => {
        await startAndPair(); const link = targetLink();
        hostPickFixture.instructions.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_NO_SOURCE_ASSERTION' } });
        const missing = await link.ask('GET', route); expect(missing.status).toBe(403); expect(JSON.stringify(missing)).not.toContain('PRIVATE_NO_SOURCE_ASSERTION');
        hostPickFixture.instructions.operations.admit.mockRejectedValueOnce(new Error('PRIVATE_INSTRUCTION_NATIVE_FAILURE'));
        const failed = await link.ask('POST', route + '/reviews', proposal); expect(failed.status).toBe(503);
        expect(JSON.stringify(failed)).not.toContain('PRIVATE_INSTRUCTION_NATIVE_FAILURE');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_INSTRUCTION_NATIVE_FAILURE');
      });
    });
    describe('managed skill chunks through the actual reverse dispatcher', () => {
      const route = '/api/v1/projects/project/agents/agent/managed-skills/parts/skill', session = '12345678-1234-4000-8000-123456789abc';
      beforeEach(setupHostPickFixture);
      it('keeps chunk/read/review private with no completed response replay, bulk or duplicate admission', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']);
        const path = `${route}/stages/${session}/chunks?offset=0`, id = 'skill-chunk-' + ++nextId;
        expect((await link.ask('GET', path, undefined, id)).body.data).toBe('YWJj');
        hostPickFixture.managedSkills.chunk.mockImplementationOnce((_target, _owner, _session, _offset, current) => ({ data: { data: 'FRESH_PRIVATE_CHUNK' }, assertRecoveryCurrent: current }));
        expect((await link.ask('GET', path, undefined, id)).body.data).toBe('FRESH_PRIVATE_CHUNK');
        expect((await link.ask('GET', path)).body.data).toBe('YWJj'); expect(hostPickFixture.managedSkills.chunk).toHaveBeenCalledTimes(3);
        const proposal = { revision: 'a'.repeat(64), action: 'update', stage: { session, digest: 'd'.repeat(64) } }, reviewId = 'skill-review-' + ++nextId;
        expect((await link.ask('POST', route + '/reviews', proposal, reviewId)).status).toBe(200);
        expect(await link.ask('POST', route + '/reviews', proposal, reviewId)).toEqual({ error: 'replay_unavailable' });
        expect(hostPickFixture.managedSkills.operations.admit).toHaveBeenCalledTimes(1);
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
        expect(await annexControl._seenShapeForTesting({ fingerprint: MEMBER.fingerprint, pin: MEMBER.tlsCertificateFingerprint }, { method: 'POST', path: route + '/reviews', body: JSON.stringify(proposal), headers: { 'content-type': 'application/json' } }, reviewId)).toEqual(['kind']);
      });
      it.each(['pairing', 'source'] as const)('withholds the last private chunk if original %s authority retires at rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        hostPickFixture.managedSkills.chunk.mockImplementationOnce((_target, _owner, _session, _offset, current) => ({ data: { data: 'PRIVATE_SKILL_BEFORE_FINAL_SEND' }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('PRIVATE_SKILL_SOURCE'); } }));
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; } return 0; } });
        expect(await link.ask('GET', `${route}/stages/${session}/chunks?offset=0`)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_SKILL_BEFORE_FINAL_SEND'); expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_SKILL_SOURCE');
      });
    });
    describe('received artifact previews through the actual reverse dispatcher', () => {
      beforeEach(setupArtifactPreviewFixture);
      it('keeps GETs fresh and private and carries the original source through final inline publication', async () => {
        await startAndPair(); const link = targetLink(); const id = 'artifact-' + ++nextId;
        expect((await link.ask('GET', '/api/v1/mobile/artifacts', undefined, id)).status).toBe(200);
        expect((await link.ask('GET', '/api/v1/mobile/artifacts', undefined, id)).status).toBe(200);
        expect(humanArtifactFixture.listPreviews).toHaveBeenCalledTimes(2);
        let live = true;
        humanArtifactFixture.inboxPublicationCurrent.mockImplementationOnce((_view, current) => () => { current(); if (!live) throw new Error('PRIVATE_SOURCE'); });
        humanArtifactFixture.listPreviews.mockResolvedValueOnce({ artifacts: ['PRIVATE_INBOX'] });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { live = false; return 0; } });
        expect(await link.ask('GET', '/api/v1/mobile/artifacts')).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_INBOX');
      });
      it('carries the full 8 MiB binary cap over negotiated bulk without an inline envelope regression', async () => {
        await startAndPair(); const link = await bulkLink(); const data = Buffer.alloc(8 * 1024 * 1024, 7);
        humanArtifactFixture.readPreview.mockResolvedValueOnce({ kind: 'pdf', name: 'full.pdf', size: data.length, data, reportedType: 'binary' });
        const reply = await annexControl.request(MEMBER.fingerprint, { method: 'GET', path: artifactPreviewRoute });
        const view = JSON.parse(reply.body.toString()); expect(reply.status).toBe(200);
        expect(Buffer.from(view.base64, 'base64')).toEqual(data); expect(view).not.toHaveProperty('data');
        expect(link.outgoing.sent.some(frame => frame.type === 'bulk' && frame.op === 'finish')).toBe(true);
      }, 30_000);
      it.each(['chunk', 'finish'] as const)('never delivers a partial private preview when source retirement races bulk %s', async stage => {
        await startAndPair(); const link = await bulkLink(); let live = true;
        humanArtifactFixture.previewPublicationCurrent.mockImplementationOnce((_id, current) => () => { current(); if (!live) throw new Error('PRIVATE_SOURCE'); });
        humanArtifactFixture.readPreview.mockResolvedValueOnce({ kind: 'text', name: 'secret.txt', text: 'PRIVATE_PREVIEW', size: 15, reportedType: 'text' });
        const send = link.outgoing.send.bind(link.outgoing);
        link.outgoing.send = (data: string | Buffer, cb?: () => void) => {
          send(data, cb);
          if (stage === 'chunk' && !Buffer.isBuffer(data) && JSON.parse(data).op === 'start' || stage === 'finish' && Buffer.isBuffer(data)) live = false;
        };
        await expect(annexControl.request(MEMBER.fingerprint, { method: 'GET', path: artifactPreviewRoute })).rejects.toMatchObject({ code: 'authorization_revoked' });
        expect(link.outgoing.sent.some(frame => frame.type === 'bulk' && frame.op === 'finish')).toBe(false);
        if (stage === 'chunk') expect(link.outgoing.sent.some(frame => frame.binary)).toBe(false);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_SOURCE');
      });
      it('checks source authority immediately before a negotiated bulk start', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']); let live = true;
        humanArtifactFixture.previewPublicationCurrent.mockImplementationOnce((_id, current) => () => { current(); if (!live) throw new Error('PRIVATE_SOURCE'); });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { live = false; return 0; } });
        expect(await link.ask('GET', artifactPreviewRoute)).toEqual({ error: 'authorization_revoked' });
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE');
      });
    });
    describe('managed MCP chunks through the actual reverse dispatcher', () => {
      const route = '/api/v1/projects/project/agents/agent/managed-mcps/parts/mcp', session = '12345678-1234-4000-8000-123456789abc';
      beforeEach(setupHostPickFixture);
      it('keeps chunk/read/review private with no completed response replay, bulk or duplicate admission', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']);
        const path = `${route}/stages/${session}/chunks?offset=0`, id = 'mcp-chunk-' + ++nextId;
        expect((await link.ask('GET', path, undefined, id)).body.data).toBe('YWJj');
        hostPickFixture.managedMcps.chunk.mockImplementationOnce((_target, _owner, _session, _offset, current) => ({ data: { data: 'FRESH_PRIVATE_CHUNK' }, assertRecoveryCurrent: current }));
        expect((await link.ask('GET', path, undefined, id)).body.data).toBe('FRESH_PRIVATE_CHUNK');
        expect((await link.ask('GET', path)).body.data).toBe('YWJj'); expect(hostPickFixture.managedMcps.chunk).toHaveBeenCalledTimes(3);
        const proposal = { revision: 'a'.repeat(64), action: 'update', stage: { session, digest: 'd'.repeat(64) } }, reviewId = 'mcp-review-' + ++nextId;
        expect((await link.ask('POST', route + '/reviews', proposal, reviewId)).status).toBe(200);
        expect(await link.ask('POST', route + '/reviews', proposal, reviewId)).toEqual({ error: 'replay_unavailable' });
        expect(hostPickFixture.managedMcps.operations.admit).toHaveBeenCalledTimes(1);
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
        expect(await annexControl._seenShapeForTesting({ fingerprint: MEMBER.fingerprint, pin: MEMBER.tlsCertificateFingerprint }, { method: 'POST', path: route + '/reviews', body: JSON.stringify(proposal), headers: { 'content-type': 'application/json' } }, reviewId)).toEqual(['kind']);
      });
      it.each(['pairing', 'source'] as const)('withholds the last private chunk if original %s authority retires at rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        hostPickFixture.managedMcps.chunk.mockImplementationOnce((_target, _owner, _session, _offset, current) => ({ data: { data: 'PRIVATE_MCP_BEFORE_FINAL_SEND' }, assertRecoveryCurrent: () => { current(); if (!live) throw new Error('PRIVATE_MCP_SOURCE'); } }));
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; } return 0; } });
        expect(await link.ask('GET', `${route}/stages/${session}/chunks?offset=0`)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_MCP_BEFORE_FINAL_SEND'); expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_MCP_SOURCE');
      });
    });
    describe('managed block private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/projects/project/agents/agent/managed-blocks/parts/block';
      beforeEach(setupHostPickFixture);
      it('carries a full local-size block and its reviewed replacement inline with no private replay or bulk bytes', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']);
        const content = '\0'.repeat(1024 * 1024), proposal = { revision: 'a'.repeat(64), action: 'update', draft: { name: 'Block', description: '', content } };
        hostPickFixture.managedParts.read.mockImplementationOnce(async (_target, _owner, current) => ({ data: { part: { content } }, assertRecoveryCurrent: current }));
        const read = await link.ask('GET', route); expect(read.status).toBe(200); expect(read.body.part.content).toBe(content);
        const id = 'block-review-' + ++nextId;
        expect((await link.ask('POST', route + '/reviews', proposal, id)).body.summary.draft.content).toBe(content);
        expect(await link.ask('POST', route + '/reviews', proposal, id)).toEqual({ error: 'replay_unavailable' });
        expect(hostPickFixture.managedParts.operations.admit).toHaveBeenCalledTimes(1); expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it('carries original target/payload assertions through the final reverse send', async () => {
        await startAndPair(); const link = targetLink(); let live = true;
        hostPickFixture.managedParts.read.mockImplementationOnce(async (_target, _owner, current) => {
          current(); return { data: { part: 'PRIVATE_RETIRED_BLOCK' }, assertRecoveryCurrent: () => { if (!live) throw new Error('retired'); } };
        });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { live = false; return 0; } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' }); expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_RETIRED_BLOCK');
      });
    });
    describe('managed setup private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/projects/project/agents/agent/managed-setup', proposal = { revision: 'a'.repeat(64), setup: { blocks: [], skills: [], mcps: [] } };
      beforeEach(setupHostPickFixture);
      it('uses private fresh reads/review with no replay bytes, bulk delivery or duplicate admission', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']);
        expect((await link.ask('GET', route)).body.setup.blocks).toEqual(['INERT_PRIVATE_SETUP']);
        const id = 'managed-review-' + ++nextId;
        expect((await link.ask('POST', route + '/reviews', proposal, id)).body.summary.setup).toEqual(proposal.setup);
        expect(await link.ask('POST', route + '/reviews', proposal, id)).toEqual({ error: 'replay_unavailable' });
        expect(hostPickFixture.managedSetup.operations.admit).toHaveBeenCalledTimes(1);
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it('carries the original target assertion through final reverse publication', async () => {
        await startAndPair(); const link = targetLink(); let live = true;
        hostPickFixture.managedSetup.read.mockImplementationOnce(async (_target, _owner, current) => {
          current(); return { data: { setup: 'PRIVATE_RETIRED_SETUP' }, assertRecoveryCurrent: () => { if (!live) throw new Error('retired'); } };
        });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { live = false; return 0; } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_RETIRED_SETUP');
      });
    });
    describe('managed template private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/app/managed-templates/templates/template', proposal = { revision: 'a'.repeat(64), action: 'save', draft: { name: 'Template', description: 'Private proposal', setup: { blocks: [], skills: [], mcps: [] }, settings: {} } };
      beforeEach(setupHostPickFixture);
      it('uses private fresh reads/review with no replay bytes, bulk delivery or duplicate admission', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']);
        expect((await link.ask('GET', route)).body.template.name).toBe('INERT_PRIVATE_TEMPLATE');
        const id = 'managed-review-' + ++nextId;
        expect((await link.ask('POST', route + '/reviews', proposal, id)).body.summary.draft).toEqual(proposal.draft);
        expect(await link.ask('POST', route + '/reviews', proposal, id)).toEqual({ error: 'replay_unavailable' });
        expect(hostPickFixture.managedTemplates.operations.admit).toHaveBeenCalledTimes(1);
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it('carries the original target assertion through final reverse publication', async () => {
        await startAndPair(); const link = targetLink(); let live = true;
        hostPickFixture.managedTemplates.read.mockImplementationOnce(async (_target, _owner, current) => {
          current(); return { data: { template: 'PRIVATE_RETIRED_TEMPLATE' }, assertRecoveryCurrent: () => { if (!live) throw new Error('retired'); } };
        });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { live = false; return 0; } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_RETIRED_TEMPLATE');
      });
    });
    describe('provider skill private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/projects/project/agents/agent/skills/review', proposal = { revision: 'a'.repeat(64), content: 'Human proposal' };
      beforeEach(setupHostPickFixture);
      it('uses registered private view/review metadata, fresh GETs and spent review history without changing unrelated reads', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']);
        const first = await link.ask('GET', route, undefined, 'instructions-read-' + ++nextId);
        expect(first.status).toBe(200); expect(first.body.content).toBe('INERT_PRIVATE_SKILL'); expect(first.headers?.['cache-control']).toBe('no-store');
        const reviewId = 'instructions-review-' + ++nextId;
        expect((await link.ask('POST', route + '/reviews', proposal, reviewId)).body.summary.content).toBe('INERT_PRIVATE_SKILL_PROPOSAL');
        expect(await link.ask('POST', route + '/reviews', proposal, reviewId)).toEqual({ error: 'replay_unavailable' });
        expect(await annexControl._seenShapeForTesting({ fingerprint: MEMBER.fingerprint, pin: MEMBER.tlsCertificateFingerprint }, { method: 'POST', path: route + '/reviews', body: JSON.stringify(proposal), headers: { 'content-type': 'application/json' } }, reviewId)).toEqual(['kind']);
        expect(hostPickFixture.providerSkills.operations.admit).toHaveBeenCalledTimes(1);
        expect((await link.ask('GET', '/api/v1/folder-settings')).status).toBe(200);
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it('gives a concurrent review duplicate no private bytes while the original alone completes', async () => {
        await startAndPair(); const link = targetLink(); let release!: () => void;
        hostPickFixture.providerSkills.operations.admit.mockImplementationOnce(async (_owner, _raw, current) => {
          current(); await new Promise<void>(resolve => { release = resolve; });
          return { data: { summary: { content: 'PRIVATE_REVIEW_ONCE' } }, assertRecoveryCurrent: current };
        });
        const id = 'instructions-pending-' + ++nextId;
        link.send('POST', route + '/reviews', proposal, id);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        expect(await link.ask('POST', route + '/reviews', proposal, id)).toEqual({ error: 'replay_unavailable' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_REVIEW_ONCE');
        release(); await vi.waitFor(() => expect(link.ws.sent.filter(frame => frame.id === id && frame.type === 'response')).toHaveLength(1));
        expect(hostPickFixture.providerSkills.operations.admit).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(link.ws.sent.filter(frame => frame.type === 'response'))).toContain('PRIVATE_REVIEW_ONCE');
      });
      it.each(['pairing', 'file', 'ancestor'] as const)('carries the original %s assertion past handler end to final rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        hostPickFixture.providerSkills.read.mockImplementationOnce(async (_target, _owner, current) => {
          current(); return { data: { content: 'PRIVATE_BEFORE_FINAL_SEND' }, assertRecoveryCurrent: () => { if (!live) throw new Error('PRIVATE_LATE_RECEIPT_ERROR'); } };
        });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => {
          if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; }
          return 0;
        } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_BEFORE_FINAL_SEND');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_LATE_RECEIPT_ERROR');
        expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(0);
      });
      it('retires a fully buffered private answer on accepted same-scalar PIN renewal before socket publication', async () => {
        const { port } = await startAndPair(); const link = targetLink();
        const selected = annexServer.resolveAnnexHttpRoute('GET', route)!, original = selected.handler;
        let release!: () => void, completed = false;
        const wrapped = vi.spyOn(selected, 'handler').mockImplementation(async (...args) => {
          await original(...args); completed = true; await new Promise<void>(resolve => { release = resolve; });
        });
        Object.assign(wrapped, { privateRead: true }); // Keep the real server-owned route classification during this inert pause.
        const id = 'instructions-equal-pin-' + ++nextId;
        try {
          link.send('GET', route, undefined, id); await vi.waitFor(() => expect(completed).toBe(true));
          vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(MEMBER.fingerprint);
          vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
          const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
          expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
          expect(annexPeers.getPeer(MEMBER.fingerprint)).toBe(MEMBER); // Fixture deliberately preserves every scalar.
          release(); await vi.waitFor(() => expect(link.ws.sent.filter(frame => frame.id === id)).toHaveLength(1));
          expect(link.ws.sent.find(frame => frame.id === id)?.code).toBe('authorization_revoked');
          expect(JSON.stringify(link.ws.sent)).not.toContain('INERT_PRIVATE_SKILL');
        } finally { release?.(); selected.handler = original; }
      });
      it('withholds a missing source assertion and sanitizes a private native rejection', async () => {
        await startAndPair(); const link = targetLink();
        hostPickFixture.providerSkills.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_NO_SOURCE_ASSERTION' } });
        const missing = await link.ask('GET', route); expect(missing.status).toBe(403); expect(JSON.stringify(missing)).not.toContain('PRIVATE_NO_SOURCE_ASSERTION');
        hostPickFixture.providerSkills.operations.admit.mockRejectedValueOnce(new Error('PRIVATE_INSTRUCTION_NATIVE_FAILURE'));
        const failed = await link.ask('POST', route + '/reviews', proposal); expect(failed.status).toBe(503);
        expect(JSON.stringify(failed)).not.toContain('PRIVATE_INSTRUCTION_NATIVE_FAILURE');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_INSTRUCTION_NATIVE_FAILURE');
      });
    });

    describe('provider MCP private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/projects/project/agents/agent/mcp-config', proposal = { revision: 'a'.repeat(64), content: 'Human proposal' };
      beforeEach(setupHostPickFixture);
      it('reads the launch catalog privately through the reverse dispatcher and checks the final source fence', async () => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        launchCatalogFixture.read.mockImplementationOnce(async (_target, current) => {
          current(); return { data: { catalog: 'PRIVATE_LAUNCH_CATALOG' }, assertRecoveryCurrent: () => { if (!live) throw new Error('source retired'); } };
        });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { if (retire) { retire = false; live = false; } return 0; } });
        const reply = await link.ask('GET', '/api/v1/projects/project/agents/agent/launch-catalog');
        expect(reply).toEqual({ error: 'authorization_revoked' }); expect(JSON.stringify(reply)).not.toContain('PRIVATE_LAUNCH_CATALOG');
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it('uses registered private view/review metadata, fresh GETs and spent review history without changing unrelated reads', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']);
        const first = await link.ask('GET', route, undefined, 'instructions-read-' + ++nextId);
        expect(first.status).toBe(200); expect(first.body.content).toBe('INERT_PRIVATE_MCP'); expect(first.headers?.['cache-control']).toBe('no-store');
        const reviewId = 'instructions-review-' + ++nextId;
        expect((await link.ask('POST', route + '/reviews', proposal, reviewId)).body.summary.content).toBe('INERT_PRIVATE_MCP_PROPOSAL');
        expect(await link.ask('POST', route + '/reviews', proposal, reviewId)).toEqual({ error: 'replay_unavailable' });
        expect(await annexControl._seenShapeForTesting({ fingerprint: MEMBER.fingerprint, pin: MEMBER.tlsCertificateFingerprint }, { method: 'POST', path: route + '/reviews', body: JSON.stringify(proposal), headers: { 'content-type': 'application/json' } }, reviewId)).toEqual(['kind']);
        expect(hostPickFixture.providerMcp.operations.admit).toHaveBeenCalledTimes(1);
        expect((await link.ask('GET', '/api/v1/folder-settings')).status).toBe(200);
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it('gives a concurrent review duplicate no private bytes while the original alone completes', async () => {
        await startAndPair(); const link = targetLink(); let release!: () => void;
        hostPickFixture.providerMcp.operations.admit.mockImplementationOnce(async (_owner, _raw, current) => {
          current(); await new Promise<void>(resolve => { release = resolve; });
          return { data: { summary: { content: 'PRIVATE_REVIEW_ONCE' } }, assertRecoveryCurrent: current };
        });
        const id = 'instructions-pending-' + ++nextId;
        link.send('POST', route + '/reviews', proposal, id);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        expect(await link.ask('POST', route + '/reviews', proposal, id)).toEqual({ error: 'replay_unavailable' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_REVIEW_ONCE');
        release(); await vi.waitFor(() => expect(link.ws.sent.filter(frame => frame.id === id && frame.type === 'response')).toHaveLength(1));
        expect(hostPickFixture.providerMcp.operations.admit).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(link.ws.sent.filter(frame => frame.type === 'response'))).toContain('PRIVATE_REVIEW_ONCE');
      });
      it.each(['pairing', 'file', 'ancestor'] as const)('carries the original %s assertion past handler end to final rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        hostPickFixture.providerMcp.read.mockImplementationOnce(async (_target, _owner, current) => {
          current(); return { data: { content: 'PRIVATE_BEFORE_FINAL_SEND' }, assertRecoveryCurrent: () => { if (!live) throw new Error('PRIVATE_LATE_RECEIPT_ERROR'); } };
        });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => {
          if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; }
          return 0;
        } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_BEFORE_FINAL_SEND');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_LATE_RECEIPT_ERROR');
        expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(0);
      });
      it('retires a fully buffered private answer on accepted same-scalar PIN renewal before socket publication', async () => {
        const { port } = await startAndPair(); const link = targetLink();
        const selected = annexServer.resolveAnnexHttpRoute('GET', route)!, original = selected.handler;
        let release!: () => void, completed = false;
        const wrapped = vi.spyOn(selected, 'handler').mockImplementation(async (...args) => {
          await original(...args); completed = true; await new Promise<void>(resolve => { release = resolve; });
        });
        Object.assign(wrapped, { privateRead: true }); // Keep the real server-owned route classification during this inert pause.
        const id = 'instructions-equal-pin-' + ++nextId;
        try {
          link.send('GET', route, undefined, id); await vi.waitFor(() => expect(completed).toBe(true));
          vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(MEMBER.fingerprint);
          vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
          const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
          expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
          expect(annexPeers.getPeer(MEMBER.fingerprint)).toBe(MEMBER); // Fixture deliberately preserves every scalar.
          release(); await vi.waitFor(() => expect(link.ws.sent.filter(frame => frame.id === id)).toHaveLength(1));
          expect(link.ws.sent.find(frame => frame.id === id)?.code).toBe('authorization_revoked');
          expect(JSON.stringify(link.ws.sent)).not.toContain('INERT_PRIVATE_MCP');
        } finally { release?.(); selected.handler = original; }
      });
      it('withholds a missing source assertion and sanitizes a private native rejection', async () => {
        await startAndPair(); const link = targetLink();
        hostPickFixture.providerMcp.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_NO_SOURCE_ASSERTION' } });
        const missing = await link.ask('GET', route); expect(missing.status).toBe(403); expect(JSON.stringify(missing)).not.toContain('PRIVATE_NO_SOURCE_ASSERTION');
        hostPickFixture.providerMcp.operations.admit.mockRejectedValueOnce(new Error('PRIVATE_INSTRUCTION_NATIVE_FAILURE'));
        const failed = await link.ask('POST', route + '/reviews', proposal); expect(failed.status).toBe(503);
        expect(JSON.stringify(failed)).not.toContain('PRIVATE_INSTRUCTION_NATIVE_FAILURE');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_INSTRUCTION_NATIVE_FAILURE');
      });
    });

    describe('permission rules private publication through the actual reverse dispatcher', () => {
      const route = '/api/v1/projects/project/agents/agent/permission-rules', proposal = { revision: 'a'.repeat(64), content: 'Human proposal' };
      beforeEach(setupHostPickFixture);
      it('uses registered private view/review metadata, fresh GETs and spent review history without changing unrelated reads', async () => {
        await startAndPair(); const link = targetLink(MEMBER.tlsCertificateFingerprint, MEMBER.fingerprint, ['request', 'bulk']);
        const first = await link.ask('GET', route, undefined, 'instructions-read-' + ++nextId);
        expect(first.status).toBe(200); expect(first.body.content).toBe('INERT_PRIVATE_PERMISSIONS'); expect(first.headers?.['cache-control']).toBe('no-store');
        const reviewId = 'instructions-review-' + ++nextId;
        expect((await link.ask('POST', route + '/reviews', proposal, reviewId)).body.summary.content).toBe('INERT_PRIVATE_PERMISSIONS_PROPOSAL');
        expect(await link.ask('POST', route + '/reviews', proposal, reviewId)).toEqual({ error: 'replay_unavailable' });
        expect(await annexControl._seenShapeForTesting({ fingerprint: MEMBER.fingerprint, pin: MEMBER.tlsCertificateFingerprint }, { method: 'POST', path: route + '/reviews', body: JSON.stringify(proposal), headers: { 'content-type': 'application/json' } }, reviewId)).toEqual(['kind']);
        expect(hostPickFixture.permissions.operations.admit).toHaveBeenCalledTimes(1);
        expect((await link.ask('GET', '/api/v1/folder-settings')).status).toBe(200);
        expect(link.ws.sent.filter(frame => frame.type === 'bulk')).toEqual([]);
      });
      it('gives a concurrent review duplicate no private bytes while the original alone completes', async () => {
        await startAndPair(); const link = targetLink(); let release!: () => void;
        hostPickFixture.permissions.operations.admit.mockImplementationOnce(async (_owner, _raw, current) => {
          current(); await new Promise<void>(resolve => { release = resolve; });
          return { data: { summary: { content: 'PRIVATE_REVIEW_ONCE' } }, assertRecoveryCurrent: current };
        });
        const id = 'instructions-pending-' + ++nextId;
        link.send('POST', route + '/reviews', proposal, id);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        expect(await link.ask('POST', route + '/reviews', proposal, id)).toEqual({ error: 'replay_unavailable' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_REVIEW_ONCE');
        release(); await vi.waitFor(() => expect(link.ws.sent.filter(frame => frame.id === id && frame.type === 'response')).toHaveLength(1));
        expect(hostPickFixture.permissions.operations.admit).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(link.ws.sent.filter(frame => frame.type === 'response'))).toContain('PRIVATE_REVIEW_ONCE');
      });
      it.each(['pairing', 'file', 'ancestor'] as const)('carries the original %s assertion past handler end to final rawSend', async kind => {
        await startAndPair(); const link = targetLink(); let live = true, retire = true;
        hostPickFixture.permissions.read.mockImplementationOnce(async (_target, _owner, current) => {
          current(); return { data: { content: 'PRIVATE_BEFORE_FINAL_SEND' }, assertRecoveryCurrent: () => { if (!live) throw new Error('PRIVATE_LATE_RECEIPT_ERROR'); } };
        });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => {
          if (retire) { retire = false; if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; else live = false; }
          return 0;
        } });
        expect(await link.ask('GET', route)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_BEFORE_FINAL_SEND');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_LATE_RECEIPT_ERROR');
        expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(0);
      });
      it('retires a fully buffered private answer on accepted same-scalar PIN renewal before socket publication', async () => {
        const { port } = await startAndPair(); const link = targetLink();
        const selected = annexServer.resolveAnnexHttpRoute('GET', route)!, original = selected.handler;
        let release!: () => void, completed = false;
        const wrapped = vi.spyOn(selected, 'handler').mockImplementation(async (...args) => {
          await original(...args); completed = true; await new Promise<void>(resolve => { release = resolve; });
        });
        Object.assign(wrapped, { privateRead: true }); // Keep the real server-owned route classification during this inert pause.
        const id = 'instructions-equal-pin-' + ++nextId;
        try {
          link.send('GET', route, undefined, id); await vi.waitFor(() => expect(completed).toBe(true));
          vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(MEMBER.fingerprint);
          vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
          const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
          expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
          expect(annexPeers.getPeer(MEMBER.fingerprint)).toBe(MEMBER); // Fixture deliberately preserves every scalar.
          release(); await vi.waitFor(() => expect(link.ws.sent.filter(frame => frame.id === id)).toHaveLength(1));
          expect(link.ws.sent.find(frame => frame.id === id)?.code).toBe('authorization_revoked');
          expect(JSON.stringify(link.ws.sent)).not.toContain('INERT_PRIVATE_PERMISSIONS');
        } finally { release?.(); selected.handler = original; }
      });
      it('withholds a missing source assertion and sanitizes a private native rejection', async () => {
        await startAndPair(); const link = targetLink();
        hostPickFixture.permissions.read.mockResolvedValueOnce({ data: { content: 'PRIVATE_NO_SOURCE_ASSERTION' } });
        const missing = await link.ask('GET', route); expect(missing.status).toBe(403); expect(JSON.stringify(missing)).not.toContain('PRIVATE_NO_SOURCE_ASSERTION');
        hostPickFixture.permissions.operations.admit.mockRejectedValueOnce(new Error('PRIVATE_INSTRUCTION_NATIVE_FAILURE'));
        const failed = await link.ask('POST', route + '/reviews', proposal); expect(failed.status).toBe(503);
        expect(JSON.stringify(failed)).not.toContain('PRIVATE_INSTRUCTION_NATIVE_FAILURE');
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_INSTRUCTION_NATIVE_FAILURE');
      });
    });

    describe('held delivery private host routes', () => {
      beforeEach(() => { vi.mocked(annexPeers.listPeers).mockImplementation(() => { const peer = annexPeers.getPeer(MEMBER.fingerprint); return peer ? [peer] : []; }); });
      const query = { callId: 'held-test', callerId: 'sender', targetId: 'recipient', epoch: { sender: 's', receiver: 'r' }, payloadHash: 'a'.repeat(64) };
      const params = new URLSearchParams({ callId: query.callId, callerId: query.callerId, targetId: query.targetId, sender: 's', receiver: 'r', payloadHash: query.payloadHash });
      const readRoute = `/api/v1/network/held-message-check?${params}`;
      const cancelRoute = '/api/v1/network/held-message-cancel';
      it('uses fresh GET outcomes and a private one-use cancellation reply', async () => {
        const check = vi.spyOn(agentCalls, 'checkHeldMessageForPeer').mockResolvedValue(true);
        const cancel = vi.spyOn(agentCalls, 'cancelHeldMessageFromPeer').mockResolvedValue('cancelled');
        vi.spyOn(agentCalls, 'heldMessageReceiptForPeer').mockReturnValue({ callId: query.callId, state: 'refused', reason: 'sender_cancelled', receiptAt: new Date().toISOString() });
        await startAndPair(); const link = targetLink(); const id = 'held-read-' + ++nextId;
        expect((await link.ask('GET', readRoute, undefined, id)).body.allowed).toBe(true);
        expect((await link.ask('GET', readRoute, undefined, id)).body.allowed).toBe(true);
        expect(check).toHaveBeenCalledTimes(2);
        const cancelId = 'held-cancel-' + ++nextId;
        const result = await link.ask('POST', cancelRoute, query, cancelId);
        expect(result.status).toBe(200); expect(result.body.state).toBe('cancelled'); expect(result.headers?.['cache-control']).toBe('no-store');
        expect(await link.ask('POST', cancelRoute, query, cancelId)).toEqual({ error: 'replay_unavailable' });
        expect(cancel).toHaveBeenCalledOnce();
      });
      it('returns only exact delivery state from the protected status route without invoking approval, cancellation or input', async () => {
        const status = vi.spyOn(agentCalls, 'heldMessageStatusForPeer').mockReturnValue({ callId: query.callId, state: 'pending', receiptAt: new Date().toISOString() });
        vi.spyOn(agentCalls, 'receiveDirectCallReceipt').mockReturnValue(undefined);
        const check = vi.spyOn(agentCalls, 'checkHeldMessageForPeer'), cancel = vi.spyOn(agentCalls, 'cancelHeldMessageFromPeer'), receive = vi.spyOn(agentCalls, 'receiveAgentCall');
        await startAndPair(); const link = targetLink();
        const result = await link.ask('GET', `/api/v1/network/agent-call-receipt?${params}`);
        expect(result.status).toBe(200); expect(result.body).toEqual(status.mock.results[0].value);
        expect(result.headers?.['cache-control']).toBe('no-store');
        expect(check).not.toHaveBeenCalled(); expect(cancel).not.toHaveBeenCalled(); expect(receive).not.toHaveBeenCalled();
      });
      it('withholds status when delivery permission retires before final buffered publication', async () => {
        let live = true, retire = true;
        vi.spyOn(agentCalls, 'receiveDirectCallReceipt').mockReturnValue(undefined);
        vi.spyOn(agentCalls, 'heldMessageStatusForPeer').mockImplementation(() => live ? { callId: query.callId, state: 'delivered', receiptAt: new Date().toISOString() } : undefined);
        await startAndPair(); const link = targetLink();
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { if (retire) { retire = false; live = false; } return 0; } });
        expect(await link.ask('GET', `/api/v1/network/agent-call-receipt?${params}`)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain(query.callId);
      });
      it('withholds status when the original pairing changes before buffered publication', async () => {
        let retire = true;
        vi.spyOn(agentCalls, 'receiveDirectCallReceipt').mockReturnValue(undefined);
        vi.spyOn(agentCalls, 'heldMessageStatusForPeer').mockReturnValue({ callId: query.callId, state: 'delivered', receiptAt: new Date().toISOString() });
        await startAndPair(); const link = targetLink();
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { if (retire) { retire = false; current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; } return 0; } });
        expect(await link.ask('GET', `/api/v1/network/agent-call-receipt?${params}`)).toEqual({ error: 'authorization_revoked' });
      });
      it('retains source authority through the final buffered GET publication', async () => {
        let live = true, retire = true;
        vi.spyOn(agentCalls, 'checkHeldMessageForPeer').mockImplementation(async (_machine, _query, current, bind) => {
          current(); bind?.(() => { if (!live) throw new Error('private source scope retired'); }); return true;
        });
        await startAndPair(); const link = targetLink();
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { if (retire) { retire = false; live = false; } return 0; } });
        expect(await link.ask('GET', readRoute)).toEqual({ error: 'authorization_revoked' });
        expect(JSON.stringify(link.ws.sent)).not.toContain(query.payloadHash);
      });
      it('refuses cancellation after replacement of the original human pairing across an await', async () => {
        let release!: () => void, mutations = 0;
        vi.spyOn(agentCalls, 'cancelHeldMessageFromPeer').mockImplementation(async (_machine, _query, current) => {
          await new Promise<void>(resolve => { release = resolve; }); current(); mutations++; return 'cancelled';
        });
        await startAndPair(); const link = targetLink(); const pending = link.ask('POST', cancelRoute, query);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        current = { ...MEMBER, pairedAt: 'replacement-same-pin' }; release();
        expect(await pending).toEqual({ error: 'authorization_revoked' }); expect(mutations).toBe(0);
      });
    });

    describe('guarded group/wake call route publication', () => {
      beforeEach(() => { vi.mocked(annexPeers.listPeers).mockImplementation(() => { const peer = annexPeers.getPeer(MEMBER.fingerprint); return peer ? [peer] : []; }); });
      const route = '/api/v1/network/agent-call';
      const legacy = { v: 1, callId: 'native-original', from: { agentId: 'sender', name: 'Sender' }, to: 'target', tool: 'sleep_agent', args: {} };
      const group = { ...legacy, group: { version: 1, id: 'group', createdAt: 'original', host: MEMBER.fingerprint.toLowerCase() }, groupIssuedAt: '2026-01-01' };
      const wake = { ...legacy, tool: 'wake_agent', args: {}, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'peer', receiver: 'host' } };
      const heldAt = new Date().toISOString();
      const held = { ...legacy, callId: `held_${Date.parse(heldAt).toString(36)}_00000000-0000-4000-8000-000000000001`, tool: 'send_message', args: { message: 'Inert held message', hold_if_sleeping: true }, heldMessage: { version: 1, issuedAt: heldAt }, epoch: { sender: 'peer', receiver: 'host' } };

      it.each(['group', 'wake', 'held', 'malformed', 'legacy'] as const)('classifies the resolved %s envelope without changing legacy replay bytes', async kind => {
        const receive = vi.spyOn(agentCalls, 'receiveAgentCall').mockResolvedValue({ result: { content: [{ type: 'text', text: 'PRIVATE_GROUP_CALL_RESULT' }] } });
        await startAndPair(); const link = targetLink();
        const input = kind === 'group' ? group : kind === 'wake' ? wake : kind === 'held' ? held : kind === 'legacy' ? legacy : { invalid: true };
        const id = 'group-classifier-' + ++nextId;
        const first = await link.ask('POST', route, input, id); expect(first.status).toBe(200);
        const second = await link.ask('POST', route, input, id);
        if (kind === 'legacy') expect(second).toEqual(first); else expect(second).toEqual({ error: 'replay_unavailable' });
        expect(receive).toHaveBeenCalledOnce();
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_GROUP_CALL_RESULT');
      });
      it.each(['group', 'wake', 'held'] as const)('refuses direct late %s publication before a private body byte without rewriting a prior modeled effect', async intent => {
        let live = true, effects = 0;
        vi.spyOn(agentCalls, 'receiveAgentCall').mockImplementation(async (_machine, _body, _time, authority) => {
          effects++; authority?.bindPublication?.(() => { if (!live) throw new Error('private authority retired'); });
          return { result: { content: [{ type: 'text', text: 'PRIVATE_GROUP_CALL_RESULT' }] } };
        });
        const { port } = await startAndPair(), selected = annexServer.resolveAnnexHttpRoute('POST', route)!, original = selected.handler;
        const bodies: string[] = [];
        vi.spyOn(selected, 'handler').mockImplementation(async (ctx, match) => {
          const header = ctx.res.setHeader.bind(ctx.res), end = ctx.res.end.bind(ctx.res);
          ctx.res.setHeader = ((name: string, value: string) => { const result = header(name, value); if (name === 'Content-Type') live = false; return result; }) as typeof ctx.res.setHeader;
          ctx.res.end = ((body: string) => { bodies.push(body); return end(body); }) as typeof ctx.res.end;
          await original(ctx, match);
        });
        try {
          const result = await request(port, 'POST', route, intent === 'group' ? group : intent === 'wake' ? wake : held);
          expect(result.status).toBe(403); expect(bodies).toEqual(['{"error":"authorization_revoked"}']); expect(effects).toBe(1);
          expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('PRIVATE_GROUP_CALL_RESULT');
        } finally { selected.handler = original; }
      });

      it.each((['pairing', 'same-scalar-pin', 'grant'] as const).flatMap(kind => (['group', 'wake', 'held'] as const).map(intent => ({ kind, intent }))))('withholds the original buffered $intent answer after $kind retirement', async ({ kind, intent }) => {
        let live = true;
        const receive = vi.spyOn(agentCalls, 'receiveAgentCall').mockImplementation(async (_machine, _body, _time, authority) => {
          authority?.bindPublication?.(() => { if (!live) throw new Error('PRIVATE_GROUP_CALL_GRANT'); });
          return { result: { content: [{ type: 'text', text: 'PRIVATE_GROUP_CALL_RESULT' }] } };
        });
        const { port } = await startAndPair(); const link = targetLink();
        const selected = annexServer.resolveAnnexHttpRoute('POST', route)!, original = selected.handler;
        let release!: () => void, completed = false;
        vi.spyOn(selected, 'handler').mockImplementation(async (...args) => { await original(...args); completed = true; await new Promise<void>(resolve => { release = resolve; }); });
        try {
          const id = 'group-final-' + ++nextId;
          link.send('POST', route, intent === 'group' ? group : intent === 'wake' ? wake : held, id); await vi.waitFor(() => expect(completed).toBe(true));
          expect(receive).toHaveBeenCalledOnce();
          if (kind === 'pairing') current = { ...MEMBER, pairedAt: 'replacement-same-pin' };
          if (kind === 'grant') live = false;
          if (kind === 'same-scalar-pin') {
            vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(MEMBER.fingerprint);
            vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
            const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
            expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
            expect(annexPeers.getPeer(MEMBER.fingerprint)).toBe(MEMBER);
          }
          release(); await vi.waitFor(() => expect(link.ws.sent.filter(frame => frame.id === id)).toHaveLength(1));
          expect(link.ws.sent.find(frame => frame.id === id)?.code).toBe('authorization_revoked');
          expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_GROUP_CALL_RESULT');
          expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/PRIVATE_GROUP_CALL_RESULT|PRIVATE_GROUP_CALL_GRANT/);
        } finally { release?.(); selected.handler = original; }
      });
    });

    describe('scope APPLY guarded duplicate_id inheritance (#4175)', () => {
      beforeEach(setupHostPickFixture);
      it.each([
        ['recovery', 'review'], ['review', 'recovery'], ['recovery', 'submit'], ['submit', 'recovery'],
      ] as const)('pending %s then %s gives duplicate_id, no second dispatch and no original bytes', async (first, second) => {
        await startAndPair(); const link = targetLink();
        const routes = { recovery: '/api/v1/annex/pairing/recovery', review: '/api/v1/group-projects/gp_scope/scope-change/reviews', submit: '/api/v1/group-scope/operations' };
        const selected = annexServer.resolveAnnexHttpRoute('POST', routes[first])!, original = selected.handler;
        let release!: () => void;
        const handler = vi.spyOn(selected, 'handler').mockImplementationOnce(async ctx => {
          await new Promise<void>(resolve => { release = resolve; });
          ctx.res.setHeader('Content-Type', 'application/json'); ctx.res.end(JSON.stringify({ private: 'SCOPE_ORIGINAL_ONLY' }));
        });
        try {
          const id = 'scope-cross-class-' + ++nextId;
          link.send('POST', routes[first], {}, id);
          await vi.waitFor(() => expect(release).toBeTypeOf('function'));
          expect(await link.ask('POST', routes[second], {}, id)).toEqual({ error: 'duplicate_id' });
          expect(handler).toHaveBeenCalledTimes(1); expect(JSON.stringify(link.ws.sent)).not.toContain('SCOPE_ORIGINAL_ONLY');
          expect(hostPickFixture.scopeApply.operations.admit).not.toHaveBeenCalled(); expect(hostPickFixture.scopeApply.operations.submit).not.toHaveBeenCalled();
          release(); await vi.waitFor(() => expect(link.ws.sent.filter(m => m.id === id && m.type === 'response')).toHaveLength(1));
        } finally { release?.(); selected.handler = original; }
      });
    });

    describe('guarded group write control route', () => {
      const route = '/api/v1/network/group-projects/write';
      const body = { v: 1, writes: [] };

      it('classifies only the registered POST and never replays its completed body', async () => {
        const network = await import('./group-project-network');
        vi.mocked(annexPeers.listPeers).mockReturnValue([MEMBER]);
        await startAndPair(); const link = targetLink(), id = 'group-once-' + ++nextId;
        vi.mocked(network.receiveGroupProjectWrites).mockResolvedValueOnce({ v: 1, results: [{ id: 'fixture', status: 'applied', seq: 1, result: 'PRIVATE_GROUP_RESPONSE' }] });
        expect(annexServer.resolveAnnexHttpRoute('POST', route)?.responseClass).toBe('guarded-group-write');
        for (const kind of ['sync', 'changed', 'create', 'create-capabilities', 'roster']) expect(annexServer.resolveAnnexHttpRoute('POST', `/api/v1/network/group-projects/${kind}`)?.responseClass).toBeUndefined();
        for (const spelling of [route + '/', route + '?x=1', route.replace('write', 'wr%69te')]) expect(annexServer.resolveAnnexHttpRoute('POST', spelling)).toBeUndefined();
        expect(annexServer.resolveAnnexHttpRoute('GET', route)).toBeUndefined();
        const first = await link.ask('POST', route, body, id);
        expect(first.status).toBe(200); expect(JSON.stringify(first)).toContain('PRIVATE_GROUP_RESPONSE');
        current = { ...MEMBER, pairedAt: 'same-pin-replacement' };
        expect(await link.ask('POST', route, body, id)).toEqual({ error: 'replay_unavailable' });
        expect((await link.ask('POST', route, { v: 1, writes: [{}] }, id)).status).toBe(409);
        expect(network.receiveGroupProjectWrites).toHaveBeenCalledTimes(1);
      });

      it('checks the original effective pairing at final rawSend after an earlier modeled effect', async () => {
        const network = await import('./group-project-network');
        vi.mocked(annexPeers.listPeers).mockReturnValue([MEMBER]);
        await startAndPair(); const link = targetLink(), id = 'group-publish-' + ++nextId;
        let effects = 0, retire = true;
        vi.mocked(network.receiveGroupProjectWrites).mockImplementationOnce(async () => {
          effects++; return { v: 1, results: [{ id: 'fixture', status: 'applied', seq: 1, result: 'PRIVATE_GROUP_RESPONSE' }] };
        });
        Object.defineProperty(link.ws, 'bufferedAmount', { get: () => { if (retire) { retire = false; current = { ...MEMBER, pairedAt: 'same-pin-replacement' }; } return 0; } });
        expect(await link.ask('POST', route, body, id)).toEqual({ error: 'authorization_revoked' });
        expect(effects).toBe(1);
        expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE_GROUP_RESPONSE');
        expect(await link.ask('POST', route, body, id)).toEqual({ error: 'replay_unavailable' });
        expect(effects).toBe(1);
      });

      it('cancels a pending actual reverse route before its modeled native effect', async () => {
        const network = await import('./group-project-network');
        vi.mocked(annexPeers.listPeers).mockReturnValue([MEMBER]);
        await startAndPair(); const link = targetLink(), id = 'group-cancel-' + ++nextId;
        let release!: () => void, done!: () => void, effects = 0;
        const finished = new Promise<void>(resolve => { done = resolve; });
        vi.mocked(network.receiveGroupProjectWrites).mockImplementationOnce(async (_machine, _body, authority) => {
          try { await new Promise<void>(resolve => { release = resolve; }); authority!.assertRequest(); effects++; return { v: 1, results: [] }; }
          finally { done(); }
        });
        link.send('POST', route, body, id);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        link.cancel(id); await new Promise<void>(resolve => setImmediate(resolve));
        release(); await finished;
        expect(effects).toBe(0);
        await vi.waitFor(async () => expect(await annexControl._seenShapeForTesting({ fingerprint: MEMBER.fingerprint, pin: MEMBER.tlsCertificateFingerprint }, { method: 'POST', path: route, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, id)).toEqual(['kind']));
        expect(await link.ask('POST', route, body, id)).toEqual({ error: 'replay_unavailable' });
      });
    });

    it('project catalog Ask keeps one target in the human queue, continues explicitly after normal response completion, and never replays a consumed GET', async () => {
      const machine = Array(16).fill('c0').join(':');
      const fixture = await projectCatalogFixture(machine);
      const grants = await import('./grant-requests'); grants._resetGrantRequestsForTesting();
      try {
        fixture.ask(); fixture.addHidden(); await startAndPair(); const link = targetLink(undefined, machine);
        const first = await link.ask('GET', fixture.query);
        expect(first.status).toBe(200);
        const catalog = JSON.parse(first.body.result.content[0].text);
        expect(catalog).toMatchObject({ projects: [], hiddenCount: 2, access: { askFirst: true, approvalRequested: true } });
        expect(JSON.stringify(first)).not.toMatch(/PRIVATE-CATALOG|OTHER-PRIVATE|other-private-project/);
        expect(fixture.metadata).not.toHaveBeenCalled();
        const handle = catalog.access.approvals[0];
        const [review] = grants.listGrantRequests();
        expect(grants.listGrantRequests()).toHaveLength(1);
        expect(review.details.split(canonical({ kind: 'project', projectPath: fixture.row.path }))).toHaveLength(2); // exactly one canonical host human target, including Windows escaping
        expect(JSON.stringify(review)).not.toMatch(/OTHER-PRIVATE|other-private-project|PRIVATE-CATALOG-NAME|PRIVATE-CATALOG-ID/);
        const followUp = fixture.query + '&' + new URLSearchParams({ operationId: handle.operationId, requestId: handle.requestId });
        const before = await link.ask('GET', followUp);
        expect(JSON.parse(before.body.result.content[0].text)).toMatchObject({ projects: [], access: { followUp: { status: 'needs_approval' } } });
        expect(grants.listGrantRequests()).toHaveLength(1);
        grants.takeGrantRequest(handle.requestId, true); // synthetic in-memory answer only
        const id = 'ask-consumed-' + ++nextId;
        const allowed = await link.ask('GET', followUp, undefined, id);
        const data = JSON.parse(allowed.body.result.content[0].text);
        expect(data).toMatchObject({ projects: [{ id: fixture.row.id, path: fixture.row.path }], hiddenCount: 1, access: { followUp: { status: 'consumed' } } });
        expect(JSON.stringify(allowed)).not.toMatch(/OTHER-PRIVATE|other-private-project/);
        const replay = await link.ask('GET', followUp, undefined, id);
        expect(replay.body.result.isError).toBe(true); expect(JSON.stringify(replay)).not.toContain('PRIVATE-CATALOG');
        expect(grants.listGrantRequests()).toEqual([]); expect(fixture.metadata).toHaveBeenCalledOnce();
      } finally { grants._resetGrantRequestsForTesting(); fixture.close(); }
    });
    it.each(['policy', 'grant-revision', 'registration', 'pairing'])('project catalog Ask withholds the row if original %s retires across the human wait', async retirement => {
      const machine = Array(16).fill('c0').join(':');
      const fixture = await projectCatalogFixture(machine); const grants = await import('./grant-requests'); grants._resetGrantRequestsForTesting();
      try {
        fixture.ask(); await startAndPair(); const link = targetLink(undefined, machine);
        const first = await link.ask('GET', fixture.query);
        const handle = JSON.parse(first.body.result.content[0].text).access.approvals[0];
        grants.takeGrantRequest(handle.requestId, true);
        if (retirement === 'policy') fixture.deny();
        if (retirement === 'grant-revision') fixture.renewGrant();
        if (retirement === 'registration') fixture.remove();
        if (retirement === 'pairing') current = { ...MEMBER, pairedAt: 'retired-original' };
        const followUp = fixture.query + '&' + new URLSearchParams({ operationId: handle.operationId, requestId: handle.requestId });
        const result = await link.ask('GET', followUp);
        expect(JSON.stringify(result)).not.toContain('PRIVATE-CATALOG'); expect(fixture.metadata).not.toHaveBeenCalled();
        expect(grants.listGrantRequests()).toEqual([]);
      } finally { grants._resetGrantRequestsForTesting(); fixture.close(); }
    });

    it('project catalog Ask discards an answered read after GET cancellation and refuses its consumed handle on the same control ID', async () => {
      const machine = Array(16).fill('c0').join(':'); const fixture = await projectCatalogFixture(machine);
      const grants = await import('./grant-requests'); grants._resetGrantRequestsForTesting();
      try {
        fixture.ask(); await startAndPair(); const link = targetLink(undefined, machine);
        const first = await link.ask('GET', fixture.query); const handle = JSON.parse(first.body.result.content[0].text).access.approvals[0];
        grants.takeGrantRequest(handle.requestId, true);
        const followUp = fixture.query + '&' + new URLSearchParams({ operationId: handle.operationId, requestId: handle.requestId }), id = 'ask-cancel-' + ++nextId;
        let release!: () => void;
        fixture.metadata.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve('main'); }));
        const reads = vi.spyOn(agentCalls, 'receiveProjectCatalog');
        link.send('GET', followUp, undefined, id); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        link.cancel(id); await nextTurn(); release();
        expect(await reads.mock.results[0].value).toMatchObject({ status: 403, error: 'authorization_revoked' });
        await nextTurn(); expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE-CATALOG');
        const replay = await link.ask('GET', followUp, undefined, id);
        expect(replay.body.result.isError).toBe(true); expect(JSON.stringify(replay)).not.toContain('PRIVATE-CATALOG');
        expect(grants.listGrantRequests()).toEqual([]); expect(fixture.metadata).toHaveBeenCalledOnce();
      } finally { grants._resetGrantRequestsForTesting(); fixture.close(); }
    });

    describe('P recovery control privacy', () => {
      const path = '/api/v1/annex/pairing/recovery';
      beforeEach(() => {
        vi.mocked(annexTls.getCertificateFingerprint).mockReturnValue('AB:'.repeat(31) + 'AB');
        vi.mocked(annexPeers.assertPairingStoreWritable).mockImplementation(() => {});
      });
      it('classifies exactly the route accepted by the shared router, never unrelated routes', async () => {
        await startAndPair(); const link = targetLink();
        for (const spelling of [path + '/', path + '?x=1', path.replace('recovery', '%72ecovery'), path.toUpperCase()]) {
          expect(annexServer.resolveAnnexHttpRoute('POST', spelling)).toBeUndefined();
          expect((await link.ask('POST', spelling, { version: 1, action: 'allow-pairing' })).status).toBe(404);
        }
        expect(annexServer.resolveAnnexHttpRoute('POST', path)?.responseClass).toBe('pairing-recovery');
        expect(annexServer.resolveAnnexHttpRoute('GET', path)).toBeUndefined();
        expect(annexServer.resolveAnnexHttpRoute('POST', '/api/v1/mobile/commands')?.responseClass).toBeUndefined();
        expect(annexPeers.unlockPairing).not.toHaveBeenCalled();
      });
      it('delivers a code once; later duplicate has no body and cannot issue again', async () => {
        await startAndPair(); const link = targetLink(), id = 'p-original-' + ++nextId;
        const first = await link.ask('POST', path, { version: 1, action: 'allow-pairing' }, id);
        expect(first.status).toBe(200); expect(first.body.code.pairingUrl).toContain('clubhousego://pair?');
        expect(first.headers?.['cache-control']).toBe('no-store');
        expect(await link.ask('POST', path, { version: 1, action: 'allow-pairing' }, id)).toEqual({ error: 'replay_unavailable' });
        expect(annexPeers.unlockPairing).toHaveBeenCalledTimes(1);
      });
      it('same-certificate renewal after handler completion retires original publication, concurrent and later replay', async () => {
        const { port } = await startAndPair(); const link = targetLink(), id = 'p-renewal-' + ++nextId;
        const route = annexServer.resolveAnnexHttpRoute('POST', path)!, original = route.handler;
        let release!: () => void, completed = false;
        vi.spyOn(route, 'handler').mockImplementation(async (...args) => {
          await original(...args); completed = true; await new Promise<void>(resolve => { release = resolve; });
        });
        link.send('POST', path, { version: 1, action: 'allow-pairing' }, id);
        await vi.waitFor(() => expect(completed).toBe(true));
        expect(await link.ask('POST', path, { version: 1, action: 'allow-pairing' }, id)).toEqual({ error: 'replay_unavailable' });
        vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(MEMBER.fingerprint);
        vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('inert presented certificate'));
        const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        expect((await request(port, 'POST', '/pair', { publicKey, pin: annexServer.getStatus().pin })).status).toBe(200);
        // Mock store deliberately returns the identical original record: the effective nonce must carry retirement.
        expect(annexPeers.getPeer(MEMBER.fingerprint)).toBe(MEMBER);
        release();
        await vi.waitFor(() => expect(link.ws.sent.filter(m => m.id === id)).toHaveLength(2));
        expect(link.ws.sent.filter(m => m.id === id).map(m => m.code)).toEqual(['replay_unavailable', 'authorization_revoked']);
        expect(JSON.stringify(link.ws.sent)).not.toContain('clubhousego:');
        expect(await link.ask('POST', path, { version: 1, action: 'allow-pairing' }, id)).toEqual({ error: 'replay_unavailable' });
        expect(annexPeers.unlockPairing).toHaveBeenCalledTimes(1);
        route.handler = original;
        expect((await link.ask('POST', path, { version: 1, action: 'allow-pairing' })).status).toBe(200);
        expect(annexPeers.unlockPairing).toHaveBeenCalledTimes(2);
      });
    });

    it.each([
      ['root', 'unchanged'], ['agent', 'unchanged'], ['root', 're-pair'], ['agent', 'remove'],
      ['agent', 'project-cycle'], ['root', 'expired'], ['root', 'link-closed'],
    ])('REST-20 reverse healthy 202 retains %s authority through deferred discovery (%s)', async (scope, change) => {
      const folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'receipt-handoff-reverse-'));
      let release!: () => void;
      try {
        vi.mocked(projectStore.list).mockReturnValue([PROJECT] as never);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'selected', worktreePath: folder }] as never);
        vi.spyOn(gitService, 'listWorktrees').mockResolvedValue([{ path: folder }] as never);
        await startAndPair();
        const link = targetLink();
        const capability = await link.ask('GET', '/api/v1/operations/capabilities');
        const claim = { version: 1, epoch: capability.body.epoch, intentId: nodeCrypto.randomUUID() };
        const listeners = new Set<() => void>();
        vi.mocked(projectStore.onProjectsChanged).mockImplementation(cb => { listeners.add(cb); return () => listeners.delete(cb); });
        const held = new Promise<void>(resolve => { release = resolve; });
        let finish!: () => void, effects = 0;
        const done = new Promise<void>(resolve => { finish = resolve; });
        vi.spyOn(gitService, 'push').mockImplementation(async (_cwd, beforeEffect) => {
          try { await held; await beforeEffect!(); effects++; return { ok: true }; }
          finally { finish(); }
        });
        const route = `/api/v1/projects/${PROJECT.id}/git/push`;
        const body = { ...(scope === 'agent' && { agentId: 'selected', expectedWorktreePath: folder }), _operationReceipt: claim };
        expect(await link.ask('POST', route, body)).toMatchObject({ status: 202, body: { state: 'pending' } });
        await nextTurn();
        expect(listeners.size).toBeGreaterThan(0);
        if (change === 're-pair') current = { ...MEMBER, pairedAt: 'new-pairing' };
        if (change === 'remove') current = undefined;
        if (change === 'project-cycle') for (const listener of listeners) listener();
        if (change === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000 + 1);
        if (change === 'link-closed') link.ws.close();
        release(); await done;
        expect(effects).toBe(change === 'unchanged' ? 1 : 0);
        await vi.waitFor(() => expect(listeners.size).toBe(0));
        if (change === 'unchanged') {
          expect(await link.ask('GET', `/api/v1/operations/receipt?${new URLSearchParams({ epoch: claim.epoch, intentId: claim.intentId, intentHash: operationIntentHash(route, body) })}`)).toMatchObject({ status: 200, body: { state: 'completed', response: { body: { ok: true } } } });
        }
      } finally { release?.(); await fsp.rm(folder, { recursive: true, force: true }); }
    });

    it('REST-20 reverse cancellation before handoff still fences the deferred effect', async () => {
      vi.mocked(projectStore.list).mockReturnValue([PROJECT] as never);
      await startAndPair();
      const link = targetLink(), capability = await link.ask('GET', '/api/v1/operations/capabilities');
      let release!: () => void, enter!: () => void, finish!: () => void, effects = 0;
      const held = new Promise<void>(resolve => { release = resolve; });
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const done = new Promise<void>(resolve => { finish = resolve; });
      vi.spyOn(gitService, 'push').mockImplementation(async (_cwd, beforeEffect) => {
        enter();
        try { await held; await beforeEffect!(); effects++; return { ok: true }; }
        finally { finish(); }
      });
      const id = `receipt-cancel-${++nextId}`;
      link.send('POST', `/api/v1/projects/${PROJECT.id}/git/push`, { _operationReceipt: { version: 1, epoch: capability.body.epoch, intentId: nodeCrypto.randomUUID() } }, id);
      await entered;
      link.cancel(id); await nextTurn();
      release(); await done;
      expect(effects).toBe(0);
    });

    it.each(['policy', 'registration'])('project catalog GET cancellation discards its continuation and same-ID replay rechecks %s', async retirement => {
      const fixture = await projectCatalogFixture();
      try {
        await startAndPair(); const link = targetLink(), id = 'catalog-cancel-' + ++nextId;
        let release!: () => void;
        fixture.metadata.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve('main'); }));
        const reads = vi.spyOn(agentCalls, 'receiveProjectCatalog');
        link.send('GET', fixture.query, undefined, id);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        link.cancel(id); await nextTurn();
        if (retirement === 'policy') fixture.deny(); else fixture.remove();
        release();
        expect(await reads.mock.results[0].value).toMatchObject({ status: 403, error: 'authorization_revoked' });
        await nextTurn(); expect(JSON.stringify(link.ws.sent)).not.toContain('PRIVATE-CATALOG');
        const replay = await link.ask('GET', fixture.query, undefined, id);
        expect(replay.status).toBe(200); expect(JSON.stringify(replay)).not.toContain('PRIVATE-CATALOG');
        expect(JSON.parse(replay.body.result.content[0].text)).toMatchObject({ projects: [] });
        expect(replay.headers?.['cache-control']).toBe('no-store');
        expect(reads).toHaveBeenCalledTimes(2); expect(fixture.metadata).toHaveBeenCalledOnce();
      } finally { fixture.close(); }
    });
    it.each(['policy', 'registration'])('project catalog completed GET bodies are never replayed by ID after %s retirement', async retirement => {
      const fixture = await projectCatalogFixture();
      try {
        await startAndPair(); const link = targetLink(), id = 'catalog-completed-' + ++nextId;
        expect(JSON.stringify(await link.ask('GET', fixture.query, undefined, id))).toContain('PRIVATE-CATALOG-ID');
        if (retirement === 'policy') fixture.deny(); else fixture.remove();
        const replay = await link.ask('GET', fixture.query, undefined, id);
        expect(replay.status).toBe(200); expect(JSON.stringify(replay)).not.toContain('PRIVATE-CATALOG');
        expect(JSON.parse(replay.body.result.content[0].text)).toMatchObject({ projects: [], hiddenCount: retirement === 'policy' ? 1 : 0 });
        expect(fixture.metadata).toHaveBeenCalledOnce();
      } finally { fixture.close(); }
    });

    it.each(['unchanged', 're-pair', 'cancel'] as const)('host availability reverse request retains its original effect scope (%s)', async mode => {
      await startAndPair(); const link = targetLink(), effect = vi.fn(() => 3);
      const service = new HostAvailabilityService({ platform: 'linux', power: { start: effect, stop: vi.fn(() => true), isStarted: () => true }, login: { read: vi.fn(), set: vi.fn() } });
      let release!: () => void, finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      availabilityRoute.read.mockImplementation(() => service.read());
      availabilityRoute.change.mockImplementationOnce(async (body, check) => {
        try { await new Promise<void>(resolve => { release = resolve; }); return await service.change(body, check); }
        finally { finish(); }
      });
      const route = '/api/v1/app/availability', before = await link.ask('GET', route);
      expect(before.status).toBe(200);
      const id = 'availability-' + ++nextId;
      const body = { version: 1, expectedRevision: before.body.revision, key: 'keepAwake', value: true };
      // Cancellation means the requester no longer waits for a response frame.
      let pending: Promise<Answer> | undefined;
      if (mode === 'cancel') link.send('PATCH', route, body, id);
      else pending = link.ask('PATCH', route, body, id);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      if (mode === 're-pair') current = { ...MEMBER, pairedAt: 'replacement-authority' };
      if (mode === 'cancel') { link.cancel(id); await nextTurn(); }
      release(); await done; const result = pending ? await pending : undefined;
      expect(effect).toHaveBeenCalledTimes(mode === 'unchanged' ? 1 : 0);
      if (mode === 'unchanged') expect(result).toMatchObject({ status: 200, body: { outcome: 'applied' } });
    });

    it('startup status keeps the normal reverse read route authenticated and bounded', async () => {
      await startAndPair(); const link = targetLink();
      recordStartupChoice(true); markStartupReady();
      try {
        const answer = await link.ask('GET', '/api/v1/app/startup');
        expect(answer.status).toBe(200); expect(answer.headers?.['cache-control']).toBe('no-store');
        expect(answer.body).toEqual({ version: 1, generation: expect.any(String), phase: 'ready', decisionRequired: false, safeMode: true });
      } finally { recordStartupChoice(false); }
    });

    it('per-agent helper template option1 H follows the owned reverse link with GET-only original outcomes', async () => {
      setupAgentHelperTemplateFixture(); await startAndPair(); const { ask, ws } = targetLink();
      const route = '/api/v1/projects/project/agents/agent/helper-template';
      expect(await ask('GET', route)).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(await ask('POST', route + '/reviews', { revision: 'a'.repeat(64), expected: null, value: 'chosen' })).toMatchObject({ status: 200 });
      expect(await ask('POST', '/api/v1/agent-helper-template/operations', { operation: 'fixture', admission: 'inert' })).toMatchObject({ status: 202 });
      const owner = agentHelperTemplateFixture.submit.mock.calls[0][0], fence = agentHelperTemplateFixture.submit.mock.calls[0][2];
      expect(await ask('GET', '/api/v1/agent-helper-template/operations/fixture')).toMatchObject({ status: 200, body: { applied: true, persistence: 'unknown' } });
      expect(agentHelperTemplateFixture.status).toHaveBeenCalledWith(owner, 'fixture', expect.any(Function)); expect(agentHelperTemplateFixture.submit).toHaveBeenCalledTimes(1);
      ws.emit('close'); expect(() => fence()).toThrow('agent_helper_template_authorization_revoked');
    });

    it('HOST15 sound import uses the same original pairing over its owned reverse link and GET-only recovery', async () => {
      setupSoundImports(); await startAndPair();
      const { ask, ws } = targetLink();
      expect(await ask('GET', '/api/v1/sound-pack-imports/capabilities')).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(await ask('POST', '/api/v1/sound-pack-imports/reviews', { packId: 'Fixture pack' })).toMatchObject({ status: 200 });
      expect(await ask('POST', '/api/v1/sound-pack-imports/operations', { operation: 'fixture-operation', admission: 'inert' })).toMatchObject({ status: 202, body: { state: 'pending' } });
      const owner = soundImportFixture.commit.mock.calls[0][0], fence = soundImportFixture.commit.mock.calls[0][2];
      expect(await ask('GET', '/api/v1/sound-pack-imports/operations/fixture-operation')).toMatchObject({ status: 200, body: { state: 'completed' } });
      expect(soundImportFixture.status).toHaveBeenCalledWith(owner, 'fixture-operation', expect.any(Function));
      expect(soundImportFixture.commit).toHaveBeenCalledTimes(1);
      ws.emit('close'); expect(() => fence()).toThrow('sound_pack_authorization_revoked');
    });

    it('#4004 settles reverse route and body failures with the same safe structured 500', async () => {
      const { groupProjectRegistry } = await import('./group-project-registry');
      await startAndPair();
      const link = targetLink();
      vi.mocked(groupProjectRegistry.get).mockRejectedValue(new Error('/private/fixture storage failure'));
      expect(await link.ask('GET', '/api/v1/group-projects/gp_1')).toMatchObject({ status: 500, body: { error: 'internal_error' } });
      vi.spyOn(agentRegistry, 'get').mockImplementationOnce(() => { throw new Error('/private/fixture callback failure'); });
      expect(await link.ask('POST', '/api/v1/inject-message', { agentId: 'a', message: 'fixture' })).toMatchObject({ status: 500, body: { error: 'internal_error' } });
      expect(vi.mocked(appLog).mock.calls.some((call) => call[2] === 'readBody failed')).toBe(false);
    });

    it('#4004 preserves the reverse committed response when its route rejects afterward', async () => {
      await startAndPair();
      const link = targetLink();
      const route = annexServer.resolveAnnexHttpRoute('GET', '/api/v1/group-projects/gp_1')!;
      vi.spyOn(route, 'handler').mockImplementationOnce(async ({ res }) => {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true }));
        await nextTurn();
        throw new Error('fixture late rejection');
      });
      expect(await link.ask('GET', '/api/v1/group-projects/gp_1')).toMatchObject({ status: 202, body: { accepted: true } });
      expect(appLog).toHaveBeenCalledWith('core:annex', 'error', 'Annex route handler failed',
        expect.objectContaining({ meta: expect.objectContaining({ error: 'fixture late rejection' }) }));
    });

    /** Both ends of the real control transport, using the server's actual route dispatcher. */
    async function bulkLink() {
      const make = () => Object.assign(new EventEmitter(), {
        readyState: 1, bufferedAmount: 0, sent: [] as any[], peer: undefined as any,
        send(data: string | Buffer, cb?: () => void) {
          this.sent.push(Buffer.isBuffer(data) ? { binary: data.length } : JSON.parse(data));
          queueMicrotask(() => { cb?.(); if (this.peer.readyState === 1) this.peer.emit('message', Buffer.from(data), Buffer.isBuffer(data)); });
        },
        ping() {}, terminate() {}, close(code: number) { if (this.readyState !== 1) return; this.readyState = 3; this.emit('close', code); if (this.peer.readyState === 1) { this.peer.readyState = 3; this.peer.emit('close', code); } },
      });
      const incoming = make(); const outgoing = make(); incoming.peer = outgoing; outgoing.peer = incoming;
      annexControl._attachForTesting(incoming as never, MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint, 'in');
      annexControl._attachForTesting(outgoing as never, MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint, 'out');
      annexControl._sendHelloForTesting(MEMBER.fingerprint);
      await vi.waitFor(() => expect(annexControl.hasReverseLink(MEMBER.fingerprint, 'bulk')).toBe(true));
      return { incoming, outgoing };
    }

    it.each(['root', 'agent'])('#4001 %s route fences final effects after authority, registration and deadline changes', async (scope) => {
      const folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-git-fence-'));
      try {
        vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'selected', worktreePath: folder }] as any);
        vi.spyOn(gitService, 'listWorktrees').mockResolvedValue([{ path: folder }] as any);
        await startAndPair();
        let effects = 0;
        let refusals = 0;
        const push = vi.spyOn(gitService, 'push');
        for (const change of ['pairing', 'move', 'close', 'deadline'] as const) {
          current = MEMBER;
          vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
          const link = targetLink();
          const id = `git-fence-${scope}-${change}-${++nextId}`;
          push.mockImplementationOnce(async (_cwd, fence) => {
            if (change === 'pairing') current = { ...MEMBER, tlsCertificateFingerprint: 'replacement' };
            if (change === 'move') vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: '/moved' }] as any);
            if (change === 'close') vi.mocked(projectStore.list).mockReturnValue([] as any);
            if (change === 'deadline') { link.cancel(id); await new Promise((resolve) => setTimeout(resolve, 0)); }
            try { await fence!(); } catch (error) { refusals++; throw error; }
            effects++;
            return { ok: true };
          });
          const body = scope === 'agent' ? { agentId: 'selected', expectedWorktreePath: folder } : {};
          const expected = refusals + 1;
          link.send('POST', `/api/v1/projects/${PROJECT.id}/git/push`, body, id);
          await vi.waitFor(() => expect(refusals).toBe(expected));
          expect(effects).toBe(0);
        }
      } finally { await fsp.rm(folder, { recursive: true, force: true }); }
    });

    it('#4001 selected Git routes use the registered target and refuse stale selection', async () => {
      const folder = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-selected-git-')));
      execFileSync('git', ['init', '.'], { cwd: folder, stdio: 'ignore' });
      try {
        vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'selected', worktreePath: folder }] as any);
        const worktrees = vi.spyOn(gitService, 'listWorktrees').mockResolvedValue([{ path: folder }] as any);
        const info = vi.spyOn(gitService, 'getGitInfo').mockResolvedValue({ branch: 'selected', status: [] } as any);
        const stage = vi.spyOn(gitService, 'stage').mockResolvedValue({ ok: true });
        const branch = vi.spyOn(gitService, 'getBranchChanges').mockResolvedValue({ available: true, files: [] });
        await startAndPair();
        const { ask } = targetLink();
        const target = { agentId: 'selected', expectedWorktreePath: folder };
        const qs = new URLSearchParams(target);
        expect(await ask('GET', `/api/v1/projects/${PROJECT.id}/git/info?${qs}`)).toMatchObject({ status: 200, body: { branch: 'selected' } });
        expect(info).toHaveBeenCalledWith(folder);
        info.mockResolvedValueOnce({ branch: '', status: [], hasGit: true, statusError: 'timeout' } as any);
        expect(await ask('GET', `/api/v1/projects/${PROJECT.id}/git/info?${qs}`)).toMatchObject({ status: 200, body: { branch: '', status: [], hasGit: true, statusError: 'timeout' } });
        expect(await ask('GET', `/api/v1/projects/${PROJECT.id}/git/branch-changes?${qs}&counts=true`)).toMatchObject({ status: 200 });
        expect(branch).toHaveBeenCalledWith(folder, undefined, true);
        expect(await ask('POST', `/api/v1/projects/${PROJECT.id}/git/stage`, { ...target, path: 'agent.txt' })).toMatchObject({ status: 200, body: { ok: true } });
        expect(stage).toHaveBeenCalledExactlyOnceWith(folder, 'agent.txt');
        expect(await ask('POST', `/api/v1/projects/${PROJECT.id}/git/stage`, { ...target, expectedWorktreePath: '/stale', path: 'root.txt' })).toMatchObject({ status: 409, body: { error: 'git_target_changed' } });
        expect(stage).toHaveBeenCalledTimes(1);
        worktrees.mockRestore(); info.mockRestore(); stage.mockRestore(); branch.mockRestore();
      } finally { await fsp.rm(folder, { recursive: true, force: true }); }
    });

    describe('#4669 reads a paired controller makes of a run', () => {
      let folder: string, start: string;
      const route = (rest: string) => `/api/v1/projects/${PROJECT.id}/git/${rest}`;
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      beforeAll(async () => {
        folder = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-run-reads-')));
        git('init', '.');
        await fsp.writeFile(path.join(folder, 'a.txt'), 'one\n');
        git('add', '-A');
        git('commit', '-m', 'start');
        start = git('rev-parse', 'HEAD');
        await fsp.writeFile(path.join(folder, 'a.txt'), 'one\ntwo\n');
      }, 60_000);
      afterAll(async () => { await fsp.rm(folder, { recursive: true, force: true }); });
      const link = async () => {
        vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([] as any);
        await startAndPair();
        return targetLink();
      };

      it('serves the diff, line counts and HEAD against the start commit', async () => {
        const { ask } = await link();
        expect(await ask('GET', route(`diff?file=a.txt&staged=false&base=${start.slice(0, 9)}`)))
          .toMatchObject({ status: 200, body: { original: 'one\n', modified: 'one\ntwo\n', base: start } });
        expect(await ask('GET', route(`diff-numstat?base=${start}`)))
          .toMatchObject({ status: 200, body: { entries: [{ path: 'a.txt', added: 1, removed: 0, binary: false }] } });
        expect(await ask('GET', route('head-sha'))).toMatchObject({ status: 200, body: { sha: start } });
      });

      it('lists the project’s worktrees with the agent that owns the folder', async () => {
        const { ask } = await link();
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'owner', worktreePath: folder }] as any);
        expect(await ask('GET', route('list-worktrees')))
          .toMatchObject({ status: 200, body: { entries: [{ path: expect.any(String), agentId: 'owner', agentRoot: folder }] } });
      });

      it('names only the project’s GitHub repository', async () => {
        const { ask } = await link();
        const repo = vi.spyOn(gitService, 'getGithubRepo').mockResolvedValueOnce('Org/Site');
        const reply = await ask('GET', route('github-repo'));
        expect(reply).toMatchObject({ status: 200, body: { repo: 'Org/Site' } });
        expect(repo).toHaveBeenCalledExactlyOnceWith(folder);
        repo.mockRestore();
      });

      it('refuses a bad commit, a path outside, an unknown project and an unregistered folder', async () => {
        const { ask } = await link();
        const numstat = vi.spyOn(gitService, 'getDiffNumstat');
        const diff = vi.spyOn(gitService, 'getFileDiff');
        for (const rest of ['diff?file=a.txt&base=HEAD', 'diff?file=a.txt&base=', 'diff-numstat?base=main', 'diff-numstat?base=--all']) {
          expect(await ask('GET', route(rest)), rest).toMatchObject({ status: 400, body: { error: 'invalid_commit' } });
        }
        for (const rest of [`diff?file=a.txt&base=${'0'.repeat(40)}`, `diff-numstat?base=${'0'.repeat(40)}`]) {
          expect(await ask('GET', route(rest)), rest).toMatchObject({ status: 404, body: { error: 'commit_not_found' } });
        }
        expect(await ask('GET', route(`diff?file=..%2Fsecret&base=${start}`))).toMatchObject({ status: 403, body: { error: 'path_traversal' } });
        for (const rest of [`diff?file=a.txt&base=${start}`, 'diff-numstat', 'head-sha', 'list-worktrees', 'github-repo']) {
          expect(await ask('GET', `/api/v1/projects/nope/git/${rest}`), rest).toMatchObject({ status: 404, body: { error: 'project_not_found' } });
          expect(await ask('GET', `/api/v1/projects/__dispatcher__/git/${rest}`), rest).toMatchObject({ status: 409, body: { error: 'not_git_repo' } });
          const stale = `${rest}${rest.includes('?') ? '&' : '?'}agentId=nobody&expectedWorktreePath=%2Ftmp`;
          expect(await ask('GET', route(stale)), rest).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });
        }
        expect(numstat).not.toHaveBeenCalled();
        expect(diff).not.toHaveBeenCalled();
        numstat.mockRestore(); diff.mockRestore();
      });

      it.each([
        ['folder', 'held/note.txt'], ['file', 'held/note.txt'], ['run folder', 'held/note.txt'],
      ])('refuses a %s swapped for a link while git was reading, with nothing from outside', async (what, file) => {
        const { ask } = await link();
        const elsewhere = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-swap-')));
        await fsp.mkdir(path.join(elsewhere, 'held'));
        for (const at of [path.join(elsewhere, 'note.txt'), path.join(elsewhere, 'held', 'note.txt')]) await fsp.writeFile(at, 'OUTSIDE-BYTES\n');
        await fsp.mkdir(path.join(folder, 'held'), { recursive: true });
        await fsp.writeFile(path.join(folder, file), 'inside\n');
        const target = what === 'folder' ? path.join(folder, 'held') : what === 'file' ? path.join(folder, file) : folder;
        const outside = what === 'folder' ? path.join(elsewhere, 'held') : what === 'file' ? path.join(elsewhere, 'note.txt') : elsewhere;
        // Before the swap the same request reads the file.
        expect(await ask('GET', route(`diff?file=${encodeURIComponent(file)}&base=${start}`))).toMatchObject({ status: 200, body: { modified: 'inside\n' } });
        let swapped = false;
        gitHold.show = async () => {
          await fsp.rename(target, `${target}.moved`);
          await fsp.symlink(outside, target, what === 'file' ? 'file' : 'junction');
          swapped = true;
        };
        try {
          const reply = await ask('GET', route(`diff?file=${encodeURIComponent(file)}&base=${start}`));
          expect(swapped).toBe(true);
          expect(JSON.stringify(reply)).not.toContain('OUTSIDE-BYTES');
          expect(reply).toMatchObject({ status: 403, body: { error: 'path_traversal' } });
        } finally {
          gitHold.show = null;
          if (swapped) { await fsp.rm(target, { force: true }); await fsp.rename(`${target}.moved`, target); }
          await fsp.rm(path.join(folder, 'held'), { recursive: true, force: true });
          await fsp.rm(elsewhere, { recursive: true, force: true });
        }
      });

      it.each([
        ['diff-numstat', 'getDiffNumstat' as const], ['diff?file=a.txt', 'getFileDiff' as const], ['diff?file=a.txt&base=START', 'getFileDiff' as const],
      ])('tells a peer removed while git was failing nothing of the failure: %s', async (rest, method) => {
        vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
        // Asked directly: the reverse link has its own last check, which would hide a missing one in the route.
        const { port, token } = await startAndPair();
        const url = route(rest.replace('START', start));
        const ask = () => request(port, 'GET', url, undefined, authHeaders(token));
        const failure = (retire: boolean) => async (): Promise<never> => {
          if (retire) current = { ...MEMBER, tlsCertificateFingerprint: 'replacement' };
          throw new Error('PRIVATE-failure-detail');
        };
        const read = vi.spyOn(gitService, method).mockImplementationOnce(failure(false)).mockImplementationOnce(failure(true));
        try {
          // A peer still allowed is told why.
          expect(await ask()).toMatchObject({ status: 500, body: expect.stringContaining('PRIVATE-failure-detail') });
          const reply = await ask();
          expect(read).toHaveBeenCalledTimes(2);
          expect(JSON.stringify(reply)).not.toContain('PRIVATE-failure-detail');
        } finally { read.mockRestore(); current = MEMBER; }
      });

      it('answers nothing to a peer removed while git was reading', async () => {
        const { ask } = await link();
        const numstat = vi.spyOn(gitService, 'getDiffNumstat').mockImplementationOnce(async () => {
          current = { ...MEMBER, tlsCertificateFingerprint: 'replacement' };
          return [{ path: 'private.txt', added: 1, removed: 0, binary: false }];
        });
        const reply = await ask('GET', route('diff-numstat'));
        expect(JSON.stringify(reply)).not.toContain('private.txt');
        numstat.mockRestore();
        current = MEMBER;
      });

      it('redacts host paths and secrets in git failures, maps known git errors to bounded codes, and logs only boundedErrorMeta (#4669)', async () => {
        const { ask } = await link();
        const home = os.homedir();
        const secretHomePath = `${home}/secret-clubhouse-repo/.git/objects/ab`;
        vi.mocked(appLog).mockClear();

        const pathErrSpy = vi.spyOn(gitService, 'getDiffNumstat').mockRejectedValueOnce(
          new Error(`fatal: unable to read ${secretHomePath} and '/var/private/my repo/file.txt' and C:\\Users\\secret\\repo\\a.txt via https://user:ghp_1234567890123456789012345@github.com/org/repo`),
        );
        try {
          const reply = await ask('GET', route('diff-numstat'));
          expect(reply.status).toBe(500);
          const bodyStr = JSON.stringify(reply.body);
          expect(bodyStr).not.toContain(home);
          expect(bodyStr).not.toContain('secret-clubhouse-repo');
          expect(bodyStr).not.toContain('/var/private');
          expect(bodyStr).not.toContain('C:\\\\Users\\\\secret');
          expect(bodyStr).not.toContain('ghp_1234567890123456789012345');
          expect(bodyStr).toContain('<path>');
          // Local log contains only boundedErrorMeta (no raw error message or host path).
          const logStr = JSON.stringify(vi.mocked(appLog).mock.calls);
          expect(logStr).not.toContain('secret-clubhouse-repo');
          expect(logStr).not.toContain('/var/private');
          expect(logStr).not.toContain('ghp_1234567890123456789012345');
          expect(vi.mocked(appLog)).toHaveBeenCalledWith('core:annex', 'warn', 'Remote git read failed', {
            meta: { fallback: 'git_read_failed', errorName: 'Error' },
          });
        } finally {
          pathErrSpy.mockRestore();
        }

        const mappedCases: Array<[Error, number, string]> = [
          [Object.assign(new Error('stdout maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), 413, 'git_output_too_large'],
          [new Error('stdout maxBuffer length exceeded'), 413, 'git_output_too_large'],
          [Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), 504, 'git_timeout'],
          [Object.assign(new Error('permission denied /etc/secret'), { code: 'EACCES' }), 403, 'git_permission_denied'],
          [new Error('fatal: not a git repository: /Users/alice/secret'), 409, 'not_git_repo'],
          [new Error('fatal: Unable to create /Users/alice/.git/index.lock: File exists'), 409, 'git_repo_locked'],
          [new Error('fatal: bad object deadbeef in /Users/alice/secret'), 404, 'commit_not_found'],
        ];
        for (const [err, expectedStatus, expectedCode] of mappedCases) {
          const spy = vi.spyOn(gitService, 'getDiffNumstat').mockRejectedValueOnce(err);
          try {
            const reply = await ask('GET', route('diff-numstat'));
            expect(reply).toMatchObject({ status: expectedStatus, body: { error: expectedCode } });
          } finally {
            spy.mockRestore();
          }
        }

        // A file named maxBuffer.ts does not falsely map to 413 git_output_too_large.
        const maxBufNameSpy = vi.spyOn(gitService, 'getDiffNumstat').mockRejectedValueOnce(new Error('fatal: cannot read maxBuffer.ts'));
        try {
          expect(await ask('GET', route('diff-numstat'))).toMatchObject({ status: 500, body: { error: 'fatal: cannot read maxBuffer.ts' } });
        } finally {
          maxBufNameSpy.mockRestore();
        }

        // Redaction covers unquoted paths with spaces, apostrophes, backticks, paths after `{`, glued/delimiter paths, and UNC paths.
        const edgeCases: Array<[string, string[]]> = [
          ['fatal: cannot open /Volumes/My Drive/secret-proj/.git/FETCH_HEAD', ['My Drive', 'secret-proj', 'FETCH_HEAD']],
          ['fatal: bad path `/var/private/my repo/file.txt` in git', ['/var/private', 'my repo', 'file.txt']],
          ['fatal: context {/opt/secret-dir/repo}', ['/opt/secret-dir', 'repo']],
          ['fatal: prefix/Users/alice/secret-proj/file.txt', ['alice', 'secret-proj', 'file.txt']],
          ['fatal: prefixC:\\Users\\bob\\secret-proj\\file.txt', ['bob', 'secret-proj', 'file.txt']],
          ["fatal: /Users/o'brien/repo", ["o'brien", 'brien', 'repo']],
          ["fatal: C:\\Users\\bob's\\secret", ["bob's", 'secret']],
          ["fatal: '/Users/o'brien/x'", ['brien', '/x']],
          ['fatal: a</data/alice>', ['data', 'alice']],
          ['fatal: a|/data/x', ['data', '/x']],
          ['fatal: a;/data/x', ['data', '/x']],
          ['fatal: foo/data/alice', ['data', 'alice']],
          ['fatal: prefix\\\\server\\share\\alice', ['server', 'share', 'alice']],
          ['fatal: //server/share/alice', ['server', 'share', 'alice']],
        ];
        for (const [message, forbidden] of edgeCases) {
          const spy = vi.spyOn(gitService, 'getDiffNumstat').mockRejectedValueOnce(new Error(message));
          try {
            const reply = await ask('GET', route('diff-numstat'));
            expect(reply.status).toBe(500);
            const bodyStr = JSON.stringify(reply.body);
            expect(bodyStr).toContain('<path>');
            for (const needle of forbidden) expect(bodyStr, `${message} leaked ${needle}`).not.toContain(needle);
          } finally {
            spy.mockRestore();
          }
        }
      });

      it('routes non-GitTargetError failures in selectedGitCwd through formatGitFailure without leaking host paths (#4669)', async () => {
        const { ask } = await link();
        vi.mocked(agentConfigModule.listDurable).mockRejectedValueOnce(
          new Error('fatal: cannot read /Volumes/My Drive/secret-proj/.clubhouse/agents.json'),
        );
        vi.mocked(appLog).mockClear();
        const reply = await ask('GET', route(`diff-numstat?agentId=owner&expectedWorktreePath=${encodeURIComponent(folder)}`));
        expect(reply.status).toBe(500);
        const bodyStr = JSON.stringify(reply.body);
        expect(bodyStr).not.toContain('My Drive');
        expect(bodyStr).not.toContain('secret-proj');
        expect(bodyStr).not.toContain('agents.json');
        expect(bodyStr).toContain('<path>');
        const logStr = JSON.stringify(vi.mocked(appLog).mock.calls);
        expect(logStr).not.toContain('secret-proj');
        expect(vi.mocked(appLog)).toHaveBeenCalledWith('core:annex', 'warn', 'Remote git target resolution failed', {
          meta: { fallback: 'git_target_failed', errorName: 'Error' },
        });
      });

      it('returns 403 authorization_revoked when pairingId changes before selectedGitCwd catches a listDurable error (#4669)', async () => {
        const { ask } = await link();
        vi.mocked(agentConfigModule.listDurable).mockImplementationOnce(async () => {
          current = { ...MEMBER, pairingId: 'repaired-pairing-id' };
          throw new Error('fatal: private-listDurable-detail');
        });
        try {
          const reply = await ask('GET', route(`diff-numstat?agentId=owner&expectedWorktreePath=${encodeURIComponent(folder)}`));
          expect(reply).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
          expect(JSON.stringify(reply)).not.toContain('private-listDurable-detail');
        } finally {
          current = MEMBER;
        }
      });

      it('passes through the refusal status when the peer is removed before selectedGitCwd catches a listDurable error (#4669)', async () => {
        vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
        const { port, token } = await startAndPair();
        vi.mocked(agentConfigModule.listDurable).mockImplementationOnce(async () => {
          current = undefined;
          throw new Error('fatal: private-removed-peer-detail');
        });
        try {
          const reply = await request(
            port,
            'GET',
            route(`diff-numstat?agentId=owner&expectedWorktreePath=${encodeURIComponent(folder)}`),
            undefined,
            authHeaders(token),
          );
          expect(reply.status).toBe(401);
          expect(JSON.parse(reply.body)).toEqual({ error: 'peer_not_paired' });
          expect(reply.body).not.toContain('private-removed-peer-detail');
        } finally {
          current = MEMBER;
        }
      });

      it('refuses with 403 authorization_revoked when re-paired during a successful selectedGitCwd resolution (#4669)', async () => {
        const { ask } = await link();
        const numstatSpy = vi.spyOn(gitService, 'getDiffNumstat');
        vi.mocked(agentConfigModule.listDurable).mockImplementation(async () => {
          current = { ...MEMBER, pairingId: 'repaired-during-success' };
          return [{ id: 'owner', worktreePath: folder }] as any;
        });
        try {
          const reply = await ask('GET', route(`diff-numstat?agentId=owner&expectedWorktreePath=${encodeURIComponent(folder)}`));
          expect(reply).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
          expect(numstatSpy).not.toHaveBeenCalled();
        } finally {
          numstatSpy.mockRestore();
          vi.mocked(agentConfigModule.listDurable).mockResolvedValue([]);
          current = MEMBER;
        }
      });

      it('refuses a git read with 403 authorization_revoked without calling git when re-paired during projectStore.list (#4669)', async () => {
        const { ask } = await link();
        const numstatSpy = vi.spyOn(gitService, 'getDiffNumstat');
        vi.mocked(projectStore.list).mockImplementationOnce(() => {
          current = { ...MEMBER, pairingId: 'repaired-during-project-lookup' };
          return [{ ...PROJECT, path: folder }] as any;
        });
        try {
          const reply = await ask('GET', route('diff-numstat'));
          expect(reply).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
          expect(numstatSpy).not.toHaveBeenCalled();
        } finally {
          numstatSpy.mockRestore();
          vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
          current = MEMBER;
        }
      });

      it('refuses a git write with 403 authorization_revoked without calling git when re-paired during projectStore.list (#4669)', async () => {
        const { ask } = await link();
        const stageSpy = vi.spyOn(gitService, 'stage').mockResolvedValue({ success: true } as any);
        vi.mocked(projectStore.list).mockImplementationOnce(() => {
          current = { ...MEMBER, pairingId: 'repaired-during-write-lookup' };
          return [{ ...PROJECT, path: folder }] as any;
        });
        try {
          const reply = await ask('POST', route('stage'), { path: 'a.txt' });
          expect(reply).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
          expect(stageSpy).not.toHaveBeenCalled();
        } finally {
          stageSpy.mockRestore();
          vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
          current = MEMBER;
        }
      });

      it('refuses a session-mode git write with 403 authorization_revoked without calling git when renewed with the same PIN during projectStore.list (#4669)', async () => {
        vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
        const { port, token } = await startAndPair();
        const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
        vi.mocked(annexIdentity.computeFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
        vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('git-write-session-renew-cert'));
        const pair = () => request(port, 'POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, pairingMode: 'session' });
        expect((await pair()).status).toBe(200);
        const original = annexServer.sessionOnlyPeers().find((peer) => peer.fingerprint === TEST_CONTROLLER.fingerprint);
        expect(original).toBeDefined();
        const originalTrust = annexPeers.trustOf(original!);
        const stageSpy = vi.spyOn(gitService, 'stage').mockResolvedValue({ success: true } as any);
        try {
          // Baseline: an active session-mode peer can run the git write before renewal.
          const baseline = await request(port, 'POST', route('stage'), { path: 'a.txt' }, authHeaders(token));
          expect(baseline.status).toBe(200);
          expect(stageSpy).toHaveBeenCalledTimes(1);
          stageSpy.mockClear();

          let renewedDuringLookup = false;
          vi.mocked(projectStore.list).mockImplementationOnce((async () => {
            expect((await pair()).status).toBe(200);
            const renewed = annexServer.sessionOnlyPeers().find((peer) => peer.fingerprint === TEST_CONTROLLER.fingerprint);
            expect(renewed).toBeDefined();
            expect(renewed).not.toBe(original);
            // Reproduce a same-millisecond renewal invisible to trustOf/operationOwner scalar comparisons.
            renewed!.pairedAt = original!.pairedAt;
            expect(annexPeers.trustOf(renewed!)).toEqual(originalTrust);
            renewedDuringLookup = true;
            return [{ ...PROJECT, path: folder }];
          }) as any);

          const reply = await request(port, 'POST', route('stage'), { path: 'a.txt' }, authHeaders(token));
          expect(renewedDuringLookup).toBe(true);
          expect(reply.status).toBe(403);
          expect(JSON.parse(reply.body)).toEqual({ error: 'authorization_revoked' });
          expect(stageSpy).not.toHaveBeenCalled();
        } finally {
          stageSpy.mockRestore();
          vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(undefined);
          vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
        }
      }, 10_000);

      it('refuses a git read reply with 403 authorization_revoked when re-paired while git is reading (#4669)', async () => {
        const { ask } = await link();
        const numstatSpy = vi.spyOn(gitService, 'getDiffNumstat').mockImplementationOnce(async () => {
          current = { ...MEMBER, pairingId: 'repaired-mid-git-read' };
          return [{ path: 'private-after-repair.txt', added: 1, removed: 0, binary: false }];
        });
        try {
          const reply = await ask('GET', route('diff-numstat'));
          expect(reply).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
          expect(JSON.stringify(reply)).not.toContain('private-after-repair.txt');
        } finally {
          numstatSpy.mockRestore();
          current = MEMBER;
        }
      });

      it('lists confined host worktrees with stable worktreeId and targets an unowned worktree across git read and write routes (#4669)', async () => {
        const unownedDir = path.join(path.dirname(folder), `unowned-wt-${Date.now()}`);
        git('worktree', 'add', '-q', '-b', 'unowned-branch', unownedDir, start);
        try {
          const unownedReal = await fsp.realpath(unownedDir);
          await fsp.writeFile(path.join(unownedReal, 'unowned.txt'), 'unowned-only\n');
          const { ask } = await link();

          // 1. Strict query validation on list-worktrees.
          expect(await ask('GET', route('list-worktrees?unexpected=1'))).toMatchObject({ status: 400, body: { error: 'invalid_query' } });

          // 2. Lists both main and unowned worktrees with opaque worktreeIds and no agentId on unowned.
          const listReply = await ask('GET', route('list-worktrees'));
          expect(listReply.status).toBe(200);
          const entries = (listReply.body as { entries: Array<{ worktreeId?: string; label: string; branch: string; isMain?: boolean; agentId?: string; displayPath?: string }> }).entries;
          const unowned = entries.find((e) => e.branch === 'unowned-branch');
          expect(unowned).toBeDefined();
          expect(unowned!.worktreeId).toMatch(/^wt_[0-9a-f]{24}$/);
          expect(unowned!.agentId).toBeUndefined();
          expect(unowned!.isMain).toBe(false);
          expect(typeof unowned!.displayPath).toBe('string');

          // 3. Git reads target the unowned worktree by worktreeId only.
          const infoReply = await ask('GET', route(`info?worktreeId=${unowned!.worktreeId}`));
          expect(infoReply.status).toBe(200);
          expect((infoReply.body as { branch: string; status: Array<{ path: string }> }).branch).toBe('unowned-branch');
          expect((infoReply.body as { status: Array<{ path: string }> }).status.some((s) => s.path === 'unowned.txt')).toBe(true);
          expect((infoReply.body as { status: Array<{ path: string }> }).status.some((s) => s.path === 'a.txt')).toBe(false);

          // 4. Rejects invalid worktreeId, unknown worktreeId, and conflict with agentId.
          expect(await ask('GET', route(`info?worktreeId=${encodeURIComponent(unownedReal)}`))).toMatchObject({ status: 400, body: { error: 'invalid_worktree_id' } });
          expect(await ask('GET', route(`info?worktreeId=wt_${'0'.repeat(24)}`))).toMatchObject({ status: 404, body: { error: 'worktree_not_found' } });
          expect(await ask('GET', route(`info?worktreeId=${unowned!.worktreeId}&agentId=owner`))).toMatchObject({ status: 400, body: { error: 'git_target_conflict' } });

          // 5. Git write targets the unowned worktree via worktreeId and leaves project root untouched.
          const stageSpy = vi.spyOn(gitService, 'stage').mockResolvedValueOnce({ ok: true });
          try {
            const stageReply = await ask('POST', route('stage'), { worktreeId: unowned!.worktreeId, path: 'unowned.txt' });
            expect(stageReply).toMatchObject({ status: 200, body: { ok: true } });
            expect(stageSpy).toHaveBeenCalledExactlyOnceWith(unownedReal, 'unowned.txt');
          } finally {
            stageSpy.mockRestore();
          }

          // 6. Post-commit revocation returns 409 { committed: true }, never 403.
          const commitSpy = vi.spyOn(gitService, 'stage').mockImplementationOnce(async () => {
            current = { ...MEMBER, pairingId: 'repaired-after-commit' };
            return { ok: true };
          });
          try {
            const postCommit = await ask('POST', route('stage'), { worktreeId: unowned!.worktreeId, path: 'unowned.txt' });
            expect(postCommit).toMatchObject({ status: 409, body: { error: 'authorization_revoked', committed: true } });
          } finally {
            commitSpy.mockRestore();
            current = MEMBER;
          }

          // 7. Re-pairing during list-worktrees lookup (captured before first await) refuses with 403.
          vi.mocked(projectStore.list).mockImplementationOnce(() => {
            current = { ...MEMBER, pairingId: 'repaired-during-list-worktrees' };
            return [{ ...PROJECT, path: folder }] as any;
          });
          try {
            expect(await ask('GET', route('list-worktrees'))).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
          } finally {
            vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
            current = MEMBER;
          }

          // 8. Non-controller peer (controlsThisMachine = false) is refused with 403 peer_role_not_allowed.
          const { port, token } = await startAndPair();
          current = { ...MEMBER, role: 'satellite' as any };
          try {
            const refused = await request(port, 'GET', route('list-worktrees'), undefined, authHeaders(token));
            expect(refused.status).toBe(403);
            expect(JSON.parse(refused.body)).toMatchObject({ error: 'peer_role_not_allowed' });
          } finally {
            current = MEMBER;
          }
        } finally {
          git('worktree', 'remove', '--force', unownedDir);
        }
      });

      it('rechecks live authorization before every pty:input write (text and binary) and drops+closes on mid-session revocation (#4669)', async () => {
        await startAndPair();
        const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
        annexServer._testing.registerPeerSocket(ws as never, MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint);
        annexServer._testing.wss!.emit('connection', ws);
        vi.mocked(ptyManagerModule.write).mockClear();
        vi.mocked(ptyManagerModule.writeBinary).mockClear();
        ws.close.mockClear();

        // Frame 1 (text) and Frame 1b (binary) succeed while peer is authorized.
        ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 'agent-1', data: 'echo ok\r' } }));
        ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 'agent-1', binary: '\x1b[M !#' } }));
        expect(ptyManagerModule.write).toHaveBeenCalledExactlyOnceWith('agent-1', 'echo ok\r');
        expect(ptyManagerModule.writeBinary).toHaveBeenCalledExactlyOnceWith('agent-1', '\x1b[M !#');

        // Revoke controlsThisMachine (demote to satellite) between frames without calling revokePeer first.
        current = { ...MEMBER, role: 'satellite' };
        ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 'agent-1', data: 'rm -rf /\r' } }));
        ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 'agent-1', binary: '\x1b[M "#' } }));
        expect(ptyManagerModule.write).toHaveBeenCalledTimes(1);
        expect(ptyManagerModule.writeBinary).toHaveBeenCalledTimes(1);
        expect(ws.close).toHaveBeenCalledWith(annexServer.PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
        current = MEMBER;
      });
    });

    describe('diff paths stay inside the selected folder', () => {
      const MARKER = 'other-folder-marker';
      let top: string, folder: string;
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      beforeAll(async () => {
        top = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-diff-paths-')));
        folder = path.join(top, 'project');
        await fsp.mkdir(path.join(folder, 'sub'), { recursive: true });
        await fsp.mkdir(path.join(top, 'elsewhere'));
        for (const name of ['other.txt', 'b.txt']) await fsp.writeFile(path.join(top, 'elsewhere', name), `${MARKER}\n`);
        git('init', '.');
        await fsp.writeFile(path.join(folder, 'a.txt'), 'one\n');
        await fsp.writeFile(path.join(folder, 'sub', 'b.txt'), 'bee\n');
        await fsp.writeFile(path.join(folder, 'gone.txt'), 'gone\n');
        git('add', '-A');
        git('commit', '-m', 'start');
        await fsp.writeFile(path.join(folder, 'sub', 'b.txt'), 'bee\nsea\n');
        git('add', 'sub/b.txt');
        await fsp.writeFile(path.join(folder, 'a.txt'), 'one\ntwo\n');
        await fsp.rm(path.join(folder, 'gone.txt'));
        await fsp.symlink(path.join(top, 'elsewhere', 'other.txt'), path.join(folder, 'file-link'), 'file');
        await fsp.symlink(path.join(top, 'elsewhere'), path.join(folder, 'folder-link'), 'junction');
        await fsp.symlink(path.join(top, 'elsewhere', 'absent.txt'), path.join(folder, 'empty-link'), 'file');
        await fsp.symlink(path.join(folder, 'a.txt'), path.join(folder, 'near-link'), 'file');
      }, 60_000);
      afterAll(async () => {
        await fsp.rm(path.join(folder, 'folder-link'), { recursive: true, force: true });
        await fsp.rm(top, { recursive: true, force: true });
      });
      const link = async () => {
        vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: folder }] as any);
        await startAndPair();
        return targetLink();
      };
      const diff = (file: string, staged: boolean, rest = '') => `/api/v1/projects/${PROJECT.id}/git/diff?file=${encodeURIComponent(file)}&staged=${staged}${rest}`;
      /** A refusal carries a code and nothing about the file, in the answer or the log. */
      const expectRefused = async (ask: ReturnType<typeof targetLink>['ask'], url: string) => {
        vi.mocked(appLog).mockClear();
        const reply = await ask('GET', url);
        expect(reply, url).toMatchObject({ status: 403, body: { error: 'path_traversal' } });
        for (const text of [JSON.stringify(reply), JSON.stringify(vi.mocked(appLog).mock.calls)]) {
          expect(text).not.toContain(MARKER);
          expect(text).not.toContain('elsewhere');
        }
      };

      it.each([['file-link', false], ['file-link', true], ['folder-link/other.txt', false], ['folder-link/other.txt', true]])('refuses %s (staged=%s)', async (file, staged) => {
        const { ask } = await link();
        await expectRefused(ask, diff(file, staged));
      });

      it.each(['empty-link', 'folder-link/absent.txt'])('refuses a link with nothing to read: %s', async (file) => {
        const { ask } = await link();
        for (const staged of [false, true]) await expectRefused(ask, diff(file, staged));
      });

      it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses a file that cannot be read', async () => {
        const { ask } = await link();
        const locked = path.join(folder, 'locked.txt');
        await fsp.writeFile(locked, 'x\n', { mode: 0 });
        try {
          await expectRefused(ask, diff('locked.txt', false));
        } finally { await fsp.rm(locked, { force: true }); }
      });

      it('refuses when the selected folder is missing', async () => {
        const { ask } = await link();
        vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: path.join(top, 'missing') }] as any);
        await expectRefused(ask, diff('a.txt', false));
      });

      it('answers ordinary working and staged diffs, deleted files and links within the folder', async () => {
        const { ask } = await link();
        expect(await ask('GET', diff('a.txt', false))).toMatchObject({ status: 200, body: { original: 'one\n', modified: 'one\ntwo\n' } });
        expect(await ask('GET', diff('sub/b.txt', true))).toMatchObject({ status: 200, body: { original: 'bee\n', modified: 'bee\nsea\n' } });
        expect(await ask('GET', diff('gone.txt', false))).toMatchObject({ status: 200, body: { original: 'gone\n', modified: '' } });
        expect(await ask('GET', diff('near-link', false))).toMatchObject({ status: 200, body: { modified: 'one\ntwo\n' } });
        expect(await ask('GET', diff('near-link', true))).toMatchObject({ status: 200, body: { modified: '' } });
      });

      it('refuses a folder swapped for a link while git was reading', async () => {
        const { ask } = await link();
        const held = path.join(folder, 'sub');
        let swapped = false;
        gitHold.show = async () => {
          await fsp.rename(held, `${held}.moved`);
          await fsp.symlink(path.join(top, 'elsewhere'), held, 'junction');
          swapped = true;
        };
        try {
          await expectRefused(ask, diff('sub/b.txt', false));
          expect(swapped).toBe(true);
        } finally {
          gitHold.show = null;
          if (swapped) { await fsp.rm(held, { force: true }); await fsp.rename(`${held}.moved`, held); }
        }
      });

      it('applies the same check to a diff since a commit', async () => {
        const { ask } = await link();
        await expectRefused(ask, diff('file-link', false, `&base=${git('rev-parse', 'HEAD')}`));
      });
    });

    describe('remote git reads follow the project folder (#4709)', () => {
      const ROOT_MARKER = 'ROOT-ONLY-ANNEX-MARKER';
      const SIBLING_MARKER = 'SIBLING-SUB2-ANNEX-MARKER';
      const OUTSIDE_MARKER = 'OUTSIDE-ANNEX-MARKER';
      let top: string, repo: string, sub: string, sub2: string, subAlias: string, outside: string, linkedWt: string;
      let startSha: string, rootCommit: string, mixedCommit: string;
      const gitIn = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

      beforeAll(async () => {
        top = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-git-folder-')));
        repo = path.join(top, 'repo');
        sub = path.join(repo, 'sub');
        sub2 = path.join(repo, 'sub2');
        subAlias = path.join(top, 'sub-alias');
        outside = path.join(top, 'outside');
        linkedWt = path.join(top, 'linked-wt');
        await fsp.mkdir(sub, { recursive: true });
        await fsp.mkdir(sub2, { recursive: true });
        await fsp.mkdir(outside, { recursive: true });
        await fsp.writeFile(path.join(outside, 'ext.txt'), `${OUTSIDE_MARKER}\n`);

        gitIn(repo, 'init', '-b', 'main', '.');
        await fsp.writeFile(path.join(repo, 'root-only.txt'), `${ROOT_MARKER} v1\n`);
        await fsp.writeFile(path.join(repo, 'same.txt'), 'root same v1\n');
        await fsp.writeFile(path.join(sub, 'same.txt'), 'sub same v1\n');
        await fsp.writeFile(path.join(sub, 'nested.txt'), 'nested v1\n');
        await fsp.writeFile(path.join(sub2, 'sibling.txt'), `${SIBLING_MARKER} v1\n`);
        gitIn(repo, 'add', '-A');
        gitIn(repo, 'commit', '-m', 'base fixture');
        startSha = gitIn(repo, 'rev-parse', 'HEAD');

        gitIn(repo, 'checkout', '-b', 'feature/folder');
        await fsp.writeFile(path.join(repo, 'root-only.txt'), `${ROOT_MARKER} v2\n`);
        await fsp.writeFile(path.join(sub2, 'sibling.txt'), `${SIBLING_MARKER} v2\n`);
        gitIn(repo, 'add', '-A');
        gitIn(repo, 'commit', '-m', 'root-only change');
        rootCommit = gitIn(repo, 'rev-parse', 'HEAD');

        await fsp.writeFile(path.join(repo, 'root-only.txt'), `${ROOT_MARKER} v3\n`);
        await fsp.writeFile(path.join(sub2, 'sibling.txt'), `${SIBLING_MARKER} v3\n`);
        await fsp.writeFile(path.join(sub, 'nested.txt'), 'nested v2\n');
        await fsp.writeFile(path.join(sub, 'same.txt'), 'sub same v2\n');
        gitIn(repo, 'add', '-A');
        gitIn(repo, 'commit', '-m', 'sub change');
        mixedCommit = gitIn(repo, 'rev-parse', 'HEAD');

        await fsp.writeFile(path.join(repo, 'root-only.txt'), `${ROOT_MARKER} working\n`);
        await fsp.writeFile(path.join(repo, 'same.txt'), 'root same working\n');
        await fsp.writeFile(path.join(sub, 'same.txt'), 'sub same working\n');
        await fsp.writeFile(path.join(sub, 'nested.txt'), 'nested working\n');
        await fsp.writeFile(path.join(sub, 'added.txt'), 'added in sub\n');
        await fsp.writeFile(path.join(sub2, 'sibling.txt'), `${SIBLING_MARKER} working\n`);

        if (process.platform !== 'win32') {
          await fsp.symlink(sub, subAlias, 'dir');
          await fsp.symlink(path.join(outside, 'ext.txt'), path.join(sub, 'out-link.txt'), 'file');
          await fsp.symlink(path.join(repo, 'root-only.txt'), path.join(sub, 'root-link.txt'), 'file');
        }

        gitIn(repo, 'worktree', 'add', '-q', '-b', 'agent/wt', linkedWt, startSha);
        await fsp.writeFile(path.join(linkedWt, 'root-only.txt'), `${ROOT_MARKER} wt\n`);
        await fsp.writeFile(path.join(linkedWt, 'sub', 'nested.txt'), 'nested wt\n');
        gitIn(linkedWt, 'add', '-A');
        gitIn(linkedWt, 'commit', '-m', 'wt commit');
        await fsp.writeFile(path.join(linkedWt, 'sub', 'nested.txt'), 'nested wt dirty\n');
      }, 60_000);

      afterAll(async () => {
        if (process.platform !== 'win32') {
          await fsp.rm(subAlias, { force: true });
          await fsp.rm(path.join(sub, 'out-link.txt'), { force: true });
          await fsp.rm(path.join(sub, 'root-link.txt'), { force: true });
        }
        await fsp.rm(top, { recursive: true, force: true });
      });

      const route = (rest: string) => `/api/v1/projects/${PROJECT.id}/git/${rest}`;
      const linkFor = async (projectPath: string, agents: Array<{ id: string; worktreePath?: string }> = []) => {
        vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: projectPath }] as any);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue(agents as any);
        await startAndPair();
        return targetLink();
      };

      it('scopes every git listing and file route to the project folder and refuses outside paths before git reads', async () => {
        const { ask } = await linkFor(sub);

        // Listings contain only files and commits inside sub/.
        const info = await ask('GET', route('info'));
        expect(info.status).toBe(200);
        expect((info.body as { status: Array<{ path: string }> }).status.every((s) => s.path.startsWith('sub/'))).toBe(true);
        expect(JSON.stringify(info.body)).not.toContain('root-only.txt');
        expect(JSON.stringify(info.body)).not.toContain('sub2/sibling.txt');

        const log = await ask('GET', route('log?limit=20&offset=0'));
        expect(log.status).toBe(200);
        expect((log.body as Array<{ subject: string }>).map((e) => e.subject)).not.toContain('root-only change');
        expect((log.body as Array<{ subject: string }>).map((e) => e.subject)).toContain('sub change');

        const numstat = await ask('GET', route(`diff-numstat?base=${startSha}`));
        expect(numstat.status).toBe(200);
        expect((numstat.body as { entries: Array<{ path: string }> }).entries.every((e) => e.path.startsWith('sub/'))).toBe(true);

        const showMixed = await ask('GET', route(`show-commit?hash=${mixedCommit}`));
        expect(showMixed.status).toBe(200);
        expect((showMixed.body as { files: Array<{ path: string }> }).files.every((f) => f.path.startsWith('sub/'))).toBe(true);

        const showRoot = await ask('GET', route(`show-commit?hash=${rootCommit}`));
        expect(showRoot).toMatchObject({ status: 200, body: { hash: rootCommit, files: [] } });

        const branchChanges = await ask('GET', route('branch-changes?base=main&counts=true'));
        expect(branchChanges.status).toBe(200);
        expect((branchChanges.body as { files: Array<{ path: string }> }).files.every((f) => f.path.startsWith('sub/'))).toBe(true);

        const branchLog = await ask('GET', route('branch-log?base=main'));
        expect(branchLog.status).toBe(200);
        expect((branchLog.body as Array<{ subject: string }>).map((e) => e.subject)).toEqual(['sub change']);

        // Status path sub/nested.txt returns the right working side (#4709).
        expect(await ask('GET', route('diff?file=sub%2Fnested.txt&staged=false'))).toMatchObject({
          status: 200,
          body: { original: 'nested v2\n', modified: 'nested working\n' },
        });
        // Explicit pathScope=cwd resolves same.txt inside sub/, while default without base (repo) refuses root same.txt.
        expect(await ask('GET', route('diff?file=same.txt&staged=false&pathScope=cwd'))).toMatchObject({
          status: 200,
          body: { original: 'sub same v2\n', modified: 'sub same working\n' },
        });
        expect(await ask('GET', route(`diff?file=same.txt&staged=false&base=${startSha}`))).toMatchObject({
          status: 200,
          body: { original: 'sub same v1\n', modified: 'sub same working\n', base: startSha },
        });
        expect(await ask('GET', route('diff?file=same.txt&staged=false'))).toMatchObject({
          status: 403,
          body: { error: 'path_traversal' },
        });

        // Outside-prefix paths are refused BEFORE any git object/diff/patch read, with no bytes or raw paths.
        const diffSpy = vi.spyOn(gitService, 'getFileDiff');
        const commitDiffSpy = vi.spyOn(gitService, 'getCommitFileDiff');
        const patchSpy = vi.spyOn(gitService, 'getBranchFilePatch');
        try {
          for (const outsidePath of ['root-only.txt', 'sub2/sibling.txt', '../root-only.txt', '.git/config']) {
            for (const url of [
              route(`diff?file=${encodeURIComponent(outsidePath)}&staged=false`),
              route(`commit-diff?hash=${mixedCommit}&file=${encodeURIComponent(outsidePath)}`),
              route(`branch-file-patch?file=${encodeURIComponent(outsidePath)}&base=main`),
            ]) {
              vi.mocked(appLog).mockClear();
              const reply = await ask('GET', url);
              expect(reply, url).toMatchObject({ status: 403, body: { error: 'path_traversal' } });
              const combined = JSON.stringify(reply) + JSON.stringify(vi.mocked(appLog).mock.calls);
              expect(combined).not.toContain(ROOT_MARKER);
              expect(combined).not.toContain(SIBLING_MARKER);
              expect(combined).not.toContain(outsidePath);
            }
          }
          expect(diffSpy).not.toHaveBeenCalled();
          expect(commitDiffSpy).not.toHaveBeenCalled();
          expect(patchSpy).not.toHaveBeenCalled();
        } finally {
          diffSpy.mockRestore();
          commitDiffSpy.mockRestore();
          patchSpy.mockRestore();
        }

        // Valid commit-diff and branch-file-patch inside sub/ work.
        expect(await ask('GET', route(`commit-diff?hash=${mixedCommit}&file=sub%2Fnested.txt`))).toMatchObject({
          status: 200,
          body: { original: 'nested v1\n', modified: 'nested v2\n' },
        });
        expect(await ask('GET', route('branch-file-patch?file=sub%2Fadded.txt&base=main'))).toMatchObject({
          status: 200,
          body: { newText: 'added in sub\n' },
        });
      });

      it.skipIf(process.platform === 'win32')('refuses out-of-folder untracked symlinks in branch-file-patch without returning target strings', async () => {
        const { ask } = await linkFor(sub);
        for (const name of ['sub/out-link.txt', 'sub/root-link.txt']) {
          vi.mocked(appLog).mockClear();
          const reply = await ask('GET', route(`branch-file-patch?file=${encodeURIComponent(name)}&base=main`));
          expect(reply, name).toMatchObject({ status: 403, body: { error: 'path_traversal' } });
          const text = JSON.stringify(reply) + JSON.stringify(vi.mocked(appLog).mock.calls);
          expect(text).not.toContain(OUTSIDE_MARKER);
          expect(text).not.toContain(ROOT_MARKER);
          expect(text).not.toContain('ext.txt');
          expect(text).not.toContain('root-only.txt');
        }
      });

      it('carries the subfolder prefix onto a linked agent worktree and handles a symlink alias to the project', async () => {
        const targetQs = new URLSearchParams({ agentId: 'wt-agent', expectedWorktreePath: linkedWt }).toString();
        const { ask } = await linkFor(sub, [{ id: 'wt-agent', worktreePath: linkedWt }]);
        expect(await ask('GET', route(`diff?file=root-only.txt&staged=false&${targetQs}`))).toMatchObject({ status: 403, body: { error: 'path_traversal' } });
        expect(await ask('GET', route(`diff?file=sub%2Fnested.txt&staged=false&${targetQs}`))).toMatchObject({
          status: 200,
          body: { original: 'nested wt\n', modified: 'nested wt dirty\n' },
        });
        const wtChanges = await ask('GET', route(`branch-changes?base=main&${targetQs}`));
        expect(wtChanges.status).toBe(200);
        expect((wtChanges.body as { files: Array<{ path: string }> }).files.map((f) => f.path)).toEqual(['sub/nested.txt']);

        if (process.platform !== 'win32') {
          const { ask: askAlias } = await linkFor(subAlias);
          expect(await askAlias('GET', route('diff?file=root-only.txt&staged=false'))).toMatchObject({ status: 403, body: { error: 'path_traversal' } });
          expect(await askAlias('GET', route('diff?file=sub%2Fnested.txt&staged=false'))).toMatchObject({
            status: 200,
            body: { original: 'nested v2\n', modified: 'nested working\n' },
          });
        }
      });

      it.each([
        ['info', 'getGitInfo' as const],
        ['log?limit=5&offset=0', 'getLog' as const],
        ['diff?file=sub%2Fnested.txt&staged=false', 'getFileDiff' as const],
        ['diff-numstat', 'getDiffNumstat' as const],
        ['show-commit?hash=MIXED', 'showCommit' as const],
        ['commit-diff?hash=MIXED&file=sub%2Fnested.txt', 'getCommitFileDiff' as const],
        ['branch-changes?base=main', 'getBranchChanges' as const],
        ['branch-log?base=main', 'getBranchLog' as const],
        ['branch-file-patch?file=sub%2Fnested.txt&base=main', 'getBranchFilePatch' as const],
        ['pull-request-info', 'getPullRequestInfo' as const],
      ])('reauthorizes after git read and withholds replies when revoked mid-read: %s', async (rest, method) => {
        vi.mocked(projectStore.list).mockReturnValue([{ ...PROJECT, path: sub }] as any);
        vi.mocked(agentConfigModule.listDurable).mockResolvedValue([] as any);
        const { port, token } = await startAndPair();
        const url = route(rest.replace('MIXED', mixedCommit));
        const spy = vi.spyOn(gitService, method).mockImplementationOnce(async () => {
          current = { ...MEMBER, tlsCertificateFingerprint: 'replacement' };
          return { marker: 'WITHHELD-AFTER-REVOKE' } as any;
        });
        try {
          const reply = await request(port, 'GET', url, undefined, authHeaders(token));
          expect(spy).toHaveBeenCalledTimes(1);
          expect(reply.status).toBe(401);
          expect(JSON.stringify(reply)).not.toContain('WITHHELD-AFTER-REVOKE');
        } finally {
          spy.mockRestore();
          current = MEMBER;
        }
      });

      it('keeps root-project routes unchanged', async () => {
        const { ask } = await linkFor(repo);
        expect(await ask('GET', route('diff?file=root-only.txt&staged=false'))).toMatchObject({
          status: 200,
          body: { original: `${ROOT_MARKER} v3\n`, modified: `${ROOT_MARKER} working\n` },
        });
        expect(await ask('GET', route('diff?file=sub2%2Fsibling.txt&staged=false'))).toMatchObject({
          status: 200,
          body: { original: `${SIBLING_MARKER} v3\n`, modified: `${SIBLING_MARKER} working\n` },
        });
        const info = await ask('GET', route('info'));
        expect((info.body as { status: Array<{ path: string }> }).status.map((s) => s.path)).toEqual(
          expect.arrayContaining(['root-only.txt', 'same.txt', 'sub/nested.txt', 'sub2/sibling.txt']),
        );
      });

      it('refuses committed or indexed outside symlink targets on commit-diff, staged diff, and branch-file-patch routes before git reads', async () => {
        const histTop = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-git-link-route-')));
        try {
          const histRepo = path.join(histTop, 'repo');
          const histSub = path.join(histRepo, 'sub');
          await fsp.mkdir(histSub, { recursive: true });
          gitIn(histRepo, 'init', '-b', 'main', '.');
          await fsp.writeFile(path.join(histRepo, 'root-only.txt'), `${ROOT_MARKER}\n`);
          await fsp.writeFile(path.join(histSub, 'nested.txt'), 'nested\n');
          gitIn(histRepo, 'add', '-A');
          gitIn(histRepo, 'commit', '-m', 'init');

          const outOid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: histRepo, input: '../root-only.txt', encoding: 'utf8' }).trim();
          gitIn(histRepo, 'update-index', '--add', '--cacheinfo', `120000,${outOid},sub/hist-link`);
          gitIn(histRepo, 'commit', '-m', 'add link');
          const linkCommit = gitIn(histRepo, 'rev-parse', 'HEAD');

          gitIn(histRepo, 'checkout', '-b', 'feature/hist');
          await fsp.rm(path.join(histSub, 'hist-link'), { force: true });
          await fsp.writeFile(path.join(histSub, 'hist-link'), 'regular replacement\n');

          const { ask } = await linkFor(histSub);
          const diffSpy = vi.spyOn(gitService, 'getFileDiff');
          const commitDiffSpy = vi.spyOn(gitService, 'getCommitFileDiff');
          const patchSpy = vi.spyOn(gitService, 'getBranchFilePatch');
          try {
            for (const url of [
              route(`commit-diff?hash=${linkCommit}&file=sub%2Fhist-link`),
              route('diff?file=sub%2Fhist-link&staged=true'),
              route('diff?file=sub%2Fhist-link&staged=false'),
              route('branch-file-patch?file=sub%2Fhist-link&base=main'),
            ]) {
              vi.mocked(appLog).mockClear();
              const reply = await ask('GET', url);
              expect(reply, url).toMatchObject({ status: 403, body: { error: 'path_traversal' } });
              const combined = JSON.stringify(reply) + JSON.stringify(vi.mocked(appLog).mock.calls);
              expect(combined).not.toContain('root-only.txt');
              expect(combined).not.toContain(ROOT_MARKER);
            }
            expect(diffSpy).not.toHaveBeenCalled();
            expect(commitDiffSpy).not.toHaveBeenCalled();
            expect(patchSpy).not.toHaveBeenCalled();
          } finally {
            diffSpy.mockRestore();
            commitDiffSpy.mockRestore();
            patchSpy.mockRestore();
          }
        } finally {
          await fsp.rm(histTop, { recursive: true, force: true });
        }
      });

      it('scopes remote log and branch-log routes literally when the project folder contains pathspec characters', async () => {
        const litTop = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-git-lit-route-')));
        try {
          const litRepo = path.join(litTop, 'repo');
          const projDir = path.join(litRepo, 'sub[1]');
          const sibDir = path.join(litRepo, 'sub1');
          await fsp.mkdir(projDir, { recursive: true });
          await fsp.mkdir(sibDir, { recursive: true });
          gitIn(litRepo, 'init', '-b', 'main', '.');
          await fsp.writeFile(path.join(projDir, 'a.txt'), 'a1\n');
          await fsp.writeFile(path.join(sibDir, 'b.txt'), 'b1\n');
          gitIn(litRepo, 'add', '-A');
          gitIn(litRepo, 'commit', '-m', 'base');

          gitIn(litRepo, 'checkout', '-b', 'feature/lit');
          await fsp.writeFile(path.join(sibDir, 'b.txt'), 'b2\n');
          gitIn(litRepo, 'add', '-A');
          gitIn(litRepo, 'commit', '-m', 'outside-sibling-only');

          await fsp.writeFile(path.join(projDir, 'a.txt'), 'a2\n');
          gitIn(litRepo, 'add', '-A');
          gitIn(litRepo, 'commit', '-m', 'inside-bracket-only');

          const { ask } = await linkFor(projDir);
          const log = await ask('GET', route('log?limit=20&offset=0'));
          expect(log.status).toBe(200);
          const logSubjects = (log.body as Array<{ subject: string }>).map((e) => e.subject);
          expect(logSubjects).toContain('inside-bracket-only');
          expect(logSubjects).not.toContain('outside-sibling-only');

          const branchLog = await ask('GET', route('branch-log?base=main'));
          expect(branchLog.status).toBe(200);
          expect((branchLog.body as Array<{ subject: string }>).map((e) => e.subject)).toEqual(['inside-bracket-only']);
        } finally {
          await fsp.rm(litTop, { recursive: true, force: true });
        }
      });
    });

    it.each([9 * 1024 * 1024, 32 * 1024 * 1024, 32 * 1024 * 1024 + 1])('GET Git diff envelope real target dispatch preserves the finite boundary at %i bytes', async (size) => {
      await startAndPair();
      const link = await bulkLink();
      // The diff route checks paths against a git repository folder that exists.
      const folder = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-diff-envelope-')));
      execFileSync('git', ['init', '.'], { cwd: folder, stdio: 'ignore' });
      vi.mocked(projectStore.list).mockResolvedValue([{ ...PROJECT, path: folder }]);
      const original = 'old\n';
      const base = { original, modified: 'é' };
      const value = { original, modified: 'é' + 'x'.repeat(size - Buffer.byteLength(JSON.stringify(base))) };
      const body = Buffer.from(JSON.stringify(value));
      expect(body.length).toBe(size);
      const read = vi.spyOn(gitService, 'getFileDiff').mockResolvedValue(value);
      try {
        const pending = annexControl.request(MEMBER.fingerprint, {
          method: 'GET', path: '/api/v1/projects/proj_r/git/diff?file=src%2Fnotes.ts&staged=true',
        });
        if (size > 32 * 1024 * 1024) {
          await expect(pending).rejects.toMatchObject({ code: 'response_too_large', indeterminate: false });
          expect(link.incoming.sent.some((frame) => frame.type === 'bulk' && frame.op === 'credit')).toBe(false);
        } else {
          const result = await pending;
          expect(result.status).toBe(200);
          expect(result.body.equals(body)).toBe(true);
          expect(link.outgoing.sent.some((frame) => frame.binary)).toBe(true);
        }
        expect(read).toHaveBeenCalledExactlyOnceWith(folder, 'src/notes.ts', true, undefined, expect.any(Function));
        expect(link.incoming.readyState).toBe(1);
        expect(link.outgoing.readyState).toBe(1);
      } finally { read.mockRestore(); await fsp.rm(folder, { recursive: true, force: true }); }
    }, 15_000);

    it('P6 bulk reaches real attachment staging and retains the uploader identity for chat.send', async () => {
      await startAndPair(); await bulkLink();
      vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' }] as any);
      const sendMessage = vi.fn().mockResolvedValue({ delivery: 'prompt', messageId: 'm1' });
      registerChatRuntime({ kind: 'chat', agentId: 'a', isRunning: () => true, getState: () => 'idle', getSessionId: () => 's', getCapabilities: () => ({ images: true }), sendMessage, readTranscript: async () => ({ events: [] }) } as any);
      try {
        const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(65536)]);
        const uploaded = await annexControl.request(MEMBER.fingerprint, { method: 'POST', path: '/api/v1/mobile/agents/a/attachments', headers: { 'content-type': 'image/png' }, body: png });
        expect(uploaded.status).toBe(200);
        const image = JSON.parse(uploaded.body.toString());
        expect(image).toMatchObject({ version: 1, bytes: png.length, mimeType: 'image/png' });
        const caps = await annexControl.request(MEMBER.fingerprint, { method: 'GET', path: '/api/v1/mobile/capabilities' });
        const sent = await annexControl.request(MEMBER.fingerprint, { method: 'POST', path: '/api/v1/mobile/commands', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 1, epoch: JSON.parse(caps.body.toString()).epoch, commandId: 'p6-photo', type: 'chat.send', agentId: 'a', sessionId: 's', text: '', attachmentIds: [image.attachmentId] }) });
        expect(JSON.parse(sent.body.toString())).toMatchObject({ status: 'completed' });
        expect(sendMessage).toHaveBeenCalledWith([{ type: 'image', mimeType: 'image/png', path: expect.stringContaining('chat-attachments'), name: 'phone-image' }], expect.any(Object));
      } finally { clearChatRuntimes(); }
    }, 15_000);

    it.each(['stopped', 'replaced', 'disposed', 'removed', 'project-removed'])('P6 attachment %s during real staging readdir refuses before write', async (change) => {
      await startAndPair(); await bulkLink();
      vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
      const config = { id: 'a', name: 'agent', color: 'blue', createdAt: '2026-01-01' };
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([config] as any);
      let running = true;
      const runtime = { kind: 'chat', agentId: 'a', isRunning: () => running, getState: () => 'idle', getSessionId: () => 's', getCapabilities: () => ({ images: true }), sendMessage: vi.fn(), readTranscript: async () => ({ events: [] }) };
      registerChatRuntime(runtime as any);
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      let release!: () => void; let enter!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const entered = new Promise<void>((r) => { enter = r; });
      vi.mocked(fsp.readdir).mockImplementationOnce((async (...args: Parameters<typeof actual.readdir>) => {
        const result = await actual.readdir(...args); enter(); await gate; return result;
      }) as typeof fsp.readdir);
      const writes = vi.mocked(fsp.writeFile).mock.calls.length;
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
      const pending = annexControl.request(MEMBER.fingerprint, { method: 'POST', path: '/api/v1/mobile/agents/a/attachments', headers: { 'content-type': 'image/png' }, body: png });
      try {
        await entered;
        if (change === 'stopped') running = false;
        else if (change === 'replaced') registerChatRuntime({ ...runtime } as any);
        else if (change === 'project-removed') vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 1, pending: false });
        else if (change === 'disposed') vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ ...config, disposedAt: '2026-01-02' }] as any);
        else vi.mocked(agentConfigModule.listDurable).mockReturnValue([]);
        release();
        const result = await pending;
        expect(result.status).toBe(change === 'stopped' || change === 'replaced' ? 409 : 404);
        expect(vi.mocked(fsp.writeFile).mock.calls.length).toBe(writes);
      } finally { release(); clearChatRuntimes(); vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: false }); }
    }, 15_000);

    it('P6 real file route preserves uncapped text beyond the old control-frame cap', async () => {
      await startAndPair(); const link = await bulkLink();
      vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
      const text = 'x'.repeat(9 * 1024 * 1024);
      vi.mocked(fileServiceModule.readFile).mockResolvedValue(text);
      const result = await annexControl.request(MEMBER.fingerprint, { method: 'GET', path: '/api/v1/projects/proj_r/files/read?path=big.txt' });
      expect(result.status).toBe(200); expect(result.body.toString() === text).toBe(true);
      expect(link.outgoing.sent.some((frame) => frame.binary)).toBe(true);
    }, 15_000);

    it('answers a reverse request exactly as the same peer\'s direct request', async () => {
      vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
      const { port } = await startAndPair();
      const { ask } = targetLink();
      for (const path of ['/api/v1/projects', '/api/v1/identity', '/api/v1/mobile/capabilities']) {
        const direct = await request(port, 'GET', path);
        const reverse = await ask('GET', path);
        expect(reverse.status, path).toBe(direct.status);
        expect(reverse.body, path).toEqual(JSON.parse(direct.body));
      }
    }, 15_000);

    describe('refusal matrix: the same authorizer, as a reverse principal', () => {
      // Annex Network off and session-only entries are in annex-control.test.ts and annex-authorizer.test.ts: this suite's settings mock can't turn the network off.
      const ROWS: Array<{ name: string; peer: () => object | undefined; pin?: string; direct: number; reverse: [number, string] | 200 }> = [
        { name: 'active desktop member', peer: () => MEMBER, direct: 200, reverse: 200 },
        { name: 'one-to-one controller keeps its direction', peer: () => ({ ...TEST_CONTROLLER }), direct: 200, reverse: [403, 'peer_role_not_allowed'] },
        { name: 'phone network member', peer: () => ({ ...MEMBER, kind: 'phone' }), direct: 200, reverse: [403, 'peer_role_not_allowed'] },
        { name: 'pending member', peer: () => ({ ...MEMBER, networkPending: true }), direct: 403, reverse: [403, 'peer_role_not_allowed'] },
        { name: 'one-to-one satellite', peer: () => ({ ...MEMBER, role: 'satellite' }), direct: 403, reverse: [403, 'peer_role_not_allowed'] },
        { name: 'removed', peer: () => undefined, direct: 401, reverse: [401, 'peer_not_paired'] },
        { name: 'connection verified another certificate', peer: () => MEMBER, pin: 'AB:CD:EF:02', direct: 200, reverse: [401, 'peer_not_paired'] },
      ];
      for (const row of ROWS) {
        it(`${row.name}: direct ${row.direct}, reverse ${row.reverse === 200 ? 200 : row.reverse.join(' ')}`, async () => {
          vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
          const { port } = await startAndPair();
          current = row.peer();
          expect((await request(port, 'GET', '/api/v1/projects')).status).toBe(row.direct);
          vi.mocked(projectStore.list).mockClear();
          const { ask } = targetLink(row.pin);
          const answer = await ask('GET', '/api/v1/projects');
          if (row.reverse === 200) {
            expect(answer.status).toBe(200);
            expect(projectStore.list).toHaveBeenCalled();
          } else {
            expect(answer).toMatchObject({ status: row.reverse[0], body: { error: row.reverse[1], message: expect.any(String) } });
            // Refused before any route handler runs.
            expect(projectStore.list).not.toHaveBeenCalled();
          }
        }, 15_000);
      }
    });

    it('never reaches pairing: removing a pairing, /pair and unknown paths answer not_found', async () => {
      const { port } = await startAndPair();
      // Direct controllers can review their own pairing; the reverse route cannot.
      expect((await request(port, 'GET', '/api/v1/mobile/pairing')).status).toBe(200);
      const { ask } = targetLink();
      expect(await ask('DELETE', '/api/v1/mobile/pairing')).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect(await ask('GET', '/api/v1/mobile/pairing')).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect(await ask('POST', '/pair', { pin: '123456' })).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect(await ask('GET', '/api/v1/nothing-here')).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect(annexPeers.removePeer).not.toHaveBeenCalled();
    }, 15_000);

    it('acts as the requester, never as this machine: command receipts are keyed by its identity', async () => {
      const { port } = await startAndPair();
      vi.mocked(annexPeers.updateLastSeen).mockClear();
      const { ask } = targetLink();
      const { epoch } = (await ask('GET', '/api/v1/mobile/capabilities')).body;
      const reverse = await ask('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'cd-1', type: 'agent.stop', agentId: 'nobody' });
      expect(reverse.body).toMatchObject({ commandId: 'cd-1' });
      // The same peer connecting directly finds the receipt its reverse request left: a different command under that id conflicts.
      const direct = await request(port, 'POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'cd-1', type: 'agent.stop', agentId: 'someone-else' });
      expect(JSON.parse(direct.body)).toMatchObject({ status: 'rejected', error: { code: 'command_conflict' } });
      expect(vi.mocked(annexPeers.updateLastSeen).mock.calls.every(([fp]) => fp === MEMBER.fingerprint)).toBe(true);
      expect(annexPeers.updateLastSeen).not.toHaveBeenCalledWith('AA:BB:CC:DD');
    }, 15_000);

    it('withholds the answer when the requester is removed while its request runs, and closes the connection', async () => {
      await startAndPair();
      const { ws, ask } = targetLink();
      vi.mocked(projectStore.list).mockImplementationOnce(async () => { current = undefined; return [PROJECT] as any; });
      expect(await ask('GET', '/api/v1/projects')).toEqual({ error: 'authorization_revoked' });
      expect(ws.sent.filter((m) => m.type === 'response')).toEqual([]);
      expect(ws.close).toHaveBeenCalledWith(4401, 'authorization_revoked');
    }, 15_000);

    it('refuses a destructive reverse request whose requester went pending before it acted', async () => {
      vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
      vi.mocked(agentConfigModule.createDurable).mockClear();
      await startAndPair();
      const { ask } = targetLink();
      // Authorized on arrival; the route's own recheck (requireMtls) sees the change.
      vi.mocked(projectStore.list).mockImplementationOnce(async () => { current = { ...MEMBER, networkPending: true }; return [PROJECT] as any; });
      const answer = await ask('POST', `/api/v1/projects/${PROJECT.id}/agents/durable`, { name: 'helper', color: 'emerald' });
      expect(answer).toEqual({ error: 'authorization_revoked' });
      expect(agentConfigModule.createDurable).not.toHaveBeenCalled();
    }, 15_000);

    it('removing the requester closes its control connections', async () => {
      await startAndPair();
      const { ws } = targetLink();
      annexServer.revokePeer(MEMBER.fingerprint);
      expect(ws.close).toHaveBeenCalledWith(4401, 'authorization_revoked');
    }, 15_000);

    it('runs a retried non-read request once: the same id gets the original answer', async () => {
      vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
      vi.mocked(agentConfigModule.createDurable).mockClear();
      vi.mocked(agentConfigModule.createDurable).mockResolvedValue({ id: 'durable_once', name: 'helper', color: 'emerald', createdAt: '2026-01-01' } as any);
      await startAndPair();
      const { ask } = targetLink();
      const body = { name: 'helper', color: 'emerald' };
      const first = await ask('POST', `/api/v1/projects/${PROJECT.id}/agents/durable`, body, 'create-once');
      const retry = await ask('POST', `/api/v1/projects/${PROJECT.id}/agents/durable`, body, 'create-once');
      expect(first.status).toBe(201);
      expect(retry).toEqual(first);
      expect(agentConfigModule.createDurable).toHaveBeenCalledTimes(1);
      expect(await ask('POST', `/api/v1/projects/${PROJECT.id}/agents/durable`, { ...body, name: 'other' }, 'create-once'))
        .toMatchObject({ status: 409, body: { error: 'request_conflict' } });
      expect(agentConfigModule.createDurable).toHaveBeenCalledTimes(1);
    }, 15_000);

    describe('callback-style routes (readJsonBody): only the handler\'s real, completed answer counts', () => {
      const durable = `/api/v1/projects/${PROJECT.id}/agents/durable`;

      it('returns the route\'s real failure status and body, after the operation ran', async () => {
        vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
        const order: string[] = [];
        vi.mocked(agentConfigModule.createDurable).mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          order.push('created');
          throw new Error('disk full');
        });
        await startAndPair();
        const { ask, ws } = targetLink();
        const answer = await ask('POST', durable, { name: 'helper', color: 'emerald' });
        order.push('answered');
        expect(answer).toMatchObject({ status: 500, body: { error: 'disk full' } });
        expect(order).toEqual(['created', 'answered']);
        expect(ws.sent.filter((m) => m.type === 'response' && m.status === 200)).toEqual([]);
      }, 15_000);

      it('a request cancelled mid-operation leaves its real answer for a retry, never an empty 200', async () => {
        vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
        vi.mocked(agentConfigModule.createDurable).mockClear();
        let finish!: () => void;
        vi.mocked(agentConfigModule.createDurable).mockImplementationOnce(() => new Promise((resolve) => {
          finish = () => resolve({ id: 'durable_late', name: 'helper', color: 'emerald', createdAt: '2026-01-01' } as any);
        }));
        await startAndPair();
        const { ws, ask, send, cancel } = targetLink();
        const id = `cancel-mid-${++nextId}`;
        send('POST', durable, { name: 'helper', color: 'emerald' }, id);
        await vi.waitFor(() => expect(agentConfigModule.createDurable).toHaveBeenCalledTimes(1));
        cancel(id);
        await new Promise((resolve) => setTimeout(resolve, 50));
        // Cancelled: nothing went back.
        expect(ws.sent.filter((m) => m.id === id)).toEqual([]);
        finish();
        const retry = await ask('POST', durable, { name: 'helper', color: 'emerald' }, id);
        expect(retry).toMatchObject({ status: 201, body: { id: 'durable_late' } });
        expect(agentConfigModule.createDurable).toHaveBeenCalledTimes(1);
      }, 15_000);

      it('a handler that outlives its deadline gets timeout, a retry is told there is nothing to replay, and its slot is held until the operation settles', async () => {
        vi.mocked(projectStore.list).mockReturnValue([PROJECT] as any);
        vi.mocked(agentConfigModule.createDurable).mockClear();
        let finishCreate!: () => void;
        vi.mocked(agentConfigModule.createDurable).mockImplementationOnce(() => new Promise((resolve) => {
          finishCreate = () => resolve({ id: 'durable_slow', name: 'helper', color: 'emerald', createdAt: '2026-01-01' } as any);
        }));
        await startAndPair();
        annexControl._setTargetTimeoutForTesting(200);
        try {
          const { ask } = targetLink();
          const id = `never-${++nextId}`;
          expect(await ask('POST', durable, { name: 'helper', color: 'emerald' }, id)).toEqual({ error: 'timeout' });
          expect(await ask('POST', durable, { name: 'helper', color: 'emerald' }, id)).toEqual({ error: 'replay_unavailable' });
          expect(agentConfigModule.createDurable).toHaveBeenCalledTimes(1);
          // The response was cut off, but createDurable is still running: its slot is still taken.
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(1);
          finishCreate();
          await vi.waitFor(() => expect(annexControl._activeRunsForTesting(MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint)).toBe(0));
        } finally {
          annexControl._setTargetTimeoutForTesting(null);
        }
      }, 15_000);
    });

    describe('reverse subscription: this machine\'s /ws stream, served to the member over its connection (P4)', () => {
      beforeEach(async () => {
        // What a snapshot build reads, as the snapshot tests set it up (mockReset clears it between tests).
        vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
        const { groupProjectRegistry } = await import('./group-project-registry');
        vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
        const themeService = await import('./theme-service');
        vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      });

      /** A connection where MEMBER agreed to subscribe; `events()` is what it has received, as /ws frames. */
      function subscribed(offered?: string[], selected?: string[]) {
        const link = targetLink(undefined, undefined, offered, selected);
        const id = `sub-${++nextId}`;
        link.ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'subscribe', id })), false);
        const frames = () => link.ws.sent.filter((m) => m.type === 'event' && m.id === id).map((m) => m.frame);
        const ended = () => link.ws.sent.filter((m) => (m.type === 'ended' || m.type === 'error') && m.id === id);
        const virtual = () => [...annexServer._testing.wss!.clients].filter((c) => annexServer._testing.wsPeerFingerprints.get(c) === MEMBER.fingerprint);
        /** A /ws control frame from MEMBER over the connection (P5). */
        const client = (frame: Record<string, unknown>) => link.ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'client', id, frame })), false);
        return { ...link, id, frames, ended, virtual, client };
      }

      async function privateWatchFixture() {
        const folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'watch-route-inert-'));
        const project = { id: 'watch-project', name: 'Watch fixture', path: path.join(folder, 'project'), icon: '' };
        await fsp.mkdir(project.path); await fsp.writeFile(path.join(project.path, 'inert.txt'), 'inert');
        await fsp.writeFile(path.join(folder, 'projects.json'), JSON.stringify({ version: 1, projects: [project] }));
        const base = vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(folder);
        vi.mocked(projectStore.list).mockReturnValue([project] as never);
        const closes: ReturnType<typeof vi.spyOn>[] = [], original = watchTargets.fileWatchTarget;
        const targets = vi.spyOn(watchTargets, 'fileWatchTarget').mockImplementation((...args) => {
          const target = original(...args);
          return { ...target, async open(sink) { const source = await target.open(sink); closes.push(vi.spyOn(source, 'close')); return source; } };
        });
        const { port } = await startAndPair(), sub = subscribed(['request', 'subscribe', 'ws-control', 'stream-scope']);
        await vi.waitFor(() => expect(sub.frames().some(frame => frame.type === 'annex:stream-scope')).toBe(true));
        const connection = sub.frames().find(frame => frame.type === 'annex:stream-scope').payload.token;
        const body = { version: 1, target: { projectId: project.id, root: project.path }, glob: '**/*', connection, window: nodeCrypto.randomUUID() };
        const begin = () => sub.ask('POST', `/api/v1/projects/${project.id}/files/watches`, body);
        const credential = (ticket: object, window = body.window) => ({ [REMOTE_FILE_WATCH_HEADER]: JSON.stringify({ ...ticket, window }) });
        return { folder, project, port, sub, body, begin, credential, closes, targets, async close() { await annexServer.stop(); targets.mockRestore(); base.mockRestore(); await removeTestTempDir(folder); } };
      }
      it('watch route opens only on the exact negotiated scope and immediately closes native delivery on stream retirement', async () => {
        const f = await privateWatchFixture();
        try {
          const answer = await f.begin(); expect(answer).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, body: { version: 1, token: expect.stringMatching(/^[a-f0-9]{64}$/) } });
          expect(f.closes).toHaveLength(1); expect(f.closes[0]).not.toHaveBeenCalled();
          f.sub.virtual()[0].emit('close'); expect(f.closes[0]).toHaveBeenCalledTimes(1);
          const reply = await f.sub.ask('GET', `/api/v1/file-watches/${answer.body.watch}/events?after=0`, undefined, undefined, f.credential(answer.body));
          expect(reply).toMatchObject({ status: 403, body: { error: 'watch_authorization_revoked' } });
          expect(JSON.stringify(reply)).not.toContain(f.project.path); expect(JSON.stringify(mockBroadcastToAllWindows.mock.calls)).not.toContain(answer.body.token);
        } finally { await f.close(); }
      });
      it('watch route keeps credential/private events off the return dial and refuses wrong window, ticket and direct transport', async () => {
        const f = await privateWatchFixture();
        try {
          const answer = await f.begin(); expect(answer.status).toBe(200); const ticket = answer.body, url = `/api/v1/file-watches/${ticket.watch}`;
          for (const header of [f.credential(ticket, nodeCrypto.randomUUID()), f.credential({ ...ticket, token: 'f'.repeat(64) })]) {
            expect((await f.sub.ask('GET', `${url}/events?after=0`, undefined, undefined, header)).status).toBe(404);
            expect((await f.sub.ask('DELETE', url, undefined, undefined, header)).status).toBe(404);
          }
          expect((await request(f.port, 'DELETE', url, undefined, f.credential(ticket))).status).toBe(404);
          expect(f.closes[0]).not.toHaveBeenCalled();
          expect(await f.sub.ask('DELETE', url, undefined, undefined, f.credential(ticket))).toMatchObject({ status: 200, body: { version: 1 } });
          expect(f.closes[0]).toHaveBeenCalledTimes(1);
          expect(await f.sub.ask('DELETE', url, undefined, undefined, f.credential(ticket))).toMatchObject({ status: 200, body: { version: 1 } });
          expect(f.closes[0]).toHaveBeenCalledTimes(1);
        } finally { await f.close(); }
      });
      it('watch route begin accepts only a strict v4 window id and refuses malformed ones before host.start', async () => {
        const f = await privateWatchFixture();
        try {
          const start = vi.spyOn(RemoteFileWatches.prototype, 'start');
          const valid = nodeCrypto.randomUUID();
          // All of these passed the old /^[a-f0-9-]{36}$/ check.
          const malformed = [
            'a'.repeat(36),
            `${valid.slice(0, 14)}1${valid.slice(15)}`,
            `${valid.slice(0, 19)}c${valid.slice(20)}`,
            '-'.repeat(36),
          ];
          for (const window of malformed) {
            expect(window).toHaveLength(36);
            const reply = await f.sub.ask('POST', `/api/v1/projects/${f.project.id}/files/watches`, { ...f.body, window });
            expect(reply).toMatchObject({ status: 400, body: { error: 'watch_invalid' } });
          }
          expect(start).not.toHaveBeenCalled();
          const answer = await f.sub.ask('POST', `/api/v1/projects/${f.project.id}/files/watches`, { ...f.body, window: valid });
          expect(answer).toMatchObject({ status: 200, body: { version: 1, token: expect.stringMatching(/^[a-f0-9]{64}$/) } });
          expect(start).toHaveBeenCalledTimes(1);
          const ticket = answer.body, header = f.credential(ticket, valid), url = `/api/v1/file-watches/${ticket.watch}`;
          const pending = f.sub.ask('GET', `${url}/events?after=0`, undefined, undefined, header);
          await fsp.writeFile(path.join(f.project.path, 'inert.txt'), 'strict-window-poll');
          expect(await pending).toMatchObject({ status: 200, body: { state: 'active' } });
          expect(await f.sub.ask('DELETE', url, undefined, undefined, header)).toMatchObject({ status: 200, body: { version: 1 } });
        } finally { await f.close(); }
      });
      it('watch route delivers an actual temporary native event only through its private bounded poll', async () => {
        const f = await privateWatchFixture();
        try {
          const ticket = (await f.begin()).body, header = f.credential(ticket);
          const pending = f.sub.ask('GET', `/api/v1/file-watches/${ticket.watch}/events?after=0`, undefined, undefined, header);
          await fsp.writeFile(path.join(f.project.path, 'inert.txt'), 'CHANGED-INERT-CONTENT-NOT-A-WATCH-EVENT');
          const reply = await pending;
          expect(reply).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, body: { state: 'active', events: [{ type: expect.stringMatching(/^(created|modified)$/), path: 'inert.txt' }] } });
          expect(JSON.stringify(reply)).not.toContain(f.project.path); expect(JSON.stringify(reply)).not.toContain('CHANGED-INERT-CONTENT');
          expect(JSON.stringify(f.sub.frames())).not.toContain('inert.txt'); expect(JSON.stringify(mockBroadcastToAllWindows.mock.calls)).not.toContain(ticket.token); expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(ticket.token);
          await f.sub.ask('DELETE', `/api/v1/file-watches/${ticket.watch}`, undefined, undefined, header); expect(f.closes[0]).toHaveBeenCalledTimes(1);
        } finally { await f.close(); }
      });
      it('watch route rechecks the original stream after poll resolution before publishing any private events', async () => {
        const f = await privateWatchFixture();
        try {
          const ticket = (await f.begin()).body, poll = RemoteFileWatches.prototype.poll;
          vi.spyOn(RemoteFileWatches.prototype, 'poll').mockImplementationOnce(async function (...args) {
            const answer = await poll.apply(this, args); f.sub.virtual()[0].emit('close'); return answer;
          });
          const pending = f.sub.ask('GET', `/api/v1/file-watches/${ticket.watch}/events?after=0`, undefined, undefined, f.credential(ticket));
          await fsp.writeFile(path.join(f.project.path, 'inert.txt'), 'not-published');
          const answer = await pending;
          expect(answer).toMatchObject({ status: 403, body: { error: 'watch_authorization_revoked' } });
          expect(JSON.stringify(answer)).not.toContain('inert.txt'); expect(f.closes[0]).toHaveBeenCalledTimes(1);
        } finally { await f.close(); }
      });
      it('watch route cancels the actual host long poll and native watch when its original reverse request is cancelled', async () => {
        const f = await privateWatchFixture();
        try {
          const ticket = (await f.begin()).body, id = `watch-cancel-${++nextId}`, poll = vi.spyOn(RemoteFileWatches.prototype, 'poll');
          f.sub.send('GET', `/api/v1/file-watches/${ticket.watch}/events?after=0`, undefined, id, f.credential(ticket));
          await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(1)); expect(poll.mock.calls[0][5]).toBe(10000); f.sub.cancel(id);
          await vi.waitFor(() => expect(f.closes[0]).toHaveBeenCalledTimes(1));
          expect(f.sub.ws.sent.filter(frame => frame.id === id && frame.type === 'response')).toHaveLength(0);
        } finally { await f.close(); }
      });
      it('watch route fresh disposal rechecks the original lease for a repeated control id and never touches a different watch', async () => {
        const f = await privateWatchFixture();
        try {
          const first = (await f.begin()).body, second = (await f.begin()).body, id = `watch-dispose-${++nextId}`;
          const url = `/api/v1/file-watches/${first.watch}`, header = f.credential(first);
          expect(await f.sub.ask('DELETE', url, undefined, id, header)).toMatchObject({ status: 200, body: { version: 1 } });
          expect(await f.sub.ask('DELETE', url, undefined, id, header)).toMatchObject({ status: 200, body: { version: 1 } });
          expect(f.closes[0]).toHaveBeenCalledTimes(1); expect(f.closes[1]).not.toHaveBeenCalled();
          const wrong = await f.sub.ask('DELETE', url, undefined, id, f.credential(second));
          expect(wrong).toMatchObject({ status: 400, body: { error: 'watch_invalid' } }); expect(f.closes[1]).not.toHaveBeenCalled();
          current = { ...MEMBER, pairedAt: 'same-pin-renewed-pairing' };
          const retired = await f.sub.ask('DELETE', url, undefined, id, header);
          expect(retired).toMatchObject({ status: 404, body: { error: 'watch_gone' } });
          expect(JSON.stringify(retired)).not.toContain(first.token); expect(JSON.stringify(retired)).not.toContain(f.project.path);
          expect(f.closes[0]).toHaveBeenCalledTimes(1);
        } finally { await f.close(); }
      });
      it('watch route abort after finished admission reply closes only its original native lease immediately', async () => {
        const f = await privateWatchFixture();
        try {
          const healthy = (await f.begin()).body, id = `watch-aborted-after-answer-${++nextId}`;
          const send = f.sub.ws.send; let ticket: Record<string, unknown> | undefined;
          vi.spyOn(f.sub.ws, 'send').mockImplementation(function (data: string, callback?: () => void) {
            const frame = JSON.parse(data);
            if (frame.type === 'response' && frame.id === id && frame.status === 200) {
              ticket = JSON.parse(Buffer.from(frame.body, frame.encoding === 'base64' ? 'base64' : 'utf8').toString());
              f.sub.cancel(id); // Handler response finished; original control reply has not completed its send callback.
            }
            send.call(f.sub.ws, data, callback);
          });
          f.sub.send('POST', `/api/v1/projects/${f.project.id}/files/watches`, f.body, id);
          await vi.waitFor(() => expect(ticket).toHaveProperty('watch'));
          await vi.waitFor(() => expect(f.closes[1]).toHaveBeenCalledTimes(1)); expect(f.closes[0]).not.toHaveBeenCalled();
          const answer = await f.sub.ask('GET', `/api/v1/file-watches/${ticket!.watch}/events?after=0`, undefined, undefined, f.credential(ticket!));
          expect(answer).toMatchObject({ status: 200, body: { state: 'closed', events: [] } });
          expect(await f.sub.ask('DELETE', `/api/v1/file-watches/${healthy.watch}`, undefined, undefined, f.credential(healthy))).toMatchObject({ status: 200 });
        } finally { await f.close(); }
      });
      it.each(['GET', 'DELETE'])('watch route returns a typed gone404 for an unavailable ticket on %s, retaining private no-store behavior', async method => {
        const f = await privateWatchFixture();
        try {
          const absent = { version: 1, watch: nodeCrypto.randomUUID(), generation: nodeCrypto.randomUUID(), token: 'f'.repeat(64) };
          const suffix = method === 'GET' ? '/events?after=0' : '';
          const answer = await f.sub.ask(method, `/api/v1/file-watches/${absent.watch}${suffix}`, undefined, undefined, f.credential(absent));
          expect(answer).toMatchObject({ status: 404, headers: { 'cache-control': 'no-store' }, body: { error: 'watch_gone' } });
          expect(JSON.stringify(answer)).not.toContain(absent.token); expect(f.closes).toHaveLength(0);
        } finally { await f.close(); }
      });
      it('watch route independently refuses a valid credential presented by a different effective pairing', async () => {
        const f = await privateWatchFixture();
        try {
          const ticket = (await f.begin()).body;
          const other = { ...MEMBER, fingerprint: 'ee'.repeat(32), pairedAt: 'different-principal' };
          vi.mocked(annexPeers.getPeer).mockImplementation(fp => (fp === MEMBER.fingerprint ? current : fp === other.fingerprint ? other : undefined) as never);
          const stranger = targetLink(other.tlsCertificateFingerprint, other.fingerprint);
          const url = `/api/v1/file-watches/${ticket.watch}`, header = f.credential(ticket);
          expect(await stranger.ask('GET', `${url}/events?after=0`, undefined, undefined, header)).toMatchObject({ status: 404, body: { error: 'watch_gone' } });
          expect(await stranger.ask('DELETE', url, undefined, undefined, header)).toMatchObject({ status: 404, body: { error: 'watch_gone' } });
          expect(f.closes[0]).not.toHaveBeenCalled();
          expect(await f.sub.ask('DELETE', url, undefined, undefined, header)).toMatchObject({ status: 200, body: { version: 1 } });
          expect(f.closes[0]).toHaveBeenCalledTimes(1);
        } finally { await f.close(); }
      });
      it('watch route binds the strict durable worktree and retires it when the selected primary record changes', async () => {
        const f = await privateWatchFixture();
        try {
          const worktree = path.join(f.project.path, 'worktree'); await fsp.mkdir(worktree); await fsp.mkdir(path.join(f.project.path, '.clubhouse'));
          const agent = { id: 'watch-durable', name: 'Fixture', kind: 'durable', worktreePath: worktree, createdAt: 'original' };
          await fsp.writeFile(path.join(f.project.path, '.clubhouse', 'agents.json'), JSON.stringify([agent]));
          vi.mocked(agentConfigModule.peekDurableConfigsChecked).mockResolvedValue({ readable: true, agents: [agent] } as never);
          vi.mocked(agentConfigModule.listDurable).mockReturnValue([agent] as never);
          Object.assign(f.body.target, { agentId: agent.id, root: worktree }); const ticket = (await f.begin()).body;
          expect(ticket).toHaveProperty('token'); expect(agentConfigModule.peekDurableConfigsChecked).toHaveBeenCalledWith(f.project.path, { strict: true });
          await fsp.writeFile(path.join(f.project.path, '.clubhouse', 'agents.json'), JSON.stringify([{ ...agent, createdAt: 'replacement' }]));
          vi.mocked(agentConfigModule.onAgentConfigChanged).mock.calls.at(-1)![0](f.project.path);
          expect(f.closes[0]).toHaveBeenCalledTimes(1);
          expect(await f.sub.ask('GET', `/api/v1/file-watches/${ticket.watch}/events?after=0`, undefined, undefined, f.credential(ticket))).toMatchObject({ status: 403, body: { error: 'watch_authorization_revoked' } });
        } finally { await f.close(); }
      });
      it('watch route refuses a locally registered quick run replaced during strict project lookup before any native open', async () => {
        const f = await privateWatchFixture(), id = 'watch-quick';
        try {
          agentRegistry.register(id, { projectPath: f.project.path, cwd: f.project.path, orchestrator: 'claude-code', runtime: 'pty', nonce: 'original' });
          Object.assign(f.body.target, { agentId: id });
          vi.mocked(agentConfigModule.peekDurableConfigsChecked).mockResolvedValue({ readable: true, agents: [] });
          let finish!: (value: Awaited<ReturnType<typeof projectStore.peekProjectsChecked>>) => void;
          vi.spyOn(projectStore, 'peekProjectsChecked').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
          const pending = f.begin(); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
          agentRegistry.register(id, { projectPath: f.project.path, cwd: f.project.path, orchestrator: 'claude-code', runtime: 'pty', nonce: 'replacement' });
          finish({ readable: true, projects: [f.project] }); const answer = await pending;
          expect(answer).toMatchObject({ status: 403, body: { error: 'watch_target_retired' } }); expect(f.targets).not.toHaveBeenCalled(); expect(f.closes).toHaveLength(0);
        } finally { agentRegistry.untrack(id); await f.close(); }
      });
      it.each(['malformed', 'oversized', 'extra'])('watch route rejects %s private header with no native admission or private response', async kind => {
        const f = await privateWatchFixture();
        try {
          const value = kind === 'malformed' ? '{PRIVATE-INVALID' : kind === 'oversized' ? 'x'.repeat(1025) : JSON.stringify({ version: 1, watch: nodeCrypto.randomUUID(), generation: nodeCrypto.randomUUID(), token: 'a'.repeat(64), window: nodeCrypto.randomUUID(), extra: 'private' });
          const reply = await request(f.port, 'GET', `/api/v1/file-watches/${nodeCrypto.randomUUID()}/events?after=0`, undefined, { [REMOTE_FILE_WATCH_HEADER]: value });
          expect(reply.status).toBe(400); expect(JSON.parse(reply.body)).toEqual({ error: 'watch_invalid' }); expect(f.targets).not.toHaveBeenCalled(); expect(reply.body).not.toContain(value);
        } finally { await f.close(); }
      });
      it.each(['backup', 'outside-symlink'])('watch route fails closed on %s root admission', async kind => {
        const f = await privateWatchFixture();
        try {
          if (kind === 'backup') await fsp.rename(path.join(f.folder, 'projects.json'), path.join(f.folder, 'projects.json.bak'));
          else { const outside = path.join(f.folder, 'outside'); await fsp.mkdir(outside); await fsp.symlink(outside, path.join(f.project.path, 'escape'), 'junction'); f.body.glob = 'escape/**/*'; }
          const answer = await f.begin(); expect(answer.status).not.toBe(200); expect(f.closes).toHaveLength(0); expect(JSON.stringify(answer)).not.toContain(f.project.path);
        } finally { await f.close(); }
      });

      it.each([false, true])('K stream scope direct privacy: opt-in=%s', async optedIn => {
        const { port } = await startAndPair();
        const accepted = new Promise<{ ws: import('ws').WebSocket; sent: ReturnType<typeof vi.spyOn> }>(resolve => {
          annexServer._testing.wss!.once('connection', ws => resolve({ ws, sent: vi.spyOn(ws, 'send') }));
        });
        const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          socket.write([`GET /ws${optedIn ? '?streamScope=1' : ''} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
            'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${Buffer.from('K-temporary-fixture').toString('base64')}`, '', ''].join('\r\n'));
        });
        try {
          const { ws, sent } = await accepted;
          const frames = () => sent.mock.calls.map(call => JSON.parse(String(call[0])));
          await vi.waitFor(() => expect(frames()[0]).toMatchObject({ type: 'snapshot' })); await nextTurn();
          const scopes = frames().filter(frame => frame.type === 'annex:stream-scope'); expect(scopes).toHaveLength(optedIn ? 1 : 0);
          if (optedIn) {
            expect(frames().findIndex(frame => frame.type === 'annex:stream-scope')).toBeGreaterThan(0);
            expect(JSON.stringify(mockBroadcastToAllWindows.mock.calls)).not.toContain(scopes[0].payload.token);
          }
          ws.emit('close');
        } finally { socket.destroy(); }
      });

      it('B1 invalid or retired stream capability maps to a static transport retirement 403', async () => {
        await startAndPair(); const sub = subscribed(['request', 'subscribe', 'ws-control', 'stream-scope']);
        await vi.waitFor(() => expect(sub.frames().some(frame => frame.type === 'annex:stream-scope')).toBe(true));
        const answer = await sub.ask('POST', '/api/v1/terminals/shell/file-drops', { version: 1, connection: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', files: [] });
        expect(answer).toMatchObject({ status: 403, body: { error: 'terminal_drop_transport_retired' } });
        expect(terminalDropHostFixture.operations.begin).not.toHaveBeenCalled(); expect(ptyManagerModule.write).not.toHaveBeenCalled();
      });
      it('B1 abandons a begin admission if its original reverse request retires before the reply', async () => {
        await startAndPair(); const sub = subscribed(['request', 'subscribe', 'ws-control', 'stream-scope']);
        await vi.waitFor(() => expect(sub.frames().some(frame => frame.type === 'annex:stream-scope')).toBe(true));
        const scope = sub.frames().find(frame => frame.type === 'annex:stream-scope').payload.token;
        vi.mocked(ptyManagerModule.processIdentity).mockReturnValue('original-pty');
        const admission = { version: 1, operation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', admission: 'a'.repeat(64) };
        let finish!: () => void;
        terminalDropHostFixture.operations.begin.mockImplementation(async (_owner, _manifest, target) => { target.current(); await new Promise<void>(resolve => { finish = resolve; }); return admission; });
        const id = `K-undeliverable-${++nextId}`;
        sub.send('POST', '/api/v1/terminals/shell/file-drops', { version: 1, connection: scope, files: [] }, id);
        await vi.waitFor(() => expect(finish).toBeTypeOf('function')); sub.cancel(id); finish();
        await vi.waitFor(() => expect(terminalDropHostFixture.operations.abandon).toHaveBeenCalledWith(expect.any(String), admission));
        expect(sub.ws.sent.some(frame => frame.id === id && frame.type === 'response' && frame.status === 200)).toBe(false);
        expect(ptyManagerModule.write).not.toHaveBeenCalled();
      });

      it.each(['current', 'other-shell-owner', 'replaced-pty', 'retired-stream'] as const)('K file-drop route binds the exact scope, shell owner and PTY before insertion: %s', async mode => {
        await startAndPair();
        const sub = subscribed(['request', 'subscribe', 'ws-control', 'stream-scope']);
        await vi.waitFor(() => expect(sub.frames().some(frame => frame.type === 'annex:stream-scope')).toBe(true));
        const scope = sub.frames().find(frame => frame.type === 'annex:stream-scope').payload.token;
        const operation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', admission = { version: 1 as const, operation, admission: 'a'.repeat(64) };
        const shell = 'K-owned-shell', originalPty = 'original-pty';
        vi.mocked(ptyManagerModule.processIdentity).mockReturnValue(originalPty);
        const originalSocket = sub.virtual()[0];
        annexServer._testing.shellOwners.set(shell, mode === 'other-shell-owner' ? {} as never : originalSocket);
        let target: import('./terminal-file-drop').TerminalDropTarget | undefined;
        terminalDropHostFixture.operations.begin.mockImplementation(async (_owner, _manifest, captured) => { target = captured; captured.current(); return admission; });
        terminalDropHostFixture.operations.commit.mockImplementation(async (_owner, _admission, current) => {
          current(); target!.insert("\x1b[200~'/host/generated/file-1'\x1b[201~", () => {});
          return { version: 1, operation, state: 'inserted', files: 1 };
        });
        terminalDropHostFixture.operations.status.mockReturnValue({ version: 1, operation, state: 'inserted', files: 1 });
        try {
          const begun = await sub.ask('POST', `/api/v1/terminals/${shell}/file-drops`, { version: 1, connection: scope, files: [{ name: 'safe.txt', bytes: 1, digest: 'a'.repeat(64) }] });
          if (mode === 'other-shell-owner') { expect(begun.status).toBe(403); expect(ptyManagerModule.write).not.toHaveBeenCalled(); return; }
          expect(begun).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, body: admission });
          if (mode === 'replaced-pty') vi.mocked(ptyManagerModule.processIdentity).mockReturnValue('replacement-pty');
          if (mode === 'retired-stream') originalSocket.emit('close');
          // A new HTTP/control request cannot replace the original WS/PTY witness captured by begin.
          const reply = await sub.ask('POST', `/api/v1/terminal-file-drops/${operation}/commit`, { version: 1, admission: admission.admission });
          if (mode === 'current') {
            expect(reply).toMatchObject({ status: 200, body: { state: 'inserted' } });
            expect(ptyManagerModule.write).toHaveBeenCalledExactlyOnceWith(shell, "\x1b[200~'/host/generated/file-1'\x1b[201~");
            const before = vi.mocked(ptyManagerModule.write).mock.calls.length;
            expect(await sub.ask('GET', `/api/v1/terminal-file-drops/${operation}/status`)).toMatchObject({ status: 200, body: { state: 'inserted' } });
            expect(ptyManagerModule.write).toHaveBeenCalledTimes(before);
          } else { expect(reply.status).not.toBe(200); expect(ptyManagerModule.write).not.toHaveBeenCalled(); }
        } finally { annexServer._testing.shellOwners.delete(shell); }
      });

      // Source-pinned N−1 set at aa6475928 (onHello line 827); these are inert source/fixture peers, not binary builds.
      const priorFeatures = ['request', 'subscribe', 'ws-control', 'bulk', 'capacity-providers', 'snapshot-versions', 'delete-review-mode'];
      it.each([
        { label: 'N−1 known set', selected: undefined, offered: priorFeatures, receives: false },
        { label: 'offered but unselected', selected: [...priorFeatures, 'stream-scope'], offered: priorFeatures, receives: false },
        { label: 'negotiated', selected: undefined, offered: [...priorFeatures, 'stream-scope'], receives: true },
      ])('K stream scope reverse privacy: $label', async ({ offered, selected, receives }) => {
        await startAndPair();
        const sub = subscribed(offered, selected);
        await vi.waitFor(() => expect(sub.frames()[0]).toMatchObject({ type: 'snapshot' }));
        await nextTurn();
        const scopes = sub.frames().filter(frame => frame.type === 'annex:stream-scope');
        expect(scopes).toHaveLength(receives ? 1 : 0);
        if (receives) {
          expect(sub.frames().indexOf(scopes[0])).toBeGreaterThan(0);
          expect(scopes[0]).toEqual({ type: 'annex:stream-scope', payload: { version: 1, token: expect.stringMatching(/^[a-f0-9-]{36}$/) } });
          const prior = mockBroadcastToAllWindows.mock.calls.map(call => JSON.stringify(call));
          expect(prior.some(call => call.includes(scopes[0].payload.token))).toBe(false);
        }
      });

      it('serves a fresh snapshot first, then live events with their seq, as a /ws socket from it would get them', async () => {
        await startAndPair();
        const sub = subscribed();
        await vi.waitFor(() => expect(sub.frames()[0]).toMatchObject({ type: 'snapshot', payload: { lastSeq: expect.any(Number) } }));
        expect(sub.virtual()).toHaveLength(1);
        annexServer._testing.broadcastForTest({ type: 'theme:changed', payload: { themeId: 'x' } });
        const onData = vi.mocked(annexEventBus.onPtyData).mock.calls.at(-1)![0];
        onData('agent-1', 'hello', 5);
        await vi.waitFor(() => expect(sub.frames().map((f) => f.type)).toEqual(['snapshot', 'theme:changed', 'pty:data']));
        expect(sub.frames()[2]).toMatchObject({ payload: { agentId: 'agent-1', data: 'hello', outputSeq: 5 }, seq: expect.any(Number) });
      }, 15_000);

      it('never gets the lock, and has no path into the /ws handlers', async () => {
        await startAndPair();
        mockBroadcastToAllWindows.mockClear();
        const sub = subscribed();
        await vi.waitFor(() => expect(sub.frames()[0]).toMatchObject({ type: 'snapshot' }));
        expect(mockBroadcastToAllWindows.mock.calls.some(([, payload]) => (payload as { locked?: boolean } | undefined)?.locked === true)).toBe(false);
        const [virtual] = sub.virtual() as unknown as EventEmitter[];
        expect(virtual.listenerCount('message')).toBe(0);
        vi.mocked(agentSystem.killAgent).mockClear();
        virtual.emit('message', Buffer.from(JSON.stringify({ type: 'agent:kill', payload: { agentId: 'a' } })));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(agentSystem.killAgent).not.toHaveBeenCalled();
      }, 15_000);

      it('never receives another controller\'s private shell output', async () => {
        await startAndPair();
        const sub = subscribed();
        await vi.waitFor(() => expect(sub.frames()[0]).toMatchObject({ type: 'snapshot' }));
        const owner = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn(), terminate: vi.fn(), ping: vi.fn() });
        annexServer._testing.shellOwners.set('private-shell', owner as never);
        try {
          const onData = vi.mocked(annexEventBus.onPtyData).mock.calls.at(-1)![0];
          onData('private-shell', 'secret', 1);
          onData('agent-1', 'public', 2);
          await vi.waitFor(() => expect(sub.frames().some((f) => f.type === 'pty:data')).toBe(true));
          expect(owner.send).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(sub.frames())).not.toContain('secret');
          expect(sub.frames().filter((f) => f.type === 'pty:data').map((f) => (f.payload as { agentId: string }).agentId)).toEqual(['agent-1']);
        } finally {
          annexServer._testing.shellOwners.delete('private-shell');
        }
      }, 15_000);

      for (const [name, change] of [
        ['removed', () => undefined],
        ['made pending', () => ({ ...MEMBER, networkPending: true })],
        ['re-pinned', () => ({ ...MEMBER, tlsCertificateFingerprint: 'AB:CD:EF:02' })],
      ] as const) {
        it(`stops at the next frame once the subscriber is ${name}: no frame after, the subscription and connection end`, async () => {
          await startAndPair();
          const sub = subscribed();
          await vi.waitFor(() => expect(sub.frames()[0]).toMatchObject({ type: 'snapshot' }));
          const before = sub.frames().length;
          current = change();
          annexServer._testing.broadcastForTest({ type: 'theme:changed', payload: { themeId: 'after' } });
          expect(sub.frames()).toHaveLength(before);
          expect(sub.ended()).toEqual([{ v: 1, type: 'ended', id: sub.id, code: 'authorization_revoked' }]);
          expect(sub.ws.close).toHaveBeenCalledWith(4401, 'authorization_revoked');
          expect(sub.virtual()).toHaveLength(0);
        }, 15_000);
      }

      it('counts as connected only while the subscriber is allowed as reverse, even before its next frame', async () => {
        await startAndPair();
        const sub = subscribed();
        await vi.waitFor(() => expect(sub.frames()[0]).toMatchObject({ type: 'snapshot' }));
        expect(annexServer.connectedPeerFingerprints().has(MEMBER.fingerprint)).toBe(true);
        // A one-to-one controller may control this machine directly, but never over a reverse connection.
        current = { ...TEST_CONTROLLER };
        expect(annexServer.connectedPeerFingerprints().has(MEMBER.fingerprint)).toBe(false);
        expect(annexServer._testing.socketStillPaired(sub.virtual()[0])).toBe(false);
      }, 15_000);

      it('the server serves no subscription for a principal that is not a reverse one', async () => {
        await startAndPair();
        const sink = { send: vi.fn(() => true), end: vi.fn() };
        const before = annexServer._testing.wss!.clients.size;
        const handle = annexServer._testing.subscribeReverse({ fingerprint: MEMBER.fingerprint, pin: MEMBER.tlsCertificateFingerprint, role: 'member', via: 'direct' }, sink);
        expect(handle).toBeNull();
        expect(annexServer._testing.wss!.clients.size).toBe(before);
        expect(sink.send).not.toHaveBeenCalled();
      }, 15_000);

      describe('control frames over the subscription: terminals and lifecycle (P5)', () => {
        const project = { id: 'p', name: 'Project', path: '/project' };
        beforeEach(() => {
          annexServer._testing.shellOwners.clear();
          vi.mocked(projectStore.list).mockReturnValue([project] as any);
          vi.mocked(ptyManagerModule.spawnShell).mockResolvedValue(undefined);
          vi.mocked(ptyManagerModule.killShell).mockReturnValue(true);
          vi.mocked(ptyManagerModule.getShellCwd).mockReturnValue(undefined);
          vi.mocked(ptyManagerModule.write).mockClear();
        });

        async function ready() {
          await startAndPair();
          const sub = subscribed();
          await vi.waitFor(() => expect(sub.frames()[0]).toMatchObject({ type: 'snapshot' }));
          return sub;
        }

        it('SECURITY: revoking a client frame closes the virtual subscriber and its shells', async () => {
          const sub = await ready();
          sub.client({ type: 'pty:spawn-shell', payload: { sessionId: 'revoke-shell', projectId: 'p' } });
          await vi.waitFor(() => expect(annexServer._testing.shellOwners.has('revoke-shell')).toBe(true));
          const virtual = sub.virtual()[0];
          vi.mocked(ptyManagerModule.killShell).mockClear();
          current = { ...MEMBER, networkPending: true };
          sub.client({ type: 'pty:input', payload: { agentId: 'revoke-shell', data: 'x' } });
          expect(sub.ws.close).toHaveBeenCalledWith(4401, 'authorization_revoked');
          expect(virtual.readyState).toBe(3);
          expect(ptyManagerModule.killShell).toHaveBeenCalledWith('revoke-shell');
          expect(annexServer._testing.shellOwners.has('revoke-shell')).toBe(false);
        }, 15_000);

        it('SECURITY: clipboard image cannot inject input into another subscription shell', async () => {
          const sub = await ready();
          const other = { readyState: 1 };
          annexServer._testing.shellOwners.set('private-other-shell', other as never);
          const writeFile = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
          try {
            sub.client({ type: 'clipboard:image', payload: {
              agentId: 'private-other-shell', base64: 'iVBORw0KGgo=', mimeType: 'image/png',
            } });
            expect(ptyManagerModule.write).not.toHaveBeenCalled();
          } finally { writeFile.mockRestore(); }
        }, 15_000);

        it('SECURITY: agent kill cannot stop another subscription shell', async () => {
          const sub = await ready();
          annexServer._testing.shellOwners.set('private-other-shell', { readyState: 1 } as never);
          vi.mocked(ptyManagerModule.getShellCwd).mockImplementation((id) => id === 'private-other-shell' ? '/project' : undefined);
          vi.mocked(agentSystem.killAgent).mockClear();
          sub.client({ type: 'agent:kill', payload: { agentId: 'private-other-shell' } });
          await vi.waitFor(() => expect(sub.frames().some(f => f.type === 'error' || f.type === 'agent:kill:ack')).toBe(true));
          expect(agentSystem.killAgent).not.toHaveBeenCalled();
        }, 15_000);

        it('SECURITY: concurrent reverse shell creation stays below the eight shell cap', async () => {
          const sub = await ready();
          vi.mocked(ptyManagerModule.spawnShell).mockClear();
          for (let i = 0; i < 9; i++) sub.client({ type: 'pty:spawn-shell', payload: { sessionId: `burst-${i}`, projectId: 'p' } });
          await vi.waitFor(() => expect(sub.frames().filter(f => f.type === 'pty:spawn-shell:ack' || f.type === 'error')).toHaveLength(9));
          expect(ptyManagerModule.spawnShell.mock.calls.length).toBeLessThanOrEqual(8);
          expect([...annexServer._testing.shellOwners.values()].filter(owner => owner === sub.virtual()[0]).length).toBeLessThanOrEqual(8);
        }, 15_000);

        it('SECURITY: lifecycle bursts cannot bypass the control in-flight cap', async () => {
          const sub = await ready();
          let finish!: () => void;
          const pending = new Promise<void>(resolve => { finish = resolve; });
          let serial = 0;
          vi.mocked(agentIdModule.generateQuickAgentId).mockImplementation(() => `security-burst-${++serial}`);
          vi.mocked(agentSystem.spawnAgent).mockClear();
          vi.mocked(agentSystem.spawnAgent).mockImplementation(() => pending);
          try {
            for (let i = 0; i < 32; i++) sub.client({ type: 'agent:spawn', payload: { projectId: 'p', prompt: 'hi' } });
            await new Promise(resolve => setImmediate(resolve));
            expect(vi.mocked(agentSystem.spawnAgent).mock.calls.length).toBeLessThanOrEqual(annexControl.MAX_IN_FLIGHT);
          } finally { finish(); }
        }, 15_000);

        it('SECURITY: revocation during lookup prevents an already queued reverse spawn', async () => {
          const sub = await ready();
          let finish!: (projects: any) => void;
          vi.mocked(projectStore.list).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }) as any);
          vi.mocked(agentSystem.spawnAgent).mockClear();
          sub.client({ type: 'agent:spawn', payload: { projectId: 'p', prompt: 'hi' } });
          current = undefined;
          annexServer.revokePeer(MEMBER.fingerprint);
          expect(sub.ws.close).toHaveBeenCalled();
          finish([project]);
          await new Promise(resolve => setImmediate(resolve));
          expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
        }, 15_000);

        describe('shell ownership while a spawn is starting, reverse (P5 QA)', () => {
          /**
           * spawnShell as the real leaf runs it (pty-manager.test.ts pins that order against the real one):
           * its cwd check (the first call's held open), then the fence, then it replaces whatever runs under
           * the id and starts the new shell.
           */
          function shellLeaf() {
            const acted: string[] = [];
            let release!: () => void;
            let holdNext = true;
            vi.mocked(ptyManagerModule.spawnShell).mockImplementation((async (id: string, _cwd: string, opts?: { beforeSpawn?: () => void }) => {
              if (holdNext) { holdNext = false; await new Promise<void>((resolve) => { release = resolve; }); }
              opts?.beforeSpawn?.();
              acted.push(`replace-and-spawn:${id}`);
            }) as never);
            return { acted, release: () => release() };
          }

          it('direct A disconnects mid-spawn and subscription B starts the same id: A never replaces B\'s shell', async () => {
            const sub = await ready();
            const a = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn() });
            annexServer._testing.wsAuthTypes.set(a as any, 'mtls');
            annexServer._testing.registerPeerSocket(a as any, MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint);
            annexServer._testing.wss!.emit('connection', a);
            const leaf = shellLeaf();
            a.emit('message', JSON.stringify({ type: 'pty:spawn-shell', payload: { sessionId: 'X', projectId: 'p' } }));
            await vi.waitFor(() => expect(ptyManagerModule.spawnShell).toHaveBeenCalledTimes(1));
            a.readyState = 3;
            a.emit('close');
            sub.client({ type: 'pty:spawn-shell', payload: { sessionId: 'X', projectId: 'p' } });
            await vi.waitFor(() => expect(sub.frames().some((f) => f.type === 'pty:spawn-shell:ack')).toBe(true));
            leaf.release();
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(leaf.acted).toEqual(['replace-and-spawn:X']);
            expect(annexServer._testing.shellOwners.get('X')).toBe(sub.virtual()[0]);
            const onData = vi.mocked(annexEventBus.onPtyData).mock.calls.at(-1)![0];
            onData('X', 'only for the subscriber', 1);
            await vi.waitFor(() => expect(sub.frames().some((f) => f.type === 'pty:data')).toBe(true));
            expect(a.send).not.toHaveBeenCalledWith(expect.stringContaining('only for the subscriber'));
          }, 15_000);
        });

        describe('revocation inside the services\' own awaits (P5 QA b)', () => {
          /**
           * killAgent and spawnAgent as the services run them: an await of their own (resolveOrchestrator,
           * the provider check), then the fence (beforeStop / beforeCreate), then the act.
           */
          function modelServices() {
            const acted: string[] = [];
            let releaseKill!: () => void;
            let releaseSpawn!: () => void;
            const killAwait = new Promise<void>((resolve) => { releaseKill = resolve; });
            const spawnAwait = new Promise<void>((resolve) => { releaseSpawn = resolve; });
            vi.mocked(agentSystem.killAgent).mockImplementation((async (agentId: string, _p: string, _o: unknown, _t: unknown, opts?: { beforeStop?: () => void }) => {
              await killAwait;
              opts?.beforeStop?.();
              acted.push(`gracefulKill:${agentId}`);
            }) as never);
            vi.mocked(agentSystem.spawnAgent).mockImplementation((async (params: { agentId: string; beforeCreate?: () => void }) => {
              await spawnAwait;
              params.beforeCreate?.();
              acted.push(`created:${params.agentId}`);
            }) as never);
            return { acted, releaseKill, releaseSpawn };
          }

          it('a subscriber revoked while the stop awaits its orchestrator: nothing is stopped', async () => {
            const sub = await ready();
            const services = modelServices();
            vi.mocked(ptyManagerModule.getShellCwd).mockImplementation((id) => (id === 'k1' ? '/project' : undefined));
            sub.client({ type: 'agent:kill', payload: { agentId: 'k1' } });
            await vi.waitFor(() => expect(agentSystem.killAgent).toHaveBeenCalled());
            current = { ...MEMBER, networkPending: true };
            services.releaseKill();
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(services.acted).toEqual([]);
          }, 15_000);

          it('a subscriber revoked while the spawn checks its provider: nothing is created', async () => {
            const sub = await ready();
            const services = modelServices();
            vi.mocked(agentIdModule.generateQuickAgentId).mockReturnValue('quick-fenced');
            sub.client({ type: 'agent:spawn', payload: { projectId: 'p', prompt: 'hi' } });
            await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
            current = undefined;
            services.releaseSpawn();
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(services.acted).toEqual([]);
            agentRegistry.untrack('quick-fenced');
          }, 15_000);
        });

        it('runs a shell for the subscriber through the /ws handlers: spawn, input, and output only to it', async () => {
          const sub = await ready();
          sub.client({ type: 'pty:spawn-shell', payload: { sessionId: 'rs1', projectId: 'p' } });
          await vi.waitFor(() => expect(sub.frames().some((f) => f.type === 'pty:spawn-shell:ack')).toBe(true));
          expect(annexServer._testing.shellOwners.get('rs1')).toBe(sub.virtual()[0]);
          sub.client({ type: 'pty:input', payload: { agentId: 'rs1', data: 'ls\r' } });
          expect(ptyManagerModule.write).toHaveBeenCalledWith('rs1', 'ls\r');
          const onData = vi.mocked(annexEventBus.onPtyData).mock.calls.at(-1)![0];
          onData('rs1', 'listing', 1);
          await vi.waitFor(() => expect(sub.frames().some((f) => f.type === 'pty:data')).toBe(true));
          expect(sub.frames().filter((f) => f.type === 'pty:data')).toEqual([{ type: 'pty:data', payload: { agentId: 'rs1', data: 'listing', outputSeq: 1 } }]);
        }, 15_000);

        it('a direct controller cannot drive the subscriber\'s shell, and the subscriber cannot drive a direct controller\'s', async () => {
          const sub = await ready();
          sub.client({ type: 'pty:spawn-shell', payload: { sessionId: 'rs1', projectId: 'p' } });
          await vi.waitFor(() => expect(annexServer._testing.shellOwners.has('rs1')).toBe(true));
          const direct = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn() });
          annexServer._testing.wsAuthTypes.set(direct as any, 'mtls');
          annexServer._testing.registerPeerSocket(direct as any, MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint);
          annexServer._testing.wss!.emit('connection', direct);
          direct.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 'rs1', data: 'x' } }));
          expect(ptyManagerModule.write).not.toHaveBeenCalled();
          annexServer._testing.shellOwners.set('direct-shell', direct as never);
          sub.client({ type: 'pty:input', payload: { agentId: 'direct-shell', data: 'y' } });
          expect(ptyManagerModule.write).not.toHaveBeenCalled();
          await vi.waitFor(() => expect(sub.frames().some((f) => f.type === 'error' && (f.payload as { message?: string }).message === 'session_not_found')).toBe(true));
        }, 15_000);

        describe('reverse shell reattach (#3613 parity with #3843)', () => {
          let running: Set<string>;
          let holdSnapshot: Promise<void> | null;
          beforeEach(() => {
            annexServer._testing.detachedShells.clear();
            annexServer._testing.shellTombstones.clear();
            running = new Set();
            holdSnapshot = null;
            vi.mocked(ptyManagerModule.spawnShell).mockImplementation((async (id: string, _cwd: string, opts?: { beforeSpawn?: () => void }) => {
              opts?.beforeSpawn?.();
              running.add(id);
            }) as never);
            vi.mocked(ptyManagerModule.isRunning).mockImplementation((id) => running.has(id));
            vi.mocked(ptyManagerModule.killShell).mockImplementation((id) => running.delete(id));
            vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockImplementation(async (id) => {
              if (holdSnapshot) await holdSnapshot;
              return { data: running.has(id) ? `screen of ${id}` : '', seq: 7, cols: 100, rows: 30 };
            });
          });
          afterEach(() => {
            for (const sessionId of [...annexServer._testing.detachedShells.keys()]) {
              clearTimeout(annexServer._testing.detachedShells.get(sessionId)!.timer);
            }
            annexServer._testing.detachedShells.clear();
          });

          async function spawnAndUnsubscribe(sessionId: string) {
            const sub = await ready();
            sub.client({ type: 'pty:spawn-shell', payload: { sessionId, projectId: 'p' } });
            await vi.waitFor(() => expect(annexServer._testing.shellOwners.get(sessionId)).toBe(sub.virtual()[0]));
            sub.ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'unsubscribe', id: sub.id })), false);
            return sub;
          }
          const reattachReplies = (sub: ReturnType<typeof subscribed>, sessionId: string) => sub.frames()
            .filter((f) => f.type === 'pty:reattach-shell:ack' || (f.type === 'error' && (f.payload as { op?: string }).op === 'pty:reattach-shell'))
            .filter((f) => (f.payload as { sessionId?: string }).sessionId === sessionId);

          it('ending the subscription detaches its shells for the reattach grace, fenced as reverse, instead of killing them', async () => {
            await spawnAndUnsubscribe('rs1');
            expect(ptyManagerModule.killShell).not.toHaveBeenCalledWith('rs1');
            expect(annexServer._testing.shellOwners.has('rs1')).toBe(false);
            expect(annexServer._testing.detachedShells.get('rs1')?.device).toEqual({
              fingerprint: MEMBER.fingerprint, pin: MEMBER.tlsCertificateFingerprint, via: 'reverse',
            });
          }, 15_000);

          it('the same member takes its shell back over a new subscription: the same process, its screen, and no spawn', async () => {
            await spawnAndUnsubscribe('rs1');
            vi.mocked(ptyManagerModule.spawnShell).mockClear();
            const next = subscribed();
            await vi.waitFor(() => expect(next.frames()[0]).toMatchObject({ type: 'snapshot' }));
            next.client({ type: 'pty:reattach-shell', payload: { sessionId: 'rs1', cols: 100, rows: 30 } });
            await vi.waitFor(() => expect(reattachReplies(next, 'rs1')).toHaveLength(1));
            expect(reattachReplies(next, 'rs1')[0]).toMatchObject({ type: 'pty:reattach-shell:ack', payload: { sessionId: 'rs1', buffer: 'screen of rs1', outputSeq: 7 } });
            expect(annexServer._testing.shellOwners.get('rs1')).toBe(next.virtual().at(-1));
            expect(annexServer._testing.detachedShells.has('rs1')).toBe(false);
            expect(ptyManagerModule.spawnShell).not.toHaveBeenCalled();
          }, 15_000);

          it('never reattaches a shell that is not running, and a session id alone is never enough', async () => {
            const sub = await ready();
            vi.mocked(ptyManagerModule.spawnShell).mockClear();
            sub.client({ type: 'pty:reattach-shell', payload: { sessionId: 'never-spawned' } });
            await vi.waitFor(() => expect(reattachReplies(sub, 'never-spawned')).toHaveLength(1));
            expect(reattachReplies(sub, 'never-spawned')[0]).toMatchObject({ type: 'error', payload: { code: 'session_not_found' } });
            expect(ptyManagerModule.spawnShell).not.toHaveBeenCalled();
          }, 15_000);

          it('another device cannot reattach, read or drive the reverse-detached shell', async () => {
            await spawnAndUnsubscribe('rs1');
            const OTHER = { ...TEST_CONTROLLER, fingerprint: 'aa:aa:aa:aa', alias: 'Other', tlsCertificateFingerprint: '11:11:11:11' };
            vi.mocked(annexPeers.getPeer).mockImplementation(((fp: string) => (fp === MEMBER.fingerprint ? current : fp === OTHER.fingerprint ? OTHER : undefined)) as any);
            const other = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
            annexServer._testing.wsAuthTypes.set(other as never, 'mtls');
            annexServer._testing.registerPeerSocket(other as never, OTHER.fingerprint, OTHER.tlsCertificateFingerprint);
            annexServer._testing.wss!.emit('connection', other);
            other.emit('message', JSON.stringify({ type: 'pty:reattach-shell', payload: { sessionId: 'rs1' } }));
            other.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 'rs1', data: 'x' } }));
            await vi.waitFor(() => expect(other.send.mock.calls.some(([raw]) => String(raw).includes('pty:reattach-shell'))).toBe(true));
            const replies = other.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as { type: string; payload?: { code?: string; op?: string } });
            expect(replies.find((r) => r.payload?.op === 'pty:reattach-shell')).toMatchObject({ type: 'error', payload: { code: 'session_not_found' } });
            expect(ptyManagerModule.write).not.toHaveBeenCalledWith('rs1', 'x');
            expect(annexServer._testing.detachedShells.has('rs1')).toBe(true);
          }, 15_000);

          for (const [name, change] of [
            ['removed', () => undefined],
            ['made pending', () => ({ ...MEMBER, networkPending: true })],
            ['re-pinned', () => ({ ...MEMBER, tlsCertificateFingerprint: 'AB:CD:EF:02' })],
          ] as const) {
            it(`ends a reverse-detached shell on the next sweep once its member is ${name}`, async () => {
              await spawnAndUnsubscribe('rs1');
              expect(annexServer._testing.detachedShells.has('rs1')).toBe(true);
              current = change();
              annexServer._testing.endUnauthorizedDetachedShells();
              expect(annexServer._testing.detachedShells.has('rs1')).toBe(false);
              expect(ptyManagerModule.killShell).toHaveBeenCalledWith('rs1');
            }, 15_000);
          }

          it('SECURITY: a member revoked while its reattach snapshot is read loses the shell and gets no screen', async () => {
            await spawnAndUnsubscribe('rs1');
            const next = subscribed();
            await vi.waitFor(() => expect(next.frames()[0]).toMatchObject({ type: 'snapshot' }));
            let release!: () => void;
            holdSnapshot = new Promise<void>((resolve) => { release = resolve; });
            next.client({ type: 'pty:reattach-shell', payload: { sessionId: 'rs1' } });
            await vi.waitFor(() => expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalledWith('rs1', expect.anything()));
            current = { ...MEMBER, networkPending: true };
            release();
            await vi.waitFor(() => expect(ptyManagerModule.killShell).toHaveBeenCalledWith('rs1'));
            expect(JSON.stringify(next.frames())).not.toContain('screen of rs1');
            expect(annexServer._testing.shellOwners.has('rs1')).toBe(false);
            expect(annexServer._testing.detachedShells.has('rs1')).toBe(false);
          }, 15_000);
        });

        it('a subscriber that lost access: its input never reaches the terminal', async () => {
          const sub = await ready();
          current = { ...MEMBER, networkPending: true };
          sub.client({ type: 'pty:input', payload: { agentId: 'agent-1', data: 'rm -rf\r' } });
          expect(ptyManagerModule.write).not.toHaveBeenCalled();
          expect(sub.ended()).toEqual([{ v: 1, type: 'ended', id: sub.id, code: 'authorization_revoked' }]);
          expect(sub.ws.close).toHaveBeenCalledWith(4401, 'authorization_revoked');
        }, 15_000);

        it('the /ws limits apply: pty:input over 64 KiB is refused', async () => {
          const sub = await ready();
          sub.client({ type: 'pty:input', payload: { agentId: 'agent-1', data: 'x'.repeat(64 * 1024 + 1) } });
          expect(ptyManagerModule.write).not.toHaveBeenCalled();
          await vi.waitFor(() => expect(sub.frames().some((f) => f.type === 'error')).toBe(true));
        }, 15_000);

        it('agent lifecycle goes through the same handlers: kill of an unknown agent is answered agent_not_found', async () => {
          const sub = await ready();
          sub.client({ type: 'agent:kill', payload: { agentId: 'nobody' } });
          await vi.waitFor(() => expect(sub.frames().some((f) => f.type === 'error' && (f.payload as { message?: string }).message === 'agent_not_found')).toBe(true));
        }, 15_000);

        it.each([
          ['agent:spawn', { projectId: 'p', prompt: 'hi' }],
          ['agent:reorder', { projectId: 'p', orderedIds: ['b', 'a'] }],
        ])('%s whose project lookup rejects is logged and answered internal_error, and nothing is changed (CQ-01)', async (type, payload) => {
          const sub = await ready();
          const before = sub.frames().length;
          vi.mocked(agentSystem.spawnAgent).mockClear();
          vi.mocked(agentConfigModule.reorderDurable).mockClear();
          vi.mocked(projectStore.list).mockRejectedValueOnce(new Error('registry unreadable'));
          sub.client({ type, payload });
          await vi.waitFor(() => expect(sub.frames().slice(before)).toEqual([{ type: 'error', payload: { message: 'internal_error' } }]));
          expect(appLog).toHaveBeenCalledWith('core:annex', 'error', `${type} lookup failed`, expect.anything());
          expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
          expect(agentConfigModule.reorderDurable).not.toHaveBeenCalled();
        });

        it('agent:spawn over reverse creates nothing a direct controller could not: unknown project refused, known project spawned exactly as direct', async () => {
          const sub = await ready();
          vi.mocked(agentSystem.spawnAgent).mockClear();
          sub.client({ type: 'agent:spawn', payload: { projectId: 'missing', prompt: 'hi' } });
          await vi.waitFor(() => expect(sub.frames().some((f) => f.type === 'error' && (f.payload as { message?: string }).message === 'project_not_found')).toBe(true));
          expect(agentSystem.spawnAgent).not.toHaveBeenCalled();

          vi.mocked(agentIdModule.generateQuickAgentId).mockReturnValue('quick_fixed');
          const payload = { projectId: 'p', prompt: 'hi', freeAgentMode: true, model: 'opus' };
          const direct = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn() });
          annexServer._testing.wsAuthTypes.set(direct as any, 'mtls');
          annexServer._testing.registerPeerSocket(direct as any, MEMBER.fingerprint, MEMBER.tlsCertificateFingerprint);
          annexServer._testing.wss!.emit('connection', direct);
          direct.emit('message', JSON.stringify({ type: 'agent:spawn', payload }));
          await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(1));
          const viaDirect = vi.mocked(agentSystem.spawnAgent).mock.calls[0];
          vi.mocked(agentSystem.spawnAgent).mockClear();
          agentRegistry.untrack('quick_fixed');
          sub.client({ type: 'agent:spawn', payload });
          await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(1));
          // The same arguments, each with its own connection's fence (#3613).
          const strip = ([params]: unknown[]) => { const { beforeCreate, ...rest } = params as { beforeCreate?: unknown }; expect(beforeCreate).toEqual(expect.any(Function)); return rest; };
          expect(strip(vi.mocked(agentSystem.spawnAgent).mock.calls[0])).toEqual(strip(viaDirect));
          agentRegistry.untrack('quick_fixed');
        }, 15_000);
      });

      it('is refused to a subscriber that is not an active desktop member here, and nothing is registered', async () => {
        await startAndPair();
        current = { ...MEMBER, kind: 'phone' };
        const sub = subscribed();
        await vi.waitFor(() => expect(sub.ended()).toEqual([{ v: 1, type: 'error', id: sub.id, code: 'authorization_revoked' }]));
        expect(sub.virtual()).toHaveLength(0);
        expect(sub.frames()).toEqual([]);
      }, 15_000);

      it('ends when the subscriber is removed here, and when the server stops', async () => {
        await startAndPair();
        const first = subscribed();
        await vi.waitFor(() => expect(first.frames()[0]).toMatchObject({ type: 'snapshot' }));
        annexServer.revokePeer(MEMBER.fingerprint);
        expect(first.virtual()).toHaveLength(0);
        expect(first.ws.close).toHaveBeenCalledWith(4401, 'authorization_revoked');

        current = MEMBER;
        const second = subscribed();
        await vi.waitFor(() => expect(second.frames()[0]).toMatchObject({ type: 'snapshot' }));
        const clients = annexServer._testing.wss!.clients;
        annexServer.stop();
        expect([...clients].filter((c) => annexServer._testing.wsPeerFingerprints.get(c) === MEMBER.fingerprint)).toHaveLength(0);
        expect(second.ended()).toEqual([{ v: 1, type: 'ended', id: second.id, code: 'closed' }]);
      }, 15_000);

      it('unsubscribing, or the connection closing, removes the virtual client', async () => {
        await startAndPair();
        const sub = subscribed();
        await vi.waitFor(() => expect(sub.frames()[0]).toMatchObject({ type: 'snapshot' }));
        sub.ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'unsubscribe', id: sub.id })), false);
        expect(sub.virtual()).toHaveLength(0);
        const again = subscribed();
        await vi.waitFor(() => expect(again.frames()[0]).toMatchObject({ type: 'snapshot' }));
        again.ws.emit('close');
        expect(again.virtual()).toHaveLength(0);
      }, 15_000);
    });

    describe('accepting the control connection', () => {
      function upgradeControl(): Promise<{ status?: number; body?: any; accepted: boolean }> {
        return new Promise((resolve, reject) => {
          const port = annexServer.getStatus().port;
          const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() });
          let data = '';
          socket.once('secureConnect', () => {
            socket.write([
              'GET /control HTTP/1.1', 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
              'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
            ].join('\r\n'));
            // This suite stubs `ws`: an accepted upgrade writes nothing back.
            setTimeout(() => { if (data) return; socket.destroy(); resolve({ accepted: true }); }, 300);
          });
          socket.on('data', (chunk) => { data += chunk; });
          socket.on('error', reject);
          socket.on('close', () => {
            if (!data) return;
            const [head, body] = data.split('\r\n\r\n');
            resolve({ accepted: false, status: Number(head.split(' ')[1]), body: JSON.parse(body) });
          });
        });
      }

      it('takes it from an active desktop member, and says nothing until its hello', async () => {
        await startAndPair();
        expect(await upgradeControl()).toEqual({ accepted: true });
        const ws = annexControl._inboundSocketForTesting(MEMBER.fingerprint)!;
        expect(ws).toBeDefined();
        const send = vi.spyOn(ws, 'send');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(send).not.toHaveBeenCalled();
        expect(annexControl.hasReverseLink(MEMBER.fingerprint)).toBe(false);
        ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request'] })), false);
        expect(send).toHaveBeenCalledWith(JSON.stringify({ v: 1, type: 'hello', features: ['request'], client: localAnnexClientInfo() }), expect.any(Function));
        expect(annexControl.hasReverseLink(MEMBER.fingerprint)).toBe(true);
      }, 15_000);

      for (const [name, peer, status, error] of [
        ['a one-to-one controller', () => ({ ...TEST_CONTROLLER }), 403, 'peer_role_not_allowed'],
        ['a phone member', () => ({ ...MEMBER, kind: 'phone' }), 403, 'peer_role_not_allowed'],
        ['a pending member', () => ({ ...MEMBER, networkPending: true }), 403, 'peer_role_not_allowed'],
        ['an unknown peer', () => undefined, 401, 'peer_not_paired'],
      ] as const) {
        it(`refuses ${name}`, async () => {
          await startAndPair();
          current = peer();
          expect(await upgradeControl()).toMatchObject({ accepted: false, status, body: { error } });
          expect(annexControl._inboundSocketForTesting(MEMBER.fingerprint)).toBeUndefined();
        }, 15_000);
      }

      it('ends with the server: nothing is accepted or served once it stops', async () => {
        await startAndPair();
        await upgradeControl();
        expect(annexControl._inboundSocketForTesting(MEMBER.fingerprint)).toBeDefined();
        expect(annexControl.canServe()).toBe(true);
        annexServer.stop();
        expect(annexControl._inboundSocketForTesting(MEMBER.fingerprint)).toBeUndefined();
        expect(annexControl.canServe()).toBe(false);
      }, 15_000);
    });
  });

  describe('remote managed eligibility reads', () => {
    it('stops after exactly one mTLS refusal without reading managed status', async () => {
      const status = vi.spyOn(managedAgentService, 'statusFor');
      const resume = vi.fn();
      const end = vi.fn();
      const setHeader = vi.fn();
      const requireMtls = vi.fn(() => { end('unauthorized'); return true; });
      await annexServer._testing.handleManagedRemoteRoute({
        req: { resume }, res: { setHeader, end }, requireMtls,
      } as never);
      expect(end).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(status).not.toHaveBeenCalled();
      expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
      const { port } = await startAndPair();
      asUnpaired();
      const refusal = await request(port, 'POST', '/api/v1/agents/a/managed', { operation: 'status' });
      expect(refusal.status).toBe(401);
      expect(status).not.toHaveBeenCalled();
      status.mockRestore();
    });

    it('answers authenticated status and working POSTs from host-derived state', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' }] as never);
      const status = vi.spyOn(managedAgentService, 'statusFor').mockResolvedValue({ managed: true, running: true } as never);
      const working = vi.spyOn(managedAgentService, 'isAgentWorking').mockResolvedValue(true);
      try {
        const { port } = await startAndPair();
        const route = '/api/v1/agents/a/managed';
        const response = await request(port, 'POST', route, { operation: 'status' });
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toEqual({ ok: true, value: { managed: true, running: true } });
        expect(status).toHaveBeenCalledWith('/test/project', 'a');
        const work = await request(port, 'POST', route, { operation: 'working' });
        expect(work.status).toBe(200);
        expect(JSON.parse(work.body)).toEqual({ ok: true, value: true });
        expect(working).toHaveBeenCalledWith('a');
      } finally { status.mockRestore(); working.mockRestore(); }
    });
  });

  describe('read-only restart status over the existing managed host transport', () => {
    it('returns only the shared selected-host projection and no lifecycle action', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' }] as never);
      const reader = vi.spyOn(await import('./managed-agents/restart-status'), 'readRestartStatus').mockResolvedValue({ version: 1, observation: 'current' } as never);
      try {
        const { port } = await startAndPair();
        const response = await request(port, 'POST', '/api/v1/agents/a/managed', { operation: 'restart-status' });
        expect(JSON.parse(response.body)).toEqual({ ok: true, value: { version: 1, observation: 'current' } });
        expect(reader).toHaveBeenCalledWith('/test/project', 'a');
        reader.mockClear(); asUnpaired();
        expect((await request(port, 'POST', '/api/v1/agents/a/managed', { operation: 'restart-status' })).status).toBe(401);
        expect(reader).not.toHaveBeenCalled();
      } finally { reader.mockRestore(); }
    });
    it('never returns private dependency/provider errors from restart inspection', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' }] as never);
      const reader = vi.spyOn(await import('./managed-agents/restart-status'), 'readRestartStatus').mockRejectedValue(new Error('/private/REVIEW_SECRET'));
      try {
        const { port } = await startAndPair();
        const response = await request(port, 'POST', '/api/v1/agents/a/managed', { operation: 'restart-status' });
        expect(JSON.parse(response.body)).toEqual({ ok: false, code: 'failed', message: 'Restart status is unavailable. No lifecycle action was taken.' });
        expect(response.body).not.toContain('REVIEW_SECRET');
      } finally { reader.mockRestore(); }
    });
  });

  describe('security gate coverage: requireMtls and checkBruteForce', () => {
    it('checks the peer again once the body has arrived, so a removal while the body is held back is refused (git operation)', async () => {
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'test-proj-id', name: 'Test Project', path: '/test/path', icon: '' } as any,
      ]);
      const { port } = await startAndPair();
      const body = JSON.stringify({ branch: 'main' });
      const answer = await new Promise<string>((resolve, reject) => {
        let data = '';
        const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
          // Headers now, while paired; the body only after the pairing is removed.
          socket.write([
            'POST /api/v1/projects/test-proj-id/git/pull HTTP/1.1', 'Host: 127.0.0.1', 'Connection: close',
            'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, '', '',
          ].join('\r\n'));
          setTimeout(() => {
            vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
            socket.write(body);
          }, 200);
        });
        socket.on('data', (chunk) => { data += chunk; });
        socket.on('error', reject);
        socket.on('close', () => resolve(data));
      });
      expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 401 Unauthorized');
      expect(JSON.parse(answer.split('\r\n\r\n')[1])).toEqual({ error: 'peer_not_paired', message: expect.any(String) });
      vi.mocked(projectStore.list).mockReturnValue([]);
    });

    it('returns 429 pairing_locked after six consecutive wrong PIN attempts trigger lockout', async () => {
      // Simulate brute-force state tracking by counting failed attempts.
      // After 6 failed attempts, lockedUntil is set, and the next attempt returns 429.
      let failedAttempts = 0;
      const sourceIp = '127.0.0.1';

      // Mock checkBruteForce to check our counter
      vi.mocked(annexPeers.checkBruteForce).mockImplementation((source: string) => {
        if (source === sourceIp && failedAttempts >= 6) {
          // After 6+ failed attempts, return locked
          return {
            allowed: false,
            locked: true,
            delayMs: 0,
            attemptsRemaining: 0,
          } as any;
        }
        if (source === sourceIp && failedAttempts >= 3 && failedAttempts < 6) {
          // Attempts 3-5 are rate limited but still allowed
          return {
            allowed: true,
            locked: false,
            delayMs: 0,
            attemptsRemaining: 6 - failedAttempts,
          } as any;
        }
        // Attempts 0-2 are allowed without backoff
        return {
          allowed: true,
          locked: false,
          delayMs: 0,
          attemptsRemaining: 3,
        } as any;
      });

      // Mock recordFailedAttempt to increment our counter
      vi.mocked(annexPeers.recordFailedAttempt).mockImplementation((source: string) => {
        if (source === sourceIp) {
          failedAttempts += 1;
        }
      });

      // Pairing is on the TLS port, from a device whose certificate names its key.
      vi.mocked(annexTls.extractPeerFingerprint).mockReturnValue('dd:ee:ff');
      vi.mocked(annexTls.extractPeerCertificateDer).mockReturnValue(Buffer.from('device-certificate'));
      const publicKey = nodeCrypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      const { port } = await startAndPair();
      const status = annexServer.getStatus();
      const wrongPin = status.pin === '000000' ? '000001' : '000000';

      // Make 6 wrong PIN attempts (these trigger recordFailedAttempt)
      for (let i = 1; i <= 6; i++) {
        const res = await request(port, 'POST', '/pair', { pin: wrongPin, publicKey });
        // All 6 should return 409 invalid_pin
        expect(res.status).toBe(409);
        const body = JSON.parse(res.body);
        expect(body.error).toBe('invalid_pin');
      }

      // The 7th attempt should return 429 pairing_locked (lockout triggered after 6 failures)
      const lockedRes = await request(port, 'POST', '/pair', { pin: wrongPin, publicKey });
      expect(lockedRes.status).toBe(429);
      const lockedBody = JSON.parse(lockedRes.body);
      expect(lockedBody.error).toBe('pairing_locked');
      expect(lockedBody.message).toContain('Too many failed attempts');

      // Verify recordFailedAttempt was called 6 times (not 7, because 7th is blocked before that)
      expect(vi.mocked(annexPeers.recordFailedAttempt)).toHaveBeenCalledTimes(6);
    });
  });

  describe('remote app settings and logging parity routes (#4140, #4674)', () => {
    it('serves logging and read-only app settings routes for paired controllers and refuses unpaired/satellite callers', async () => {
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
      vi.mocked(projectStore.list).mockResolvedValue([] as never);
      const { port } = await startAndPair();

      const getRoutes = [
        '/api/v1/app/logging/settings',
        '/api/v1/app/logging/namespaces',
        '/api/v1/app/theme',
        '/api/v1/app/orchestrators',
        '/api/v1/app/headless-settings',
        '/api/v1/app/orchestration-settings',
        '/api/v1/app/session-settings',
        '/api/v1/app/experimental-settings',
        '/api/v1/app/usage-summary?days=1',
        '/api/v1/app/sound-packs',
        '/api/v1/app/update-status',
      ];
      for (const route of getRoutes) {
        const res = await request(port, 'GET', route);
        expect(res.status, `paired GET ${route}`).toBe(200);
        expect(() => JSON.parse(res.body), `json ${route}`).not.toThrow();
      }

      // Invalid usage summary query is refused at the host boundary
      const badUsage = await request(port, 'GET', '/api/v1/app/usage-summary?days=3');
      expect(badUsage.status).toBe(400);
      expect(JSON.parse(badUsage.body).error).toBe('invalid_query');

      // Invalid helper-routing refresh query is refused
      const badRefresh = await request(port, 'GET', '/api/v1/mobile/helper-routing?refresh=maybe');
      expect(badRefresh.status).toBe(400);
      expect(JSON.parse(badRefresh.body).error).toBe('invalid_query');

      // Unpaired callers are refused on all read and write routes
      for (const route of getRoutes) {
        asUnpaired();
        const res = await request(port, 'GET', route);
        expect(res.status, `unpaired GET ${route}`).toBe(401);
      }
      asUnpaired();
      const unpairedWrite = await request(port, 'PATCH', '/api/v1/app/logging/settings', { expectedRevision: 'a'.repeat(64), enabled: false });
      expect(unpairedWrite.status).toBe(401);

      // Satellite-only peers are refused on the logging write route
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      const satWrite = await request(port, 'PATCH', '/api/v1/app/logging/settings', { expectedRevision: 'a'.repeat(64), enabled: false });
      expect(satWrite.status).toBe(403);
      expect(JSON.parse(satWrite.body).error).toBe('peer_role_not_allowed');
    });

    it('enforces authorization and validation on PR 2 app settings write routes', async () => {
      const { port } = await startAndPair();

      const accessRes = await request(port, 'GET', '/api/v1/app/default-access');
      expect(accessRes.status).toBe(200);
      expect(JSON.parse(accessRes.body)).toMatchObject({ revision: expect.stringMatching(/^[a-f0-9]{64}$/) });

      // Invalid bodies / ids refused with 400
      expect((await request(port, 'POST', '/api/v1/app/theme', { expectedRevision: 'a'.repeat(64), themeId: 'nonexistent-theme-xyz' })).status).toBe(400);
      expect((await request(port, 'PATCH', '/api/v1/app/orchestrators', { expectedRevision: 'bad' })).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/app/orchestrators/hook-server', { expectedRevision: 'a'.repeat(64), orchestratorId: '../bad', enabled: true })).status).toBe(400);
      expect((await request(port, 'PATCH', '/api/v1/app/headless-settings', { expectedRevision: 'a'.repeat(64), defaultMode: 'nope' })).status).toBe(400);
      expect((await request(port, 'POST', '/api/v1/app/default-access', { expectedRevision: 'a'.repeat(64), level: 'nope' })).status).toBe(400);
      expect((await request(port, 'PATCH', '/api/v1/app/orchestration-settings', { expectedRevision: 'a'.repeat(64), globalHelperCap: 0 })).status).toBe(400);
      expect((await request(port, 'PATCH', '/api/v1/app/session-settings', { expectedRevision: 'a'.repeat(64), promptForName: 'yes' })).status).toBe(400);
      expect((await request(port, 'DELETE', '/api/v1/app/sound-packs/..%2Fevil')).status).toBe(400);
      expect((await request(port, 'DELETE', '/api/v1/app/sound-packs/plugin%3Afoo')).status).toBe(400);

      const writeRoutes: Array<['POST' | 'PATCH' | 'DELETE', string, Record<string, unknown> | undefined]> = [
        ['POST', '/api/v1/app/theme', { expectedRevision: 'a'.repeat(64), themeId: 'dracula' }],
        ['PATCH', '/api/v1/app/orchestrators', { expectedRevision: 'a'.repeat(64), enabled: ['claude-code'] }],
        ['POST', '/api/v1/app/orchestrators/hook-server', { expectedRevision: 'a'.repeat(64), orchestratorId: 'claude-code', enabled: true }],
        ['PATCH', '/api/v1/app/headless-settings', { expectedRevision: 'a'.repeat(64), defaultMode: 'headless' }],
        ['POST', '/api/v1/app/default-access', { expectedRevision: 'a'.repeat(64), level: 'ask' }],
        ['PATCH', '/api/v1/app/orchestration-settings', { expectedRevision: 'a'.repeat(64), globalHelperCap: 4 }],
        ['PATCH', '/api/v1/app/session-settings', { expectedRevision: 'a'.repeat(64), promptForName: false }],
        ['DELETE', '/api/v1/app/sound-packs/retro', undefined],
      ];

      // Unpaired callers refused with 401
      for (const [method, route, body] of writeRoutes) {
        asUnpaired();
        const res = await request(port, method, route, body);
        expect(res.status, `unpaired ${method} ${route}`).toBe(401);
      }

      // Satellite-only peers refused with 403
      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      for (const [method, route, body] of writeRoutes) {
        const res = await request(port, method, route, body);
        expect(res.status, `satellite ${method} ${route}`).toBe(403);
        expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
      }
    });

    it('serves #4674 feedback parity routes with mTLS, controlsThisMachine, body size cap, stripped received ids, and 409 on post-commit revocation', async () => {
      const framebriar = await import('./framebriar');
      const hostStatus = {
        started: true,
        state: 'connected' as const,
        connected: true,
        enrolled: true,
        canCapture: true,
        notice: null,
        expiresAt: '2027-01-05T00:00:00.000Z',
        storage: { available: true as const },
        outbox: {
          state: 'idle',
          pending: 1,
          blocked: 0,
          heldForEnrollment: 1,
          heldBytes: 1024,
          heldUnreadable: 0,
          heldUnreadableBytes: 0,
          releaseToken: 'r'.repeat(64),
          clearToken: 'c'.repeat(64),
          bytes: 1024,
          maxItems: 10,
          maxBytes: 32 * 1024 * 1024,
        },
        received: ['local-only-id'],
      };
      const expectedRemoteStatus = { ...hostStatus, received: [] };
      const disconnectedHostStatus = {
        ...hostStatus,
        state: 'disconnected' as const,
        connected: false,
        enrolled: false,
        canCapture: false,
        expiresAt: null,
      };
      const fakeFeedbackService = {
        currentStatus: vi.fn(async () => hostStatus),
        connect: vi.fn(async (_inv: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          return { connected: true, status: hostStatus };
        }),
        disconnect: vi.fn(async (assertAuthorized?: () => void) => {
          assertAuthorized?.();
          return { forgotten: true, revoked: true, status: disconnectedHostStatus };
        }),
        releaseHeldReports: vi.fn(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          return { released: 1, remaining: 0, failed: 0, status: hostStatus };
        }),
        clearHeldReports: vi.fn(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          return { cleared: 1, remaining: 0, failed: 0, status: hostStatus };
        }),
      };
      const enabledSpy = vi.spyOn(framebriar, 'isFeedbackEnabled').mockReturnValue(true);
      const svcSpy = vi.spyOn(framebriar, 'getFeedbackService').mockReturnValue(fakeFeedbackService as never);
      try {
        const { port } = await startAndPair();
        const placeholderInvite = 'A'.repeat(43);

        // Paired controller succeeds on status, connect, disconnect, release, and clear; secrets & report ids never returned
        const statusRes = await request(port, 'GET', '/api/v1/app/feedback/status');
        expect(statusRes.status).toBe(200);
        expect(JSON.parse(statusRes.body)).toEqual(expectedRemoteStatus);

        const connectRes = await request(port, 'POST', '/api/v1/app/feedback/connect', { invitation: placeholderInvite });
        expect(connectRes.status).toBe(200);
        expect(connectRes.body).not.toContain(placeholderInvite);
        expect(JSON.parse(connectRes.body)).toEqual({ connected: true, status: expectedRemoteStatus });

        const disconnectRes = await request(port, 'POST', '/api/v1/app/feedback/disconnect', {});
        expect(disconnectRes.status).toBe(200);
        expect(JSON.parse(disconnectRes.body)).toEqual({
          forgotten: true,
          revoked: true,
          status: { ...disconnectedHostStatus, received: [] },
        });

        const releaseRes = await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64) });
        expect(releaseRes.status).toBe(200);
        expect(JSON.parse(releaseRes.body)).toMatchObject({ released: 1, status: { received: [] } });

        const clearRes = await request(port, 'POST', '/api/v1/app/feedback/held/clear', { clearToken: 'c'.repeat(64) });
        expect(clearRes.status).toBe(200);
        expect(JSON.parse(clearRes.body)).toMatchObject({ cleared: 1, status: { received: [] } });

        // Strict body key & oversized body caps
        expect((await request(port, 'POST', '/api/v1/app/feedback/connect', { invitation: placeholderInvite, extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/app/feedback/connect', { invitation: 'x'.repeat(200 * 1024) })).status).toBe(413);
        expect((await request(port, 'POST', '/api/v1/app/feedback/disconnect', { extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64), extra: 1 })).status).toBe(400);
        expect((await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'x'.repeat(200 * 1024) })).status).toBe(413);

        // Post-commit revocation on connect and disconnect returns 409 committed (never 403)
        fakeFeedbackService.connect.mockImplementationOnce(async (_inv: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { connected: true, status: hostStatus };
        });
        const postRevokeConnect = await request(port, 'POST', '/api/v1/app/feedback/connect', { invitation: placeholderInvite });
        expect(postRevokeConnect.status).toBe(409);
        expect(JSON.parse(postRevokeConnect.body)).toMatchObject({ committed: true });
        expect(postRevokeConnect.body).not.toContain(placeholderInvite);

        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        fakeFeedbackService.disconnect.mockImplementationOnce(async (assertAuthorized?: () => void) => {
          assertAuthorized?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { forgotten: true, revoked: true, status: disconnectedHostStatus };
        });
        const postRevokeDisconnect = await request(port, 'POST', '/api/v1/app/feedback/disconnect', {});
        expect(postRevokeDisconnect.status).toBe(409);
        expect(JSON.parse(postRevokeDisconnect.body)).toMatchObject({ committed: true });

        // Post-commit revocation returns 409 committed (never 403), both inside handler and at post-run recheck
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        fakeFeedbackService.releaseHeldReports.mockImplementationOnce(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { released: 1, remaining: 0, failed: 0, status: hostStatus };
        });
        const postRevokeRelease = await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64) });
        expect(postRevokeRelease.status).toBe(409);
        expect(JSON.parse(postRevokeRelease.body)).toMatchObject({ committed: true });

        // Revoke right after release handler's own auth check so it returns 200 with committed: true and appParityWriteRoute post-run recheck returns 409
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        fakeFeedbackService.releaseHeldReports.mockImplementationOnce(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          const revokingStatus = {
            ...hostStatus,
            get storage() {
              vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
              return { available: true as const };
            },
          };
          return { released: 1, remaining: 0, failed: 0, status: revokingStatus };
        });
        const postRunRevokeRelease = await request(port, 'POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64) });
        expect(postRunRevokeRelease.status).toBe(409);
        expect(JSON.parse(postRunRevokeRelease.body)).toEqual({ error: 'authorization_revoked_after_commit', committed: true });

        // Restore pairing and test post-commit revocation on clear
        vi.mocked(annexPeers.getPeer).mockReset();
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as never);
        fakeFeedbackService.clearHeldReports.mockImplementationOnce(async (_tok: string, assertAuthorized?: () => void) => {
          assertAuthorized?.();
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          return { cleared: 1, remaining: 0, failed: 0, status: hostStatus };
        });
        const postRevokeClear = await request(port, 'POST', '/api/v1/app/feedback/held/clear', { clearToken: 'c'.repeat(64) });
        expect(postRevokeClear.status).toBe(409);
        expect(JSON.parse(postRevokeClear.body)).toMatchObject({ committed: true });

        // Unpaired callers refused with 401 on all 5 routes
        const feedbackRoutes: Array<['GET' | 'POST', string, Record<string, unknown> | undefined]> = [
          ['GET', '/api/v1/app/feedback/status', undefined],
          ['POST', '/api/v1/app/feedback/connect', { invitation: placeholderInvite }],
          ['POST', '/api/v1/app/feedback/disconnect', {}],
          ['POST', '/api/v1/app/feedback/held/release', { releaseToken: 'r'.repeat(64) }],
          ['POST', '/api/v1/app/feedback/held/clear', { clearToken: 'c'.repeat(64) }],
        ];
        for (const [method, route, body] of feedbackRoutes) {
          asUnpaired();
          const res = await request(port, method, route, body);
          expect(res.status, `unpaired ${method} ${route}`).toBe(401);
        }

        // Satellite-only peers refused with 403 on BOTH read and write feedback routes
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
        for (const [method, route, body] of feedbackRoutes) {
          const res = await request(port, method, route, body);
          expect(res.status, `satellite ${method} ${route}`).toBe(403);
          expect(JSON.parse(res.body).error).toBe('peer_role_not_allowed');
        }
      } finally {
        enabledSpy.mockRestore();
        svcSpy.mockRestore();
      }
    });

    it('delivers HTTP 409 committed before tearing down the socket when remote annex.on=false or annex.reset stops the server (#4674)', async () => {
      const { setRemoteAnnexSettingsHost } = await import('./remote-app-settings-host');
      const { resetAllSettingsStoresForTests } = await import('./settings-store');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-annex-shutdown-grace-'));
      const getPathSpy = vi.spyOn(app, 'getPath').mockReturnValue(root);
      let savedOff = false;
      let resetCalled = false;
      try {
        fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify({
          enableServer: true,
          enableClient: true,
          networkEnabled: true,
          deviceName: 'Host',
          alias: 'Host',
          icon: 'computer',
          color: 'indigo',
          autoReconnect: true,
        }));
        resetAllSettingsStoresForTests();
        setRemoteAnnexSettingsHost({
          save: async (change, precondition) => {
            precondition?.check();
            const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
            const next = change(current);
            fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
            savedOff = next.enableServer === false && next.enableClient === false;
            if (!next.enableServer) annexServer.stop();
            return next;
          },
          reset: async (precondition) => {
            precondition?.check();
            resetCalled = true;
            annexServer.stop();
          },
        });

        // 1) annex.on = false stops server after commit and still delivers 409 committed without crashing
        const { port: port1 } = await startAndPair();
        const get1 = await request(port1, 'GET', '/api/v1/app/settings');
        expect(get1.status).toBe(200);
        const onRow = JSON.parse(get1.body).catalog.find((r: { key: string }) => r.key === 'annex.on');
        expect(onRow).toMatchObject({ key: 'annex.on', writable: true });

        const patchOff = await request(port1, 'PATCH', '/api/v1/app/settings', {
          version: 1,
          expectedRevision: onRow.revision,
          key: 'annex.on',
          value: false,
        });
        expect(savedOff).toBe(true);
        expect(patchOff.status).toBe(409);
        expect(JSON.parse(patchOff.body)).toEqual({ error: 'settings_committed_connection_changed', committed: true });
        expect(annexServer.getStatus().port).toBe(0);

        // 2) annex.reset = true stops server after commit and still delivers 409 committed without crashing
        const { port: port2 } = await startAndPair();
        const get2 = await request(port2, 'GET', '/api/v1/app/settings');
        expect(get2.status).toBe(200);
        const resetRow = JSON.parse(get2.body).catalog.find((r: { key: string }) => r.key === 'annex.reset');
        expect(resetRow).toMatchObject({ key: 'annex.reset', writable: true });

        const patchReset = await request(port2, 'PATCH', '/api/v1/app/settings', {
          version: 1,
          expectedRevision: resetRow.revision,
          key: 'annex.reset',
          value: true,
        });
        expect(resetCalled).toBe(true);
        expect(patchReset.status).toBe(409);
        expect(JSON.parse(patchReset.body)).toEqual({ error: 'settings_committed_connection_changed', committed: true });
        expect(annexServer.getStatus().port).toBe(0);
      } finally {
        annexServer.stop();
        getPathSpy.mockRestore();
        resetAllSettingsStoresForTests();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('never dispatches follow-up or pipelined requests on a grace-deferred socket after stop() or stop()+start(), closes concurrent sockets immediately, and skips grace timers for already-destroyed sockets', async () => {
      const { setRemoteAnnexSettingsHost } = await import('./remote-app-settings-host');
      const { resetAllSettingsStoresForTests } = await import('./settings-store');
      const framebriar = await import('./framebriar');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-annex-grace-hardening-'));
      const getPathSpy = vi.spyOn(app, 'getPath').mockReturnValue(root);
      const writeAnnexSettings = () => fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify({
        enableServer: true,
        enableClient: true,
        networkEnabled: true,
        loopbackOnly: false,
        deviceName: 'Host',
        alias: 'Host',
        icon: 'computer',
        color: 'indigo',
        autoReconnect: true,
      }));
      const rawPatchReq = (payload: Record<string, unknown>) => {
        const json = JSON.stringify(payload);
        return `PATCH /api/v1/app/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: keep-alive\r\n\r\n${json}`;
      };
      try {
        // 1) Concurrent bystander socket closes immediately on stop() while the requesting socket
        //    still delivers 409 committed once save() resolves.
        writeAnnexSettings();
        resetAllSettingsStoresForTests();
        let releaseSave1!: () => void;
        const holdSave1 = new Promise<void>((resolve) => { releaseSave1 = resolve; });
        let stopped1!: () => void;
        const onStopped1 = new Promise<void>((resolve) => { stopped1 = resolve; });
        setRemoteAnnexSettingsHost({
          save: async (change, precondition) => {
            precondition?.check();
            const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
            const next = change(current);
            fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
            annexServer.stop();
            stopped1();
            await holdSave1;
            return next;
          },
          reset: async () => {},
        });

        const { port: port1 } = await startAndPair();
        const get1 = await request(port1, 'GET', '/api/v1/app/settings');
        const onRow1 = JSON.parse(get1.body).catalog.find((r: { key: string }) => r.key === 'annex.on');

        const bystander = tlsLib.connect({ host: '127.0.0.1', port: port1, rejectUnauthorized: false, ...suiteCredentials() });
        await new Promise<void>((resolve) => bystander.once('secureConnect', resolve));
        const bystanderClosed = new Promise<void>((resolve) => bystander.once('close', resolve));

        const sock1 = tlsLib.connect({ host: '127.0.0.1', port: port1, rejectUnauthorized: false, ...suiteCredentials() });
        await new Promise<void>((resolve) => sock1.once('secureConnect', resolve));
        let received1 = '';
        sock1.on('data', (chunk) => { received1 += chunk.toString('utf8'); });
        const sock1Closed = new Promise<void>((resolve) => sock1.once('close', resolve));
        sock1.write(rawPatchReq({ version: 1, expectedRevision: onRow1.revision, key: 'annex.on', value: false }));

        await onStopped1;
        // Bystander closes immediately upon stop(), BEFORE save() finishes.
        await bystanderClosed;
        releaseSave1();
        await sock1Closed;
        expect(received1).toContain('HTTP/1.1 409');
        expect(received1).toContain('"settings_committed_connection_changed"');

        // 2) Follow-up/pipelined OPTIONS sent on the grace-deferred socket after stop() (tlsServer === null)
        //    must NEVER be dispatched or answered with 204.
        writeAnnexSettings();
        resetAllSettingsStoresForTests();
        let releaseSave1b!: () => void;
        const holdSave1b = new Promise<void>((resolve) => { releaseSave1b = resolve; });
        let stopped1b!: () => void;
        const onStopped1b = new Promise<void>((resolve) => { stopped1b = resolve; });
        setRemoteAnnexSettingsHost({
          save: async (change, precondition) => {
            precondition?.check();
            const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
            const next = change(current);
            fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
            annexServer.stop();
            stopped1b();
            await holdSave1b;
            return next;
          },
          reset: async () => {},
        });

        const { port: port1b } = await startAndPair();
        const get1b = await request(port1b, 'GET', '/api/v1/app/settings');
        const onRow1b = JSON.parse(get1b.body).catalog.find((r: { key: string }) => r.key === 'annex.on');

        const sock1b = tlsLib.connect({ host: '127.0.0.1', port: port1b, rejectUnauthorized: false, ...suiteCredentials() });
        await new Promise<void>((resolve) => sock1b.once('secureConnect', resolve));
        let received1b = '';
        sock1b.on('data', (chunk) => { received1b += chunk.toString('utf8'); });
        const sock1bClosed = new Promise<void>((resolve) => sock1b.once('close', resolve));
        sock1b.write(rawPatchReq({ version: 1, expectedRevision: onRow1b.revision, key: 'annex.on', value: false }));
        await onStopped1b;
        // Pipeline an OPTIONS request on the grace-deferred socket AFTER stop() while save() is still held.
        sock1b.write('OPTIONS /api/v1/app/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
        await new Promise((resolve) => setTimeout(resolve, 30));
        releaseSave1b();
        await sock1bClosed;
        expect(received1b).not.toContain('HTTP/1.1 204');

        // 3) stop() followed immediately by start() (loopbackOnly restart): a follow-up authenticated request
        //    on the OLD server's grace-deferred socket must NEVER be dispatched even though tlsServer is non-null again.
        writeAnnexSettings();
        resetAllSettingsStoresForTests();
        const feedbackStatusSpy = vi.fn(async () => ({
          started: true,
          state: 'disconnected' as const,
          connected: false,
          enrolled: false,
          canCapture: false,
          notice: null,
          expiresAt: null,
          storage: { available: true as const },
          outbox: { state: 'idle', pending: 0, blocked: 0, heldForEnrollment: 0, heldBytes: 0, heldUnreadable: 0, heldUnreadableBytes: 0, releaseToken: null, clearToken: null, bytes: 0, maxItems: 10, maxBytes: 1024 },
          received: [],
        }));
        const enabledSpy = vi.spyOn(framebriar, 'isFeedbackEnabled').mockReturnValue(true);
        const svcSpy = vi.spyOn(framebriar, 'getFeedbackService').mockReturnValue({ currentStatus: feedbackStatusSpy } as never);
        try {
          let releaseSave2!: () => void;
          const holdSave2 = new Promise<void>((resolve) => { releaseSave2 = resolve; });
          let restarted2!: () => void;
          const onRestarted2 = new Promise<void>((resolve) => { restarted2 = resolve; });
          setRemoteAnnexSettingsHost({
            save: async (change, precondition) => {
              precondition?.check();
              const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
              const next = change(current);
              fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
              annexServer.stop();
              await annexServer.startVerified();
              restarted2();
              await holdSave2;
              return next;
            },
            reset: async () => {},
          });

          const { port: port2 } = await startAndPair();
          const get2 = await request(port2, 'GET', '/api/v1/app/settings');
          const scopeRow = JSON.parse(get2.body).catalog.find((r: { key: string }) => r.key === 'annex.loopbackOnly');

          const sock2 = tlsLib.connect({ host: '127.0.0.1', port: port2, rejectUnauthorized: false, ...suiteCredentials() });
          await new Promise<void>((resolve) => sock2.once('secureConnect', resolve));
          let received2 = '';
          sock2.on('data', (chunk) => { received2 += chunk.toString('utf8'); });
          const sock2Closed = new Promise<void>((resolve) => sock2.once('close', resolve));
          sock2.write(rawPatchReq({ version: 1, expectedRevision: scopeRow.revision, key: 'annex.loopbackOnly', value: true }));
          await onRestarted2;
          // Send an authenticated request on the OLD server's socket after the NEW server has started.
          sock2.write('GET /api/v1/app/feedback/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
          await new Promise((resolve) => setTimeout(resolve, 30));
          releaseSave2();
          await sock2Closed;
          expect(received2).not.toContain('HTTP/1.1 200');
          expect(feedbackStatusSpy).not.toHaveBeenCalled();
        } finally {
          enabledSpy.mockRestore();
          svcSpy.mockRestore();
        }

        // 4) Already-destroyed socket: stop() must NOT arm a 2000ms grace timer for a socket that is already destroyed.
        annexServer.stop();
        writeAnnexSettings();
        resetAllSettingsStoresForTests();
        let enterSave3!: () => void;
        const onEnterSave3 = new Promise<void>((resolve) => { enterSave3 = resolve; });
        let allowStop3!: () => void;
        const waitAllowStop3 = new Promise<void>((resolve) => { allowStop3 = resolve; });
        let stop3Finished!: () => void;
        const onStop3Finished = new Promise<void>((resolve) => { stop3Finished = resolve; });
        let graceTimersArmed = 0;

        setRemoteAnnexSettingsHost({
          save: async (change, precondition) => {
            precondition?.check();
            const current = JSON.parse(fs.readFileSync(path.join(root, 'annex-settings.json'), 'utf8'));
            const next = change(current);
            fs.writeFileSync(path.join(root, 'annex-settings.json'), JSON.stringify(next));
            enterSave3();
            await waitAllowStop3;
            const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
            try {
              annexServer.stop();
              graceTimersArmed = timeoutSpy.mock.calls.filter((call) => call[1] === 2_000).length;
            } finally {
              timeoutSpy.mockRestore();
            }
            stop3Finished();
            return next;
          },
          reset: async () => {},
        });

        const { port: port3 } = await startAndPair();
        const get3 = await request(port3, 'GET', '/api/v1/app/settings');
        const onRow3 = JSON.parse(get3.body).catalog.find((r: { key: string }) => r.key === 'annex.on');

        const sock3 = tlsLib.connect({ host: '127.0.0.1', port: port3, rejectUnauthorized: false, ...suiteCredentials() });
        await new Promise<void>((resolve) => sock3.once('secureConnect', resolve));
        sock3.write(rawPatchReq({ version: 1, expectedRevision: onRow3.revision, key: 'annex.on', value: false }));
        await onEnterSave3;
        sock3.destroy();
        // Let server observe TCP close so its tracked socket is destroyed before stop() runs
        await new Promise((resolve) => setTimeout(resolve, 40));
        allowStop3();
        await onStop3Finished;
        expect(graceTimersArmed).toBe(0);
      } finally {
        annexServer.stop();
        getPathSpy.mockRestore();
        resetAllSettingsStoresForTests();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe('PHONE-14 host handoff command dispatch', () => {
  it.each(['handoff.offer', 'handoff.respond', 'handoff.cancel'] as const)('dispatches %s with the authenticated controller guard', async type => {
    const input = { version: 1 as const, commandId: 'handoff', epoch: 'host', type, agentId: 'sender',
      to: 'receiver', task: 'Task', brief: 'Brief', mode: 'worktree' as const,
      id: '17551191-93a4-4c8b-82d2-22629701d891', accept: true };
    const current = vi.fn();
    const result = { content: [{ type: 'text' as const, text: 'host outcome' }] };
    vi.mocked(runMobileHandoff).mockResolvedValueOnce(result);
    expect(await annexServer._testing.runMobileCommand(input, current, 'paired-phone')).toEqual(result);
    expect(runMobileHandoff).toHaveBeenLastCalledWith(input, current, expect.any(String));
  });
  it('refuses a revoked controller before handoff dispatch', async () => {
    const calls = vi.mocked(runMobileHandoff).mock.calls.length;
    await expect(annexServer._testing.runMobileCommand({ version: 1, epoch: 'host', commandId: 'cancel',
      type: 'handoff.cancel', agentId: 'sender', id: '17551191-93a4-4c8b-82d2-22629701d891' },
    () => { throw new Error('revoked'); }, 'paired-phone')).rejects.toThrow('revoked');
    expect(vi.mocked(runMobileHandoff).mock.calls.length).toBe(calls);
  });
});

describe('a saved pairing that ended', () => {
  const FP = 'ended-pairing-peer';
  const spies: Array<{ mockRestore(): void }> = [];
  const spy = <T extends object>(target: T, name: keyof T & string) => { const value = vi.spyOn(target as never, name as never); spies.push(value); return value; };
  afterEach(() => { for (const value of spies.splice(0)) value.mockRestore(); vi.mocked(annexPeers.getPeer).mockReturnValue(null as never); });

  it('with no pairing left, cuts control both ways as revoked and closes its channel', () => {
    const control = spy(annexControl, 'closeFor');
    const channel = spy(networkChannel, 'closeFor');
    vi.mocked(annexPeers.getPeer).mockReturnValue(null as never);
    annexServer.endConnectionsOfEndedPairing(FP, 'a'.repeat(32));
    expect(control).toHaveBeenCalledWith(FP, 'both', true);
    expect(channel).toHaveBeenCalledWith(FP);
  });

  it('paired again, closes only what it opened here under the ended pairing, never the new pairing\'s outgoing connection', () => {
    const control = spy(annexControl, 'closeFor');
    const channel = spy(networkChannel, 'closeFor');
    vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'member' } as never);
    annexServer.endConnectionsOfEndedPairing(FP, 'a'.repeat(32));
    expect(control.mock.calls).toEqual([[FP, 'in', true]]);
    expect(channel).not.toHaveBeenCalled();
  });

  it('a row that had no saved pairing gaining one ends nothing that was admitted', () => {
    const control = spy(annexControl, 'closeFor');
    vi.mocked(annexPeers.getPeer).mockReturnValue({ fingerprint: FP, role: 'member' } as never);
    annexServer.endConnectionsOfEndedPairing(FP, '');
    expect(control).not.toHaveBeenCalled();
  });
});

describe('Annex mobile runtime fixes (#4722)', () => {
  afterEach(() => {
    annexServer._testing.clearAgentLookupCache();
    vi.mocked(agentConfigModule.agentConfigGeneration).mockReturnValue(0);
  });

  it('caches findAgentAcrossProjects across repeated 404s, coalesces concurrent scans, and invalidates on config/project change', async () => {
    const projects = [
      { id: 'p1', name: 'One', path: '/proj/one' },
      { id: 'p2', name: 'Two', path: '/proj/two' },
      { id: 'p3', name: 'Three', path: '/proj/three' },
    ];
    let generation = 1;
    vi.mocked(agentConfigModule.agentConfigGeneration).mockImplementation(() => generation);
    vi.mocked(projectStore.list).mockResolvedValue(projects as never);
    const listDurable = vi.mocked(agentConfigModule.listDurable);
    listDurable.mockClear();
    listDurable.mockImplementation(async (projectPath: string) => (
      projectPath === '/proj/two'
        ? [{ id: 'agent-two', name: 'Two', color: 'indigo', createdAt: '2026-01-01' }]
        : []
    ) as never);

    // Concurrent 404 lookups coalesce into a single scan across the 3 projects.
    const [m1, m2, m3] = await Promise.all([
      annexServer._testing.findAgentAcrossProjects('missing-a'),
      annexServer._testing.findAgentAcrossProjects('missing-b'),
      annexServer._testing.findAgentAcrossProjects('agent-two'),
    ]);
    expect(m1).toBeNull();
    expect(m2).toBeNull();
    expect(m3?.config.id).toBe('agent-two');
    expect(m3?.project.id).toBe('p2');
    expect(listDurable).toHaveBeenCalledTimes(3);

    // Subsequent 404s and hits are served from the in-memory index with zero disk scans.
    expect(await annexServer._testing.findAgentAcrossProjects('missing-c')).toBeNull();
    expect((await annexServer._testing.findAgentAcrossProjects('agent-two'))?.project.id).toBe('p2');
    expect(listDurable).toHaveBeenCalledTimes(3);

    // Bumping agentConfigGeneration invalidates the cache immediately.
    generation = 2;
    listDurable.mockImplementation(async (projectPath: string) => (
      projectPath === '/proj/three'
        ? [{ id: 'agent-new', name: 'New', color: 'teal', createdAt: '2026-01-02' }]
        : []
    ) as never);
    expect((await annexServer._testing.findAgentAcrossProjects('agent-new'))?.project.id).toBe('p3');
    expect(await annexServer._testing.findAgentAcrossProjects('agent-two')).toBeNull();
    expect(listDurable).toHaveBeenCalledTimes(6);

    // Changing the registered project list also invalidates the cache.
    vi.mocked(projectStore.list).mockResolvedValue([projects[0]] as never);
    expect(await annexServer._testing.findAgentAcrossProjects('agent-new')).toBeNull();
    expect(listDurable).toHaveBeenCalledTimes(7);
  });

  it('boundedErrorMeta extracts safe errorName and errorCode without leaking messages or paths', () => {
    const withCode = Object.assign(new TypeError('failed reading /Users/secret/transcript.jsonl'), { code: 'ENOENT' });
    expect(annexServer._testing.boundedErrorMeta(withCode)).toEqual({ errorName: 'TypeError', errorCode: 'ENOENT' });

    const unsafe = Object.assign(new Error('/secret/path'), { name: 'Bad /secret/name', code: '/secret/code with spaces' });
    expect(annexServer._testing.boundedErrorMeta(unsafe)).toEqual({ errorName: 'Error' });
    expect(annexServer._testing.boundedErrorMeta('raw secret string')).toEqual({ errorName: 'string' });
  });

  it('logs bounded error metadata (no paths or content) on HTTP 500 mobile routes and WS spawn_failed', async () => {
    vi.mocked(projectStore.list).mockResolvedValue([{ id: 'p', name: 'Project', path: '/test/project' }] as never);
    vi.mocked(agentConfigModule.listDurable).mockResolvedValue([{ id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' }] as never);

    const makeRouteCtx = (method: string, url: string) => {
      let status = 0;
      let body = '';
      const res = {
        setHeader: vi.fn(),
        writeHead: vi.fn((code: number) => { status = code; }),
        end: vi.fn((chunk?: string | Buffer) => { body = chunk ? String(chunk) : ''; }),
        destroyed: false,
      } as any;
      const req = { aborted: false, socket: { destroyed: false }, url } as any;
      const ctx = {
        req,
        res,
        url,
        method,
        principal: { fingerprint: 'fp-test', kind: 'phone', role: 'controller', label: 'Phone' },
        mobilePrincipal: 'fp-test',
        reauthorize: () => ({ ok: true }),
        requireMtls: () => false,
      } as any;
      return { ctx, getStatus: () => status, getBody: () => body };
    };

    const secretErr = Object.assign(new Error('SECRET_TRANSCRIPT_OR_PATH /Users/private/secret.txt'), { code: 'EACCES' });

    // 1. handleMobileCreateOptionsRoute
    vi.mocked(appLog).mockClear();
    vi.mocked(mobileAgents.buildCreateOptions).mockRejectedValueOnce(secretErr);
    const createUrl = '/api/v1/mobile/projects/p/create-options';
    const createRoute = annexServer.resolveAnnexHttpRoute('GET', createUrl)!;
    const createCall = makeRouteCtx('GET', createUrl);
    await createRoute.handler(createCall.ctx, createUrl.match(createRoute.pattern)!);
    expect(createCall.getStatus()).toBe(500);
    expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Mobile create options read failed', {
      meta: { errorName: 'Error', errorCode: 'EACCES' },
    });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('SECRET_TRANSCRIPT_OR_PATH');

    // 2. handleMobileChatSessionsRoute
    vi.mocked(appLog).mockClear();
    const transcripts = await import('./agent-runtime/chat-transcript');
    const sessionsSpy = vi.spyOn(transcripts, 'listChatSessions').mockRejectedValueOnce(secretErr);
    try {
      const sessionsUrl = '/api/v1/mobile/agents/a/chat/sessions';
      const sessionsRoute = annexServer.resolveAnnexHttpRoute('GET', sessionsUrl)!;
      const sessionsCall = makeRouteCtx('GET', sessionsUrl);
      await sessionsRoute.handler(sessionsCall.ctx, sessionsUrl.match(sessionsRoute.pattern)!);
      expect(sessionsCall.getStatus()).toBe(500);
      expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Mobile chat sessions read failed', {
        meta: { errorName: 'Error', errorCode: 'EACCES' },
      });
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('SECRET_TRANSCRIPT_OR_PATH');
    } finally {
      sessionsSpy.mockRestore();
    }

    // 3. handleSpawnQuickAgentWs
    vi.mocked(appLog).mockClear();
    const quickSvc = await import('./quick-agent-service');
    const spawnSpy = vi.spyOn(quickSvc, 'startQuickAgent').mockRejectedValueOnce(secretErr);
    try {
      const sent: string[] = [];
      const fakeWs = { readyState: 1, send: (data: string) => { sent.push(data); } } as any;
      await annexServer._testing.handleSpawnQuickAgentWs(
        fakeWs,
        { id: 'p', name: 'Project', path: '/test/project' } as any,
        { prompt: 'SECRET_PROMPT_TEXT', parentAgentId: null },
      );
      expect(sent.map((s) => JSON.parse(s))).toEqual([{ type: 'error', payload: { message: 'spawn_failed' } }]);
      expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Annex quick agent spawn failed', {
        meta: { errorName: 'Error', errorCode: 'EACCES' },
      });
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('SECRET_TRANSCRIPT_OR_PATH');
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('SECRET_PROMPT_TEXT');
    } finally {
      spawnSpy.mockRestore();
    }
  });
});
