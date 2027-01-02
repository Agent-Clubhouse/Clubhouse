import { JPEG_2X3, pngFixture } from '../../shared/chat/media.fixtures';
import fileAttachmentsContract from '../../../test/fixtures/annex-mobile/file-attachments-v1.json';
import receivedArtifactPreviewsContract from '../../../test/fixtures/annex-mobile/received-artifact-previews-v1.json';
import projectFilesContract from '../../../test/fixtures/annex-mobile/project-files-v1.json';
import helperFollowUpContract from '../../../test/fixtures/annex-mobile/helper-follow-ups.json';
import approvalDigestParity from '../../../specs/fixtures/grant-approval-digest-parity.json';
import { connectionApprovalView, reviewApprovalView } from '../../shared/approval-routing';
import { serializeAnnexClientHeader } from '../../shared/annex-client-info';
import commandReceiptContract from '../../../test/fixtures/annex-mobile/command-receipts-v1.json';
import clientInfoContract from '../../../test/fixtures/annex-mobile/client-info-v1.json';
/**
 * Canonical Annex mobile protocol fixtures (test/fixtures/annex-mobile/).
 *
 * Drives the real annex-server, mobile-control, mobile-agents,
 * mobile-helper-requests, mobile-attachments and chat echo code over pinned
 * mTLS and the WebSocket handler, and records every message the phone sees or
 * sends. Only the leaves (disk, git, CLIs, PTYs) are faked. The phone vendors
 * these files and decodes each one in its own contract tests, so a change
 * here is a protocol change: see docs/mobile-control-v1.md#contract-fixtures.
 *
 * `npm run fixtures:annex-mobile` rewrites the files; this suite (and
 * `npm run fixtures:annex-mobile -- --check`) fails when they are stale.
 */
import { detailsLeaf } from './__test-utils__/mobile-paired-controls-mocks';
import { controlsDraft, controlsSetup, controlsSkill, controlsTemplate } from './__test-utils__/mobile-paired-controls-fixture';
import { DELETE_REVIEW_MODE, FILE_OFFER_REVIEW_MODE, GRANT_CHANGE_REVIEW_MODE } from '../../shared/approval-features';
import { hasSavePatchReview } from '../../shared/delete-agents';
import { MOBILE_PAIRED_CONTROLS } from '../../shared/mobile-paired-controls';
import { isRemoteAgentDetails } from '../../shared/remote-agent-details';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { CodexCliProvider } from '../orchestrators/codex-cli-provider';
import { noteSessionCaptureFailure, clearSessionCaptures } from './session-capture-barrier';
import { _resetProviderQuotaForTesting, noteProviderFailure } from './provider-quota';
import { readUsageSummary } from './usage-summary';
import { _forgetSentPermissionsForTest } from './annex-chat-bounds';
import { noteRoutingPolicyChanged } from './helper-routing-changes';
import { _settleHelperRoutingForTesting } from './helper-routing';
import type { HelperStartWarning } from '../../shared/helper-routing';
import { QUOTA_STALE_MS, quotaRefetchDelaySeconds } from '../../shared/helper-routing';
import { catppuccinMocha } from '../../renderer/themes/catppuccin-mocha';
import { CLAUDE_WORKING_WINDOW_NOTE } from '../../shared/context-window';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { app } from 'electron';
import { cleanupMessageFiles, storeMessageFile, isExpiredMessageFile, MESSAGE_FILE_RETENTION_MS } from './clubhouse-mcp/tools/message-file-store';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import https from 'https';
import tls from 'tls';
import { EventEmitter } from 'events';

const richContent = vi.hoisted(() => ({ enabled: true }));
const handoffReads = vi.hoisted(() => ({ list: vi.fn(), targets: vi.fn() }));
vi.mock('./mobile-handoff-reads', () => ({ listMobileHandoffs: handoffReads.list, mobileHandoffTargets: handoffReads.targets }));
// Real role protocol/state machine with only native capture/apply leaves replaced.
const roleLeaf = vi.hoisted(() => ({ mode: 'off' as 'allow' | 'ask' | 'off', generation: 0, beforeCapture: undefined as undefined | (() => void) }));
vi.mock('./human-group-roles', async original => {
  const actual = await original<typeof import('./human-group-roles')>();
  return { ...actual, humanGroupRoles: actual.createHumanGroupRoles({
    capture: async id => {
      roleLeaf.beforeCapture?.();
      const generation = roleLeaf.generation;
      return { key: String(generation), view: { groupProjectId: id, own: { deliver: 'off', wake: 'off', actions: 'off' },
        holders: [{ agentId: 'durable_sleepy', lead: roleLeaf.mode, admin: 'off' }] }, members: ['durable_sleepy'],
      check: () => { if (roleLeaf.generation !== generation) throw new actual.HumanGroupRolesError('group_roles_stale'); },
      prepare: async () => {}, preparedRevision: () => {} };
    },
    exclusive: async (_id, work) => work(),
    apply: async (change, prepared, precondition) => {
      await precondition.prepare?.(); precondition.check(); prepared('native-grants-v2'); roleLeaf.mode = change.mode;
    },
    observed: () => ({ lead: roleLeaf.mode, admin: 'off', revision: 'native-grants-v2' }),
  }) };
});
const W = vi.hoisted(() => ({
  projects: [] as Array<Record<string, unknown>>,
  durables: {} as Record<string, Array<Record<string, any>>>,
  running: new Set<string>(),
  /** Shells' folders, by session id, for the reattach fixtures (#3843). */
  shellCwds: new Map<string, string>(),
  revert: new Set<string>(),
  transcripts: {} as Record<string, unknown[]>,
  sessions: {} as Record<string, unknown[]>,
  projectsThrow: false,
  guidedAvailable: false,
  providerPlatform: 'darwin' as string,
  providerV2Flushes: 0,
  providerV2Writes: 0,
  providerV2Mode: 'created' as 'created' | 'exit' | 'pre_fail' | 'post_fail',
  providerV2Calls: 0,
  providerV2BeforeSpawn: undefined as undefined | (() => void),
  providerV2BeforeEffect: undefined as undefined | (() => void),
  providerV2BeforeAck: undefined as undefined | (() => void),
  providerV2AfterCommit: undefined as undefined | (() => void),
  providerV2Wrapper: undefined as undefined | Record<string, unknown>,
  providerV2SettingsUnreadable: false,
  providerV2CommitError: false,
  providerV2SavedReadFailed: false,
  providerV2RetainPreparation: false,
  providerV2PrimaryReadable: true,
  policyRegistrationMissing: false,
  policyBeforeRegistration: undefined as undefined | (() => void),
  providerV2Identity: null as string | null,
  providerV2Efforts: ['low', 'high'] as string[],
  providerV2Catalog: 'current' as 'current' | 'fallback' | 'unavailable' | 'expired',
  stopFails: false,
  iconsUnavailable: false,
  iconDir: null as string | null,
  spawnShellError: null as string | null,
  ptyWriteRestarting: false,
  ptyData: [] as Array<(id: string, data: string, seq: number) => void>,
  ptyExit: [] as Array<(id: string, code: number) => void>,
  peers: new Map<string, any>(),
  tls: null as null | Record<string, unknown>,
  tlsFingerprint: '',
  helperStart: 'approve' as 'approve' | 'blocked' | 'refused' | 'no_valid_mapping' | 'no_candidate' | 'auto_off' | 'warned',
  presets: {} as Record<string, Record<string, { model: string; effort: string | null }>>,
  presetsRevision: 0,
  copilotAuto: true,
  autoHelpers: false,
  projectDefaults: {} as Record<string, unknown>,
  helperStartRefusals: 0,
  providers: {} as Record<string, any>,
  dispose: { ok: true } as Record<string, unknown>,
  projectStateReady: true,
  finishedReady: true,
  // The app-wide Dispatcher (#2533): off unless a test turns it on.
  dispatcher: { enabled: false, running: false },
  dispatcherRequestsUnderWay: 0,
  // Settings > Dispatcher's own values (#3206): Behavior, Choose models yourself and the personality.
  dispatcherSettings: null as null | { level: string; models: Record<string, unknown>; personality: { preset: string; text: string } },
  dispatcherListeners: new Set<(state: any) => void>(),
  // What the CLI offers for the model (#2660); a case sets it, else Claude's.
  contextOptions: null as null | Record<string, unknown>,
  canvases: null as unknown[] | null,
  // Lasting grants a phone's Allow saved (#3205), and whether saving one fails.
  grantSaves: [] as unknown[],
  grantSaveFails: false,
  updateStatus: { state: 'idle', availableVersion: null, downloadProgress: 0, error: null } as import('../../shared/types').UpdateStatus,
  updateUnsupported: 'This is a development build. Update it from the desktop.' as string | null,
  updateListeners: new Set<() => void>(),
  updateWorking: [] as import('../../shared/types').LiveAgentInfo[],
  updateCheck: vi.fn(async (_manual: boolean) => {}),
  updateApply: vi.fn(async () => { throw new Error('The fixture installer refused.'); }),
}));
const DISPATCHER_PATH = vi.hoisted(() => '/Users/me/.clubhouse/dispatcher');
const NOW_FOR_MOCKS = vi.hoisted(() => 1_800_000_000_000);

vi.mock('./auto-update-service', async (original) => ({
  ...await original<typeof import('./auto-update-service')>(),
  checkForUpdates: W.updateCheck,
  getStatus: () => ({ ...W.updateStatus }),
  getSelfUpdateUnsupportedReason: () => W.updateUnsupported,
  getReadyUpdateProblem: () => null,
  preflightUpdate: async () => {}, // OS prerequisites belong to the isolated updater fixtures, not this wire producer.
  // Canonical wire fixtures are platform-neutral. Linux OS interaction notices
  // are asserted against the real updater in the Linux-only mocked suites.
  getUpdateInstallNotice: () => null,
  onStatusChanged: (l: () => void) => { W.updateListeners.add(l); return () => W.updateListeners.delete(l); },
}));
vi.mock('./restart-session-service', () => ({ getLiveAgentsForUpdate: () => W.updateWorking }));
vi.mock('./update-restart-service', () => ({ applyUpdateRestart: W.updateApply, resolveAgentForUpdate: vi.fn() }));

vi.mock('./dispatcher/dispatcher-service', () => {
  const config = () => (W.durables[DISPATCHER_PATH] ?? [])[0] ?? null;
  const enabled = () => W.dispatcher.enabled;
  const state = () => ({ enabled: enabled(), flagOn: true, savedOn: W.dispatcher.enabled, classic: false, offReason: enabled() ? null : 'switch_off', running: W.dispatcher.running, agentId: config()?.id ?? null,
    path: config() ? DISPATCHER_PATH : null, config: config() ? { ...config() } : null,
    // Phones see the Dispatcher's chat (#3036); here the one record stands for it, so the contract is unchanged.
    chatAgentId: config()?.id ?? null, chatPath: config() ? DISPATCHER_PATH : null, chatRunning: W.dispatcher.running, requestsUnderWay: W.dispatcherRequestsUnderWay,
    behavior: { level: W.dispatcherSettings!.level, provider: config()?.orchestrator ?? null, auto: { ready: true } },
    models: W.dispatcherSettings!.models, personality: W.dispatcherSettings!.personality });
  const changed = () => { for (const l of W.dispatcherListeners) l(state()); };
  return {
    DISPATCHER_NAME: 'Dispatcher',
    getDispatcherPath: () => DISPATCHER_PATH,
    getDispatcherChatPath: () => DISPATCHER_PATH,
    getDispatcherChatConfig: () => (config() ? { ...config() } : null),
    isDispatcherAgentId: (id?: string | null) => !!id && id === config()?.id,
    isDispatcherChatAgentId: (id?: string | null) => !!id && id === config()?.id,
    getDispatcherAgentId: () => config()?.id ?? null,
    getDispatcherChatAgentId: () => config()?.id ?? null,
    isDispatcherEnabled: enabled,
    getDispatcherState: state,
    onDispatcherChanged: (l: (s: unknown) => void) => { W.dispatcherListeners.add(l); return () => W.dispatcherListeners.delete(l); },
    setDispatcherEnabled: async (on: boolean) => {
      W.dispatcher.enabled = on;
      for (const l of W.dispatcherListeners) l(state());
      return state();
    },
    // dispatcher-service's own rules are its tests'; these keep what they were given.
    getDispatcherSwitchGeneration: () => 0,
    setDispatcherBehavior: async (level: string) => { W.dispatcherSettings!.level = level; changed(); return state(); },
    setDispatcherPersonality: async (personality: { preset: string; text: string }) => { W.dispatcherSettings!.personality = personality; changed(); return state(); },
    setDispatcherModels: async (update: Record<string, unknown>) => {
      const models = W.dispatcherSettings!.models;
      if ('byHand' in update) {
        const pick = { provider: config()?.orchestrator ?? 'claude-code', model: config()?.model ?? 'default', effort: null, contextWindow: null };
        W.dispatcherSettings!.models = { byHand: update.byHand, chat: models.chat ?? pick, work: models.work ?? pick };
      } else {
        if (!models.byHand) throw new Error('Turn on Choose models yourself first.');
        const { role, ...fields } = update as { role: 'chat' | 'work' };
        W.dispatcherSettings!.models = { ...models, [role]: { ...(models[role] as object), ...fields } };
      }
      changed();
      return state();
    },
  };
});
// The services count clears and forgets, which a confirmation is bound to, with the memory as it is (#3206).
vi.mock('./dispatcher/dispatcher-clear-chat', () => {
  let clears = 0;
  return { startDispatcherFresh: async () => ({ work: 'next_start' }), clearDispatcherChat: async () => { clears++; return { cleared: 'next_start' }; }, getClearChatGeneration: () => clears };
});
vi.mock('./dispatcher/dispatcher-forget', () => {
  let forgets = 0;
  return {
    forgetEverything: async () => { forgets++; return { removed: 1, heldNews: 0 }; },
    getForgetGeneration: () => forgets,
    forgetScopeFingerprint: async () => (forgets ? 'scope-after-forget' : 'scope-before-forget'),
    readForgetPlan: async () => ({ fingerprint: forgets ? 'scope-after-forget' : 'scope-before-forget' }),
  };
});
vi.mock('./dispatcher/dispatcher-usage', () => ({
  getDispatcherUsageSplit: () => ({
    day: '2027-01-15',
    conversations: { turns: 4, turnsWithoutUsage: 0, input: 182000, cachedInput: 120000, cacheWrite: 9000, output: 6400, reasoning: 0, costUsd: 0.42, costIsEstimate: true },
    background: { turns: 2, turnsWithoutUsage: 1, input: 21000, cachedInput: 0, cacheWrite: 0, output: 900, reasoning: 0, costUsd: 0.03, costIsEstimate: true },
  }),
}));
vi.mock('./dispatcher/dispatcher-settings', () => ({
  // Nothing saved: Behavior gives the models, so Choose models yourself (#3191) is off.
  getSettings: () => ({}),
  isDispatcherEnabled: () => W.dispatcher.enabled,
  dispatcherEnablement: () => ({
    savedOn: W.dispatcher.enabled,
    enabled: W.dispatcher.enabled,
    reason: W.dispatcher.enabled ? null : 'switch_off',
  }),
}));

vi.mock('./agent-runtime/chat-files', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agent-runtime/chat-files')>();
  return {
  ...actual,
  statChatPaths: async (_agentId: string, paths: string[]) => paths.map((candidate) => candidate === 'docs/guide.md'
    ? { path: candidate, exists: true, kind: 'text', size: 1234, name: 'guide.md' }
    : { path: candidate, exists: false, reason: 'missing' }),
  readChatFilePreview: async (_agentId: string, candidate: string) => {
    if (candidate.includes(`${path.sep}message-deliveries${path.sep}`)) return actual.readChatFilePreview(_agentId, candidate);
    if (candidate === 'docs/old.md') throw new actual.ChatFileAccessError('not_found');
    if (candidate.startsWith('//')) throw new actual.ChatFileAccessError('not_allowed');
    return { kind: 'text', name: 'README.md', text: '# App' };
  },
  agentFolders: async () => ['/work/app/.clubhouse/agents/planner', '/work/app'],
  // Chat links (#3208): what desktop resolution answers for each href the phone sends.
  inspectChatLink: async (_agentId: string, href: string) => (({
    'docs/guide.md#setup': { type: 'file', path: '/work/app/docs/guide.md', kind: 'text', size: 1234 },
    'docs/C++ notes.md': { type: 'file', path: '/work/app/docs/C++ notes.md', kind: 'text', size: 88 },
    'docs/screenshot.png': { type: 'file', path: '/work/app/docs/screenshot.png', kind: 'image', size: 48213 },
    'docs': { type: 'directory', path: '/work/app/docs' },
    'docs/': { type: 'directory', path: '/work/app/docs' },
    'Release%20Notes/': { type: 'directory', path: '/work/app/Release Notes' },
    '//fileserver/share/notes.md': { type: 'not_allowed' },
  } as Record<string, unknown>)[href] ?? { type: 'missing' }),
}; });
// The folders those links name: listed from here, not the disk.
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const FOLDERS: Record<string, Array<{ name: string; kind: string; size?: number }>> = {
    '/work/app/docs': [{ name: 'images', kind: 'dir' }, { name: 'latest.md', kind: 'link' }, { name: 'guide.md', kind: 'file', size: 1234 }, { name: 'screenshot.png', kind: 'file', size: 48213 }],
    '/work/app/Release Notes': [],
  };
  const folder = (p: unknown) => (typeof p === 'string' ? FOLDERS[p.split('\\').join('/').replace(/^[A-Za-z]:/, '')] : undefined);
  return {
    ...actual,
    opendir: async (p: string, ...rest: unknown[]) => {
      const entries = folder(p);
      if (!entries) return (actual.opendir as (...a: unknown[]) => unknown)(p, ...rest);
      return (async function* () {
        for (const e of entries) yield { name: e.name, isDirectory: () => e.kind === 'dir', isFile: () => e.kind === 'file', isSymbolicLink: () => e.kind === 'link' };
      })();
    },
    lstat: async (p: string, ...rest: unknown[]) => {
      const entry = folder(path.dirname(p))?.find((e) => e.name === path.basename(p));
      if (entry) return { size: entry.size ?? 0 };
      return (actual.lstat as (...a: unknown[]) => unknown)(p, ...rest);
    },
  };
});
vi.mock('./experimental-settings', () => ({ getSettings: () => ({ richChatContent: richContent.enabled }), isGraduatedFeatureOn: () => richContent.enabled, saveSettings: () => {} }));
vi.mock('./agent-runtime/checkpoint-tracker', async (importOriginal) => ({
  ...await importOriginal<typeof import('./agent-runtime/checkpoint-tracker')>(),
  isRevertRunning: async (id: string) => W.revert.has(id),
}));
vi.mock('./agent-runtime/chat-transcript', async (importOriginal) => {
  const folds = await import('../../shared/chat/session-folds');
  type Page = import('../../shared/chat/runtime').RuntimeTranscriptPage;
  type PageOptions = import('../../shared/chat/runtime').RuntimeTranscriptPageOptions;
  type Event = import('../../shared/chat').ChatEvent;
  return {
    ...await importOriginal<typeof import('./agent-runtime/chat-transcript')>(),
    readChatTranscript: async (agentId: string) => W.transcripts[agentId] ?? [],
    // The ranged reads (#4449) over the same in-memory transcripts: the session's events,
    // filtered as a page asks, with its fold. The routes cut them to a page as before.
    readChatTranscriptPage: async (agentId: string, opts: PageOptions): Promise<Page> => {
      const all = (W.transcripts[agentId] ?? []) as Event[];
      const id = opts.sessionId ?? all[all.length - 1]?.sessionId;
      const session = all.filter((e) => e.sessionId === id);
      const shown = session.map((e) => (opts.shown ? opts.shown(e) : e)).filter((e): e is Event => !!e && (opts.beforeSeq === undefined || e.seq < opts.beforeSeq));
      const fold = folds.chatSessionFold();
      if (opts.whole) for (const e of session) if (folds.SESSION_FOLD_TYPES.has(e.type)) folds.foldChatSession(fold, e);
      return { sessionId: id ?? null, lastSeq: session[session.length - 1]?.seq, events: shown, ...(opts.whole && { fold }) };
    },
    readChatTranscriptEvent: async (agentId: string, opts: { sessionId?: string; eventSessionId: string; seq: number }) => (
      opts.sessionId !== undefined && opts.sessionId !== opts.eventSessionId ? undefined
        : ((W.transcripts[agentId] ?? []) as Event[]).find((e) => e.sessionId === opts.eventSessionId && e.seq === opts.seq)),
    listChatSessions: async (agentId: string) => W.sessions[agentId] ?? [],
  };
});
vi.mock('./project-state-store', async () => {
  const shared = await import('../../shared/project-state');
  let state = shared.DEFAULT_PROJECT_STATE;
  let writer: ((op: import('../../shared/project-state').ProjectStateOp, before: import('../../shared/project-state').ProjectState) => void) | null = null;
  const listeners = new Set<(change: unknown) => void>();
  return {
    isProjectStateReady: () => W.projectStateReady,
    getProjectState: () => state,
    onProjectStateChange: (l: (change: unknown) => void) => { listeners.add(l); return () => listeners.delete(l); },
    applyProjectStateChange: (op: import('../../shared/project-state').ProjectStateOp) => {
      // As the real store: an accepted Pin or Mark inactive goes to linked copies too.
      const refused = op.type === 'setInactive' && op.inactive && state.pinnedProjectIds.includes(op.projectId);
      if (writer && (op.type === 'setPinned' || op.type === 'setInactive') && !refused) writer(op, state);
      const next = shared.applyProjectStateOp(state, op);
      if (next === state) return false;
      state = next;
      for (const l of listeners) l({ state, acked: {} });
      return true;
    },
    setLinkedProjectStateWriter: (w: typeof writer) => { writer = w; },
    reprojectProjectState: (project: (s: typeof state) => typeof state) => {
      const next = project(state);
      if (next === state) return false;
      state = next;
      for (const l of listeners) l({ state, acked: {} });
      return true;
    },
    setForTests: (next: import('../../shared/project-state').ProjectState) => { state = next; },
  };
});
vi.mock('./finished-quick-agents-store', async () => {
  const shared = await import('../../shared/finished-quick-agents');
  let state: import('../../shared/finished-quick-agents').FinishedQuickAgents = {};
  const listeners = new Set<(change: unknown) => void>();
  return {
    isFinishedQuickAgentsReady: () => W.finishedReady,
    getFinishedQuickAgents: () => state,
    onFinishedQuickAgentsChange: (l: (change: unknown) => void) => { listeners.add(l); return () => listeners.delete(l); },
    applyFinishedQuickAgentChange: (op: import('../../shared/finished-quick-agents').FinishedQuickAgentOp) => {
      const next = shared.applyFinishedQuickAgentOp(state, op);
      if (next === state) return false;
      state = next;
      for (const l of listeners) l({ state, acked: {} });
      return true;
    },
    setForTests: (next: import('../../shared/finished-quick-agents').FinishedQuickAgents) => { state = next; },
  };
});
vi.mock('./annex-client-info', async () => {
  const { default: contract } = await import('../../../test/fixtures/annex-mobile/client-info-v1.json');
  return { localAnnexClientInfo: () => contract.json.capabilities.client };
});

// Real sockets on loopback only; never advertise fixtures on the LAN.
// Membership has its own tests (annex-network-membership.test.ts).
// Membership has its own tests; here it answers with a fixed network, so the fixtures are the same every run.
const NET = vi.hoisted(() => {
  const record = (fp: string, name: string, kind: 'desktop' | 'phone', extra: Record<string, unknown> = {}) => ({
    fingerprint: fp, publicKey: '<base64 Ed25519 SPKI DER>', certFingerprint: Array(32).fill(kind === 'phone' ? 'EF' : 'CD').join(':'),
    ...(kind === 'desktop' && { certPem: '-----BEGIN CERTIFICATE-----\n<base64 DER>\n-----END CERTIFICATE-----\n' }),
    name, icon: kind === 'phone' ? 'iphone' : 'computer', color: 'indigo', kind,
    hosts: kind === 'desktop' ? ['192.168.1.9', 'studio.tail1234.ts.net'] : [], ...(kind === 'desktop' && { port: 7432 }),
    joinedAt: '2026-11-08T10:00:00.000Z', ...extra,
  });
  // Real-format fingerprints, so a phone can send these records back exactly as listed.
  const self = record(Array(16).fill('aa').join(':'), 'Studio', 'desktop', { pairingId: '6f1c2a3e-0000-4000-8000-00000000aaaa' });
  return {
    self,
    network: { members: [self, record(Array(16).fill('11').join(':'), 'Travel laptop', 'desktop', { pairingId: '6f1c2a3e-0000-4000-8000-000000001111' }), record(Array(16).fill('ef').join(':'), 'Mason’s iPhone', 'phone', { pairingId: '6f1c2a3e-0000-4000-8000-00000000efef' })], removals: [{ fingerprint: Array(16).fill('55').join(':'), removedAt: '2026-11-08T12:00:00.000Z', pairingId: '6f1c2a3e-0000-4000-8000-000000005555', joinedAt: '2026-11-05T09:00:00.000Z' }] },
    vouched: { added: [Array(16).fill('dd').join(':')], skipped: [{ fingerprint: Array(16).fill('11').join(':'), reason: 'member' }] },
    onChange: null as null | (() => void),
  };
});
const LINK_REPLICA = vi.hoisted(() => ({ store: undefined as import('./project-links-store').ProjectLinksStore | undefined }));
vi.mock('./project-links-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./project-links-store')>();
  LINK_REPLICA.store = new actual.ProjectLinksStore({
    read: () => ({ version: 1, records: [], migrated: [] }), save: async () => {},
    self: () => NET.self.fingerprint, legacyMirror: () => undefined, now: () => 1_800_000_000_000,
  });
  return { ...actual, projectLinksStore: () => LINK_REPLICA.store!, hydrateProjectLinks: () => LINK_REPLICA.store!.migrate() };
});
const LINKED_REPLICA = vi.hoisted(() => ({ store: undefined as import('./linked-project-state-store').LinkedProjectStateStore | undefined }));
vi.mock('./linked-project-state-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./linked-project-state-store')>();
  LINKED_REPLICA.store = new actual.LinkedProjectStateStore({ read: () => ({ version: 1, records: [] }), save: async () => {} });
  return { ...actual, linkedProjectStateStore: () => LINKED_REPLICA.store! };
});
vi.mock('./annex-network-membership', () => ({
  unknownPeerReason: () => 'unknown',
  noteLocalJoin: vi.fn(),
  // Pairing ids (#3107): fixed, so answers and fixtures don't change from run to run.
  ownPairing: vi.fn(() => undefined),
  readPairing: (v: { id?: unknown; joinedAt?: unknown } | null | undefined) => (v && typeof v.id === 'string' && typeof v.joinedAt === 'string' ? { id: v.id, joinedAt: v.joinedAt } : undefined),
  pairingForJoiner: vi.fn((_fp: string, offered?: { id: string; joinedAt: string }) => offered ?? { id: '6f1c2a3e-0000-4000-8000-00000000a001', joinedAt: '2026-11-08T10:00:00.000Z' }),
  ensureOwnPairing: vi.fn(() => ({ id: '6f1c2a3e-0000-4000-8000-00000000aaaa', joinedAt: '2026-11-01T09:00:00.000Z' })),
  adoptOwnPairing: vi.fn(),
  refusesNewMember: vi.fn(() => false),
  noteLocalRemoval: vi.fn(),
  currentView: (to?: string) => (to === undefined ? NET.network : { members: [NET.self], removals: [] }),
  vouchFromPhone: vi.fn(() => NET.vouched),
  onMembershipChanged: (listener: () => void) => { NET.onChange = listener; return () => { NET.onChange = null; }; },
}));

vi.mock('./annex-network-profile', async (importOriginal) => ({
  ...await importOriginal<typeof import('./annex-network-profile')>(),
  annexNetworkProfile: () => ({ host: '127.0.0.1' as const, advertise: false }),
}));
vi.mock('bonjour-service', () => ({ default: class { publish() { return { stop() {} }; } destroy() {} } }));
vi.mock('./log-service', () => ({ appLog: () => {} }));
// Real images through the real code. Each icon name gets a PNG of its own, a valid one with its name in a text
// chunk, so the fixtures' bytes, hashes and sizes describe something a phone can decode. A "path" here ends in the name.
const VALID_PNG_BASE64 = vi.hoisted(() => 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==');
vi.mock('./icon-images', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./icon-images')>();
  const [nodeFs, nodeOs, nodePath, zlib] = await Promise.all([import('fs'), import('os'), import('path'), import('zlib')]);
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'annex-contract-icons-'));
  W.iconDir = dir;
  const iconPng = (name: string) => {
    const valid = Buffer.from(VALID_PNG_BASE64, 'base64');
    const body = Buffer.from(`tEXticon\0${name}`, 'latin1');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length - 4);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([valid.subarray(0, 33), length, body, crc, valid.subarray(33)]);
  };
  return {
    ...actual,
    readIconImage: async (file: string) => {
      if (W.iconsUnavailable) return actual.ICON_TEMPORARILY_UNAVAILABLE;
      const name = file.split('|')[1];
      const real = nodePath.join(dir, name);
      if (!nodeFs.existsSync(real)) nodeFs.writeFileSync(real, iconPng(name));
      return actual.readIconImage(real);
    },
  };
});
vi.mock('./remote-project-management', () => ({ manageRemoteProject: async (_principal: unknown, operation: string, _projectId: unknown, input: Record<string, unknown>) => operation === 'defaults' ? { status: 'completed', computer: 'Studio', defaults: { agentDefaults: { sourceControlProvider: 'github' }, wrapper: null, catalog: [], defaultMcps: [], catalogSnapshot: null } } : operation === 'imports' ? { status: 'completed', computer: 'Studio', imports: [] } : ['reset', 'save-defaults', 'cancel-import'].includes(operation) ? { status: 'needs_approval', computer: 'Studio', requestId: 'gr_project_maintenance', message: 'Review the host effect, then retry the same operation.' } : operation === 'reset-preview' ? { status: 'completed', computer: 'Studio', reset: { projectId: 'proj_app', projectName: 'App', path: '/projects/app', exists: true, files: ['agents.json'], totalFiles: 1, truncated: false, digest: 'example-reviewed-digest', effects: 'Permanently delete .clubhouse, then close the registration.' } } : input.path === '/projects/empty-host' ? { status: 'queued', computer: 'Studio', requestId: 'gr_empty_host', message: 'Review queued; app-owned placement is pending (#3990). Nothing has changed.' } : operation === 'add'
  ? { status: 'needs_approval', computer: 'Studio', requestId: 'gr_project_add', preview: { path: '/projects/chosen' }, message: 'Review in Needs you, then retry the same operation.' }
  : { status: 'completed', computer: 'Studio', message: 'Project closed. Files and agents are untouched; re-add the folder to restore it.' } }));
vi.mock('./project-store', () => ({
  projectRegistryMutationState: () => ({ generation: 0, pending: false }),
  list: async () => { if (W.projectsThrow) throw new Error('disk gone'); return W.projects; },
  // Not in memory, like the agents (peekCachedDurableConfigs).
  peekListedProjects: () => undefined,
  peekProjectsChecked: async () => ({ readable: !W.projectsThrow, projects: W.projectsThrow ? [] : W.projects }),
  readIconData: async (icon: string) => (icon ? 'data:image/png;base64,iVBORw0KGgo=' : null),
  onProjectsChanged: () => () => {},
  iconFilePath: async (icon: string) => (icon ? `iVBORw0KGgo=|${icon}` : null),
}));
// Registry I/O is modeled by W in this protocol fixture, including the quick-start identity receipt.
vi.mock('./read-only-agent-target-witness', async original => ({
  ...await original<typeof import('./read-only-agent-target-witness')>(),
  captureReadOnlyAgentTargetWitness: (target: { project: { id: string; path: string }; agent: { id: string } }) => {
    const signature = JSON.stringify([W.projects, (W.durables[target.project.path] ?? []).find(row => row.id === target.agent.id)]);
    return { current: () => !W.projectsThrow && signature === JSON.stringify([W.projects, (W.durables[target.project.path] ?? []).find(row => row.id === target.agent.id)]) };
  },
  captureReadOnlyProjectWitness: (project: { id: string; path: string }) => {
    const signature = JSON.stringify(W.projects.find(item => item.id === project.id && item.path === project.path));
    return { current: () => !W.projectsThrow && signature !== undefined && JSON.stringify(W.projects.find(item => item.id === project.id && item.path === project.path)) === signature };
  },
}));
// The canonical transport has synthetic primary/config/provider leaves. Keep the
// real bounded read-handle and command services; native filesystem proof is separate.
vi.mock('./mobile-execution-policy', async original => {
  const actual = await original<typeof import('./mobile-execution-policy')>();
  return { ...actual, mobileExecutionPolicies: new actual.MobileExecutionPolicies({ facts: () => () => {} }) };
});
vi.mock('./agent-config', async () => {
  const find = (projectPath: string, id: string) => (W.durables[projectPath] ?? []).find((d) => d.id === id) ?? null;
  let mockConfigGeneration = 0;
  let lastDurablesSnapshot = '';
  const agentConfigGeneration = () => {
    const snap = JSON.stringify(W.durables);
    if (snap !== lastDurablesSnapshot) { lastDurablesSnapshot = snap; mockConfigGeneration++; }
    return mockConfigGeneration;
  };
  const access = await import('../../shared/agent-access');
  return {
    peekCachedDurableConfigs: () => ({ state: 'unloaded', current: () => true }),
    agentConfigGeneration,
    flushAgentConfig: async () => { W.providerV2Flushes++; },
    listDurable: async (projectPath: string) => W.durables[projectPath] ?? [],
    peekDurableConfigs: async (projectPath: string) => W.durables[projectPath] ?? [],
    // Only the Dispatcher helper store reads, as complete and empty: no helpers.
    peekDurableConfigsComplete: async (projectPath: string) => (projectPath.endsWith('dispatcher-helpers') ? { agents: [], complete: true } : undefined),
    peekDurableConfigsChecked: async (projectPath: string) => ({ readable: W.providerV2PrimaryReadable, agents: W.durables[projectPath] ?? [] }),
    peekCachedDurableConfig: (projectPath: string, id: string) => find(projectPath, id),
    readDurableRegistrationLease: async (projectPath: string, id: string, createdAt: string) => {
      W.policyBeforeRegistration?.();
      if (W.policyRegistrationMissing) return null;
      return {
        isCurrent: () => {
          const current = find(projectPath, id);
          return !!current && current.createdAt === createdAt && !current.disposedAt;
        },
        close: async () => {},
      };
    },
    readAgentIconData: async (icon: string) => (icon ? 'data:image/png;base64,R0lGODlhAQABAAAAACw=' : null),
    agentIconFilePath: async (icon: string) => (icon ? `R0lGODlhAQABAAAAACw=|${icon}` : null),
    createDurable: async (projectPath: string, name: string, color: string, model: string | undefined, _worktree: boolean, orchestrator: string, level: string | undefined) => {
      if (name === 'taken') throw new Error('A folder named taken already exists in .clubhouse/agents');
      const config = { id: 'durable_managed', name, color, model, orchestrator, access: level,
        createdAt: '2026-10-30T00:00:00.000Z', branch: `${name}/standby`, worktreePath: `/work/app/.clubhouse/agents/${name}` };
      W.durables[projectPath] = [...(W.durables[projectPath] ?? []).filter((d) => d.id !== config.id), config];
      return config;
    },
    deleteDurable: async () => {},
    getDurableConfig: async (projectPath: string, id: string) => { if (W.providerV2SavedReadFailed) throw new Error('Fixture postcommit saved read failed'); return find(projectPath, id); },
    peekCachedDurableConfig: (projectPath: string, id: string) => find(projectPath, id),
    updateDurableConfig: async (projectPath: string, id: string, updates: Record<string, unknown>, beforeCommit?: () => Promise<void>, precondition?: { prepare(): Promise<void>; check(agent: unknown): void }, onPersisted?: (snapshot: unknown) => void, identity?: { name?: string; color?: string; emoji?: string | null }) => {
      W.providerV2Writes++;
      await beforeCommit?.();
      const agent = find(projectPath, id) ?? {};
      await precondition?.prepare(); W.providerV2BeforeEffect?.(); precondition?.check(agent);
      if (beforeCommit && W.providerV2CommitError) throw new Error('Fixture persistence failure');
      if (updates.orchestrator && updates.orchestrator !== agent.orchestrator) { for (const session of agent.sessionHistory ?? []) session.orchestrator ??= agent.orchestrator || 'claude-code'; delete agent.lastSessionId; delete agent.model; delete agent.effort; delete agent.routing; delete agent.contextWindow; }
      // agent-config's Access rule (#2761, its tests cover it): the level is saved with the legacy flag beside it; a legacy on/off moves to the nearest level.
      const { access: level, freeAgentMode, ...rest } = updates;
      if (level !== undefined || freeAgentMode !== undefined) {
        const current = access.savedAccess(agent, 'skip-all');
        agent.access = access.isAccessLevel(level) ? level : access.accessForLegacyToggle(current, freeAgentMode === true, 'skip-all');
        if (access.legacyFreeAgentMode(agent.access)) agent.freeAgentMode = true;
        else delete agent.freeAgentMode;
      }
      if (beforeCommit && updates.model !== undefined && (updates.model === 'default' ? undefined : updates.model) !== agent.model) { delete agent.effort; delete agent.routing; }
      Object.assign(agent, rest, identity);
      for (const axis of ['sandbox', 'approvalPolicy']) if (updates[axis] === null) delete agent[axis];
      if (identity?.emoji === null || identity?.emoji === '') delete agent.emoji;
      else if (identity?.emoji !== undefined) delete agent.icon;
      if (beforeCommit && updates.model === 'default') delete agent.model;
      if (beforeCommit && updates.effort === null) delete agent.effort;
      // agent-config's own rule (its tests cover it): null clears; a choice the new model lacks clears with a notice.
      if (agent.contextWindow === null) { delete agent.contextWindow; delete agent.contextWindowNotice; }
      if (updates.contextWindow) delete agent.contextWindowNotice;
      const offered = W.contextOptions?.choices as Array<{ id: string }> | undefined;
      if (updates.contextWindow === undefined && agent.contextWindow && offered && !offered.some((c) => c.id === agent.contextWindow)) {
        agent.contextWindowNotice = `${agent.contextWindow} isn't one this model offers.`;
        delete agent.contextWindow;
      }
      if (beforeCommit) { W.providerV2BeforeAck?.(); onPersisted?.(structuredClone(agent)); W.providerV2AfterCommit?.(); }
    },
    updateDurable: async (projectPath: string, id: string, updates: Record<string, unknown>) => { Object.assign(find(projectPath, id) ?? {}, updates); },
    // The orchestration policy service's own writes (#2228).
    setOrchestrationConfig: async (projectPath: string, id: string, config?: Record<string, unknown>) => {
      const agent = find(projectPath, id);
      if (!agent) throw new Error('Agent not found');
      if (config && Object.keys(config).length > 0) agent.orchestration = { ...config };
      else delete agent.orchestration;
    },
    listHelpers: async (projectPath: string, id: string) => (W.durables[projectPath] ?? []).filter((d) => d.parentAgentId === id && !d.disposedAt),
    getWorktreeStatus: async () => ({ isValid: true, branch: 'main', uncommittedFiles: [], unpushedCommits: [], hasRemote: true }),
  };
});
// Helpers across projects (#2511), for the policy service: the fixture's helpers are all in their parent's project.
vi.mock('./helper-index', () => ({
  listHelpersEverywhere: async (projectPath: string, id: string) => (W.durables[projectPath] ?? [])
    .filter((d) => d.parentAgentId === id && !d.disposedAt)
    .map((config) => ({ projectPath, config })),
}));
vi.mock('./managed-provider-transition', () => ({
  previewManagedProviderTransition: async (_project: string, agent: any) => { if (agent.runtimeMode === 'chat' || agent.managed?.skills?.length) { const { MobileControlError } = await import('./mobile-control'); throw new MobileControlError('managed_delivery_unsupported'); } return ({ fingerprint: 'synthetic-managed-plan', blocked: null, root: { real: '/fixture/work', dev: 1, ino: 2 }, source: { text: 'Fixture shared instructions' }, target: { text: 'Fixture shared instructions' }, composition: '1'.repeat(64), instructions: 'Fixture shared instructions' }); },
  prepareManagedProviderTransition: async (_plan: unknown, check: () => Promise<void>) => { await check(); return async () => { if (W.providerV2RetainPreparation) { const { MobileControlError } = await import('./mobile-control'); throw new MobileControlError('managed_preparation_retained', 409, 'failed', 'Fixture retained native preparation', { transition: { nativePreparation: 'may_remain', completeness: 'unverified' } }); } }; },
  managedProviderCommitFence: () => () => {},
  providerSettingsCommitFence: () => () => {},
  managedProviderMarker: (agentId: string) => ({ version: 2, agentId, provider: 'codex-cli', delivery: 'read_only_managed', composition: '1'.repeat(64), nativeFingerprint: '2'.repeat(64) }),
}));
// Shell id vs agent inventory is controller-shell-identity.test.ts's; no fixture shell id names an agent.
vi.mock('./controller-shell-identity', () => ({ shellIdNamesKnownAgent: vi.fn(() => false), shellIdMayNameAgent: vi.fn(async () => false) }));
vi.mock('./pty-manager', () => ({
  processIdentity: () => W.providerV2Identity,
  getBuffer: () => '',
  getSerializedBufferSnapshot: async () => ({ data: '\u001b[1mready\u001b[0m\r\n$ ', seq: 42, cols: 120, rows: 40 }),
  isRunning: (id: string) => W.running.has(id),
  isStopping: () => false,
  getShellCwd: (id: string) => W.shellCwds.get(id),
  write: () => { if (W.ptyWriteRestarting) throw new AgentWorkClosedError(); },
  resize: () => {},
  spawnShell: async () => { if (W.spawnShellError) throw new Error(W.spawnShellError); },
  killShell: () => true,
}));
vi.mock('./file-service', () => ({ readTree: async () => [], readFile: async () => '' }));
vi.mock('./annex-identity', () => ({
  getOrCreateIdentity: () => ({ publicKey: 'fixture-public-key', privateKey: 'fixture-private-key', fingerprint: 'AA:BB:CC:DD', createdAt: '2026-01-01T00:00:00.000Z' }),
  getPublicIdentity: () => ({ publicKey: 'fixture-public-key', fingerprint: 'AA:BB:CC:DD' }),
  // Only the Annex Network routes read this one: it marks which listed member is this desktop.
  getIdentity: () => ({ publicKey: 'fixture-public-key', fingerprint: Array(16).fill('aa').join(':'), createdAt: '2026-01-01T00:00:00.000Z' }),
  computeFingerprint: () => 'mobile-fixture-identity',
}));
vi.mock('./annex-tls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./annex-tls')>();
  return {
    createTlsServerOptions: () => W.tls,
    extractPeerFingerprint: actual.extractPeerFingerprint,
    extractPeerCertificateFingerprint: actual.extractPeerCertificateFingerprint,
    extractPeerCertificateDer: actual.extractPeerCertificateDer,
    verifyCertBinding: actual.verifyCertBinding,
    getCertificateFingerprint: () => W.tlsFingerprint,
    certificatePemFromDer: actual.certificatePemFromDer,
    sameCertificateFingerprint: actual.sameCertificateFingerprint,
  };
});
vi.mock('./annex-peers', () => ({
  trustOf: (p: { fingerprint?: string; publicKey?: string; role?: string; tlsCertificateFingerprint?: string; tlsCertificatePem?: string; pairingId?: string; pairedAt?: string; networkPending?: boolean }) => ({ fingerprint: p?.fingerprint, publicKey: p?.publicKey, role: p?.role, tlsCertificateFingerprint: p?.tlsCertificateFingerprint, tlsCertificatePem: p?.tlsCertificatePem, pairingId: p?.pairingId, pairedAt: p?.pairedAt, networkPending: p?.networkPending }),
  readClientInfo: () => null,
  withSavedRoutes: (_previous: unknown, next: unknown) => next,
  controlsThisMachine: (p?: { role?: string } | null) => p?.role === 'controller' || p?.role === 'member',
  controlledFromHere: (p?: { role?: string; kind?: string } | null) => p?.role === 'satellite' || (p?.role === 'member' && p.kind !== 'phone'),
  checkBruteForce: () => ({ allowed: true, delayMs: 0, locked: false, attemptsRemaining: 3 }),
  recordFailedAttempt: () => {},
  recordSuccessfulAttempt: () => {},
  forgiveFailedAttempt: () => {},
  addPeer: (peer: { fingerprint: string }) => { W.peers.set(peer.fingerprint, peer); },
  getPeer: (fp: string) => W.peers.get(fp),
  updateLastSeen: () => {},
  listPeers: () => [...W.peers.values()],
  listPeersForDisplay: () => [...W.peers.values()].map((peer) => ({ ...peer, needsPairing: false })),
  peerNeedsPairing: (peer: { role?: string; tlsCertificateFingerprint?: string; tlsCertificatePem?: string; kind?: string }) =>
    !peer.role || !peer.tlsCertificateFingerprint || peer.kind === 'desktop' && !peer.tlsCertificatePem,
  removePeer: (fp: string) => { W.peers.delete(fp); },
  unlockPairing: () => {},
  assertPairingStoreWritable: () => {}, // Inert store boundary; real store failures have separate temp fixtures.
  assertSavedPairingCurrent: (expected: Record<string, unknown>) => {
    const peer = W.peers.get(String(expected.fingerprint));
    if (!peer || Object.entries(expected).some(([key, value]) => JSON.stringify(peer[key]) !== JSON.stringify(value))) throw new Error('pairing_changed');
  },
  removePeerIfCurrent: (expected: Record<string, unknown>, current: () => void) => {
    current(); const peer = W.peers.get(String(expected.fingerprint));
    if (!peer || Object.entries(expected).some(([key, value]) => JSON.stringify(peer[key]) !== JSON.stringify(value))) return 'not-removed';
    W.peers.delete(String(expected.fingerprint)); return 'removed';
  },
}));
vi.mock('./annex-event-bus', () => ({
  setActive: () => {},
  onPtyData: (l: (id: string, data: string, seq: number) => void) => { W.ptyData.push(l); return () => {}; },
  onPtyExit: (l: (id: string, code: number) => void) => { W.ptyExit.push(l); return () => {}; },
  onHookEvent: () => () => {},
  onGroupProjectChanged: () => () => {},
  onBulletinMessage: () => () => {},
  emitGroupProjectChanged: () => {},
  emitBulletinMessage: () => {},
}));
vi.mock('./mobile-group-create', () => ({ runMobileGroupCreate: vi.fn(async (input, current) => { current(); return { version: 1, groupProjectId: 'gp_phone_fixture', name: input.name, scope: input.scope }; }) }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { list: async () => [], get: async () => null, update: async () => null, onChange: () => () => {} } }));
vi.mock('./group-project-bulletin', () => ({ getBulletinBoard: () => ({ getDigest: async () => [], getTopicMessages: async () => [], getAllMessages: async () => [] }) }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => [] } }));
vi.mock('./theme-service', () => ({ getActiveThemeId: () => 'catppuccin-mocha', getSettings: () => ({ themeId: 'catppuccin-mocha' }) }));
vi.mock('./annex-settings', () => ({
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: () => ({ enableServer: false, enableClient: false, deviceName: 'Studio Mac', alias: 'Studio Mac', icon: 'computer', color: 'indigo', autoReconnect: false }),
  saveSettings: () => {},
  getLastPorts: () => ({ mainPort: 0, pairingPort: 0 }),
  saveLastPorts: async () => {},
}));
vi.mock('./plugin-manifest-registry', () => ({ listAllManifests: () => [] }));
vi.mock('./plugin-storage', () => ({
  readKey: async ({ key }: { key: string }) => (key === 'canvas-instances' ? W.canvases : null),
  writeKey: async () => {},
}));
const ORCHESTRATORS = vi.hoisted(() => [
  { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', badge: 'Beta', capabilities: { permissions: true, headless: true, structuredOutput: true, hooks: true, sessionResume: true } },
  { id: 'codex-cli', displayName: 'Codex', shortName: 'CX', capabilities: { permissions: false, headless: true, structuredOutput: false, hooks: false, sessionResume: true } },
]);
vi.mock('./managed-provider-platform', async (original) => {
  const actual = await original<typeof import('./managed-provider-platform')>();
  return { ...actual, managedProviderPlatformCapability: () => actual.managedProviderPlatformCapability(W.providerPlatform), assertManagedProviderPlatform: () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: W.providerPlatform });
    try { actual.assertManagedProviderPlatform(); } finally { Object.defineProperty(process, 'platform', platform); }
  } };
});
vi.mock('./agent-system', () => ({
  getAvailableOrchestrators: () => ORCHESTRATORS,
  checkAvailability: async (_path: string, id: string) => (id === 'codex-cli' && !W.guidedAvailable ? { available: false, error: 'Codex CLI not found' } : { available: true }),
  resolveOrchestrator: async (_path: string, id?: string) => ({
    id: id ?? 'claude-code',
    checkAvailability: async () => ({ available: true }),
    getCapabilities: () => ({ permissions: true, sessionResume: true }),
    acceptsModel: (model: string, list: import('../orchestrators/types').ModelList) => id === 'codex-cli' ? CodexCliProvider.prototype.acceptsModel(model, list) : ClaudeCodeProvider.prototype.acceptsModel(model, list),
    inspectInstructions: async () => 'Fixture shared instructions',
    peekModels: () => { if (W.providerV2Catalog === 'unavailable') throw new Error('Fixture catalog unavailable'); return { source: W.providerV2Catalog === 'fallback' ? 'fallback' : 'live', via: W.providerV2Catalog === 'fallback' ? 'static' : 'handshake', fetchedAt: W.providerV2Catalog === 'expired' ? 0 : NOW_FOR_MOCKS, models: [{ id: 'fixture-current-model', label: 'Fixture current model', isDefault: true, efforts: W.providerV2Efforts }, { id: 'fixture-current-other-model', label: 'Another current model', efforts: W.providerV2Efforts }] }; },
    listModels: async () => { if (W.providerV2Catalog === 'unavailable') throw new Error('Fixture catalog unavailable'); return { source: W.providerV2Catalog === 'fallback' ? 'fallback' : 'live', via: W.providerV2Catalog === 'fallback' ? 'static' : 'handshake', fetchedAt: W.providerV2Catalog === 'expired' ? 0 : NOW_FOR_MOCKS, models: [{ id: 'fixture-current-model', label: 'Fixture current model', isDefault: true, efforts: W.providerV2Efforts }, { id: 'fixture-current-other-model', label: 'Another current model', efforts: W.providerV2Efforts }] }; },
    getContextWindowOptions: async (model?: string) => W.contextOptions ?? (await import('../../shared/context-window')).claudeContextWindowOptions(model),
    getModelOptions: async () => (id === 'codex-cli'
      ? [{ id: 'default', label: 'Default' }, { id: 'gpt-5', label: 'GPT-5' }]
      : [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }]),
  }),
  spawnAgent: async (params: any) => {
    if (!params.onRuntimeCreated) return;
    W.providerV2Calls++;
    W.providerV2BeforeSpawn?.();
    params.beforeCreate?.();
    if (W.providerV2Mode === 'pre_fail') throw new Error('Fixture pre-create refusal');
    W.providerV2Identity = `fixture-pty-${W.providerV2Calls}`;
    params.onRuntimeCreated(W.providerV2Identity);
    if (W.providerV2Mode !== 'exit') W.running.add(params.agentId);
    if (W.providerV2Mode === 'post_fail') throw new Error('Fixture post-create failure');
  },
  killAgent: async (id: string, _p: string, _o: string, _t: string, opts?: { waitForExit?: boolean }) => { if (opts?.waitForExit && !W.stopFails) W.running.delete(id); },
  isAgentRunning: (id: string) => W.running.has(id),
  isAgentStopping: () => false,
  waitForAgentStopped: async (id: string) => !W.running.has(id),
  isHeadlessAgent: () => false,
}));
vi.mock('../../shared/name-generator', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../shared/name-generator')>(),
  generateQuickName: () => 'swift-fox',
  generateDurableName: () => 'brave-otter',
}));
vi.mock('../../shared/agent-id', () => ({ generateQuickAgentId: () => 'quick_new' }));
vi.mock('../util/ipc-broadcast', () => ({
  onWindowBroadcast: () => () => {}, broadcastToAllWindows: () => {} }));
// Managed library leaves: the creation/merge services remain real, all records stay in W.
vi.mock('./managed-agents', () => {
  const templates = [
    { id: 'user-lead', name: 'Team lead', description: 'Coordinates work', builtin: false, settings: { orchestrator: 'claude-code', model: 'opus', access: 'plan' }, setup: { blocks: ['builtin-block-identity'], skills: ['builtin-skill-build'], mcps: ['builtin-mcp-clubhouse'] } },
    { id: 'builtin-retired', name: 'Retired', description: '', builtin: true, retired: true, settings: {}, setup: { blocks: [], skills: [], mcps: [] } },
    { id: 'builtin-template-helper', name: 'Helper', description: 'A focused helper', builtin: true, settings: {}, setup: { blocks: ['builtin-block-identity'], skills: [], mcps: ['builtin-mcp-clubhouse'] } },
  ];
  return { restartManagedAgent: async (_path: string, _id: string, options: { authorize: () => Promise<() => void> }) => { (await options.authorize())(); return { resumed: true }; }, managedAgents: () => ({
    listTemplates: async () => templates,
    setupFromTemplate: async (id: string) => {
      const t = templates.find((t) => t.id === id);
      if (!t) {
        const { ManagedError } = await import('./managed-agents/service');
        throw new ManagedError('not_found');
      }
      return { setup: { version: 1, ...t.setup, templateId: id }, settings: t.settings };
    },
    saveSetup: async (projectPath: string, id: string, setup: object) => {
      const agent = W.durables[projectPath].find((a) => a.id === id)!;
      agent.managed = { version: 1, ...setup };
    },
  }) };
});
// mobile-agents' leaves: settings, CLIs, git and personas.
vi.mock('./agent-creation', async (importOriginal) => ({
  ...await importOriginal<typeof import('./agent-creation')>(),
  startDurableCreation: async (_path: string, params: { name: string; color: string }) => {
    if (params.name === 'taken') throw new Error('A folder named taken already exists in .clubhouse/agents');
    const config = { id: 'durable_created', name: params.name, color: params.color,
      createdAt: '2026-10-30T00:00:00.000Z', branch: `${params.name}/standby`, worktreePath: `/work/app/.clubhouse/agents/${params.name}`, creation: { state: 'creating', startedAt: '2026-10-30T00:00:00.000Z' } };
    // Recorded, as startDurableCreation does, so a create's orchestration policy has an agent to land on.
    W.durables[_path] = [...(W.durables[_path] ?? []).filter((d) => d.id !== config.id), config];
    return { agentId: 'durable_created', done: Promise.resolve('ready'), config };
  },
}));
vi.mock('./agent-settings-service', () => ({
  getMcpShadowWarning: async () => undefined,
  readProjectAgentDefaults: async (_path: string, options?: { strict?: boolean }) => { if (options?.strict && W.providerV2SettingsUnreadable) throw new Error('Fixture unreadable strict settings'); return W.projectDefaults; },
  readLaunchWrapper: async () => W.providerV2Wrapper,
  writeProjectAgentDefaults: async (_path: string, defaults: Record<string, unknown>) => {
    const { noteRoutingPolicyChanged: note } = await import('./helper-routing-changes');
    const changed = W.projectDefaults.helperAuto !== defaults.helperAuto;
    W.projectDefaults = defaults;
    if (changed) note();
  },
  updateProjectAgentDefaults: async (_path: string, update: (d: Record<string, unknown>) => Record<string, unknown> | null) => {
    const { noteRoutingPolicyChanged: note } = await import('./helper-routing-changes');
    const next = update(W.projectDefaults);
    if (next) {
      const changed = W.projectDefaults.helperAuto !== next.helperAuto;
      W.projectDefaults = next;
      if (changed) note();
    }
    return next;
  },
  readMcpCatalog: async () => [
    { id: 'github', name: 'GitHub', description: 'Issues and pull requests', args: [] },
    { id: 'ado', name: 'Azure DevOps', description: 'Work items', args: [{ name: 'org' }] },
  ],
  readDefaultMcps: async () => ['github'],
}));
vi.mock('./orchestration-settings', () => ({
  getSettings: () => ({ globalHelperCap: 20 }),
  getGlobalHelperCap: () => 20,
  getAutoBudgetSetting: () => undefined,
  getHelperAutoRules: () => [],
  getAutoBudgetRules: () => undefined,
  stageAutoBudgetRestriction: () => () => undefined,
  getPresets: () => W.presets,
  getPresetsRevision: () => W.presetsRevision,
  savePresets: async (presets: unknown) => { W.presets = presets as never; W.presetsRevision++; },
  getAutoHelpers: () => W.autoHelpers,
  saveAutoHelpers: async (on: boolean) => { W.autoHelpers = on; W.presetsRevision++; },
  getCopilotAuto: () => W.copilotAuto,
  saveCopilotAuto: async (on: boolean) => { W.copilotAuto = on; W.presetsRevision++; },
  bumpPresetsRevision: async () => { W.presetsRevision++; },
}));
// The helper presets read the CLIs' model lists: only those cases put providers here.
vi.mock('../orchestrators', async (importOriginal) => {
  const original = await importOriginal<typeof import('../orchestrators')>();
  return {
    ...original,
    getProvider: (id: string) => W.providers[id] ?? original.getProvider(id as never),
    getAllProviders: () => [...Object.values(W.providers), ...original.getAllProviders()],
  };
});
vi.mock('./orchestrator-settings', () => ({ getSettings: () => ({ enabled: ['claude-code', 'codex-cli'] }) }));
vi.mock('./chat-idle-settings', () => ({ chatIdleSettings: { getSettings: () => ({ idleTimeoutMinutes: 30 }) } }));
vi.mock('./chat-runtime-settings', () => ({
  readRuntimeModeForDisplay: (_provider: string, override?: string) => ({ state: 'ok', value: { mode: override ?? 'chat' }, inputs: [] }),
  isChatEnabled: () => true,
  getSettings: () => ({}),
}));
vi.mock('./agent-runtime/chat-drivers', async (importOriginal) => ({
  ...await importOriginal<typeof import('./agent-runtime/chat-drivers')>(),
  resolveChatDriver: (provider: string) => (provider === 'claude-code' ? {} : undefined),
}));
vi.mock('./git-service', () => ({
  isInsideGitRepo: async (p: string) => p.startsWith('/work/app'),
  getBranchChanges: async () => ({ available: true, base: 'main', noBase: false, ahead: 2, uncommitted: 1,
    files: [{ path: 'a.ts', additions: 80, deletions: 40 }, { path: 'b.ts', additions: 14, deletions: 11 }] }),
}));
vi.mock('./annex-git-read', async (importOriginal) => ({
  ...await importOriginal<typeof import('./annex-git-read')>(),
  readBranchChanges: async () => ({ status: 200, body: { available: true, base: 'main', noBase: false, ahead: 2, uncommitted: 1,
    files: [{ path: 'a.ts', additions: 80, deletions: 40 }, { path: 'b.ts', additions: 14, deletions: 11 }] } }),
}));
// Helper requests (#159): the real request stores and runner; the orchestrator side is faked.
vi.mock('./clubhouse-mcp/tools/helper-tools', async () => {
  const starts = await import('./helper-start-requests');
  return {
    approveHelperStart: async (projectPath: string, requestId: string) => {
      if (W.helperStart === 'blocked') return { ok: false, message: 'Planner isn’t running. Wake it, then approve again.' };
      starts.takeStartRequest(projectPath, requestId);
      if (W.helperStart === 'refused') return { ok: false, message: 'A helper named impl-ipc already exists.' };
      if (W.helperStart === 'no_valid_mapping') {
        W.helperStartRefusals++;
        return { ok: false, code: 'no_valid_mapping', message: 'Couldn’t start impl-ipc because no hard preset for codex-cli is offered now. Change it in Settings > Smart routing.' };
      }
      if (W.helperStart === 'warned') {
        return { ok: true, helperId: 'durable_helper_new', message: 'Started', warning: { code: 'quota_near_limit', asOf: new Date(NOW).toISOString(), message: 'codex-cli is close to its plan limit. The helper is started on it anyway, as asked.' } };
      }
      if (W.helperStart === 'no_candidate') {
        return { ok: false, code: 'no_candidate', message: 'Couldn’t start impl-ipc because no provider can take a hard task right now (claude-code: Close to its limit; codex-cli: The provider reports its limit reached).' };
      }
      if (W.helperStart === 'auto_off') {
        return { ok: false, code: 'auto_off', message: 'Couldn’t start impl-ipc because Smart routing is off: This project turned it off.' };
      }
      return { ok: true, helperId: 'durable_helper_new', message: 'Started' };
    },
    declineHelperStart: async (projectPath: string, requestId: string) => ({ ok: !!starts.takeStartRequest(projectPath, requestId), message: '' }),
  };
});
vi.mock('./agent-grants-service', () => ({
  setAgentGrant: async (...args: unknown[]) => {
    if (W.grantSaveFails) throw new Error('Couldn’t save the permissions. Try again.');
    W.grantSaves.push(args);
    return { rows: [] };
  },
}));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: async () => 'delivered' }));
vi.mock('./helper-dispose-decisions', async (importOriginal) => {
  const disposals = await import('./helper-dispose-requests');
  return {
    ...await importOriginal<typeof import('./helper-dispose-decisions')>(),
    disposeHelperForUser: async () => W.dispose,
    reportDisposeDecision: async (projectPath: string, helperId: string) => {
      const found = disposals.listDisposeRequests().find((r) => r.request.projectPath === projectPath && r.request.helperId === helperId);
      if (found) disposals.takeDisposeRequest(projectPath, helperId, found.request.orchestratorId);
      return { ok: true, delivered: true, message: '' };
    },
  };
});

// Synthetic handoff leaf: wire DTOs only. Saved grants and native commit/Git fences have dedicated real-boundary tests.
vi.mock('./mobile-handoffs', () => ({ runMobileHandoff: vi.fn(async (command: import('../../shared/mobile-control').MobileHandoffCommand, current: () => void) => {
  current();
  const id = '17551191-93a4-4c8b-82d2-22629701d891';
  const value = command.type === 'handoff.cancel' ? { id, state: 'offered', cancellation_pending: true }
    : command.type === 'handoff.respond' ? { id, state: command.accept ? 'accepted' : 'declined' }
      : command.to === 'needs_human' ? { code: 'ask_first', status: 'needs_approval', message: 'Waiting for the human to approve this exact handoff.' } : { id, state: 'offered' };
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...('code' in value && { isError: true }) };
}) }));

import forge from 'node-forge';
import * as annexServer from './annex-server';
import { mobileExecutionPolicies } from './mobile-execution-policy';
import type { DurableAgentConfig } from '../../shared/types';
import * as projectStateStore from './project-state-store';
import { startLinkedProjectStateService } from './linked-project-state-service';
import * as finishedQuickStore from './finished-quick-agents-store';
import * as eventReplay from './annex-event-replay';
import { recordStartRequest, _resetStartRequestsForTesting } from './helper-start-requests';
import { listDisposeRequests, recordDisposeRequest, _resetDisposeRequestsForTesting } from './helper-dispose-requests';
import { callKey, dropGrantRequestsFor, recordGrantRequest, _resetGrantRequestsForTesting } from './grant-requests';
import * as projectStore from './project-store';
import { _resetAppUpdateForTesting } from './app-update-request';
import { answerGrantRequest } from './grant-request-answers';
import { withSettingsSurface } from './settings-audit';
import { AppUpdateError } from '../../shared/app-update';
import { toMobileGrantRequest } from './mobile-grant-requests';
import { GRANT_REQUEST_TTL_MS } from '../../shared/grant-requests';
import { getAgentRuntime, registerChatRuntime, unregisterChatRuntime, clearChatRuntimes, publishChatEvent } from './agent-runtime';
import { getDispatcherState } from './dispatcher/dispatcher-service';
import { ChatAgentRuntime } from './agent-runtime/chat-runtime';
import { onChatEvent } from './agent-runtime/chat-event-bus';
import { FakeChatDriver } from './agent-runtime/fake-chat-driver';
import { ChatNonAdmissionError, findSenderAgent, messageDisplay, MINIMAL_CHAT_CAPABILITIES, sentPartName, type ChatCapabilities, type ChatDriverSendOptions, type ContentBlock, type MessageDelivery } from '../../shared/chat';
import { agentAvatarSpec, agentInitials, initialsTextColor } from '../../shared/agent-avatar';
import { AGENT_COLORS } from '../../shared/name-generator';
import { MobileCommandService as V1HostCommandService } from './provider-control-v1-host.fixture';
import { MOBILE_COMMAND_FIELDS, MobileCommandService, MobileControlError, NULLABLE_ON_UPDATE, isOptionalCommandField } from './mobile-control';
import { _setConfirmationSaltForTesting } from './mobile-dispatcher-settings';
import { MOBILE_COMMAND_TYPES } from '../../shared/mobile-control';
import { CHAT_EVENT_TYPES, type ChatEvent } from '../../shared/chat';
import { annexPtyHost } from '../../shared/annex-pty';
import { AgentWorkClosedError } from './launch-gate';
import { recordArtifactPresentation, resetArtifactPresentationsForTesting } from './agent-artifact-presentations';

// ── Fixture output ───────────────────────────────────────────────────────────

const FIXTURE_DIR = path.resolve(__dirname, '../../..', 'test/fixtures/annex-mobile');
const WRITE = process.env.ANNEX_MOBILE_FIXTURES === 'write';
// Bounded routing-only regeneration/check: preserve unrelated fixtures and run only their four producer cases.
const ROUTING_PROFILE = process.env.ANNEX_MOBILE_ROUTING_FIXTURES;
const ROUTING_FILES = new Set(['capabilities.json', 'commands/_fields.json', 'commands/helperRouting.update.json',
  'helper-routing.json', 'helper-routing-changed.json', 'helper-routing-quota.json', 'helper-routing-helper.json', 'helper-routing-auto.json', 'helper-routing-projections.json']);
const NOW = 1_800_000_000_000; // 2027-01-15T08:00:00.000Z
// The independently tested contract fixtures are read from disk and rendered like the rest (their tests: annex-project-files-contract.test.ts, file-attachments.test.ts).
const fixtures = new Map<string, unknown>([['file-attachments-v1.json', fileAttachmentsContract], ['received-artifact-previews-v1.json', receivedArtifactPreviewsContract], ['project-files-v1.json', projectFilesContract], ['helper-follow-ups.json', helperFollowUpContract], ['client-info-v1.json', clientInfoContract], ['command-receipts-v1.json', commandReceiptContract]]);
fixtures.set('retired-http-routes.json', {
  "desktopChecked": [
    "v0.42.0",
    "v0.43.0-beta.10",
    "main"
  ],
  "desktopFloor": "v0.42.0",
  "legacyReplay": "retained; compatibility decision deferred",
  "phoneMain": "ceff0789cc843a1ce97be75ee3d41c182ddf16ff",
  "phoneRepo": "Agent-Clubhouse/Clubhouse-Go",
  "phoneTags": [
    "v2.0.0-beta.1",
    "v2.0.0-beta.2",
    "v2.0.0-beta.3",
    "v2.0.0-beta.4"
  ],
  "removedRoutes": [
    {
      "callerAudit": "no match",
      "method": "POST",
      "path": "/api/v1/projects/example/agents/quick"
    },
    {
      "callerAudit": "no match",
      "method": "POST",
      "path": "/api/v1/agents/example/agents/quick"
    },
    {
      "callerAudit": "no match",
      "method": "POST",
      "path": "/api/v1/agents/example/wake"
    },
    {
      "callerAudit": "no match",
      "method": "POST",
      "path": "/api/v1/agents/example/message"
    },
    {
      "callerAudit": "no match",
      "method": "GET",
      "path": "/api/v1/group-projects"
    },
    {
      "callerAudit": "no match",
      "method": "GET",
      "path": "/api/v1/group-projects/example/members"
    }
  ],
  "retainedRoutes": [
    {
      "caller": "Clubhouse-Go AnnexTransport.read(.status), constructed from path components; TransportFailureModeTests also calls it",
      "method": "GET",
      "path": "/api/v1/status",
      "refs": [
        "main",
        "v2.0.0-beta.1",
        "v2.0.0-beta.2",
        "v2.0.0-beta.3",
        "v2.0.0-beta.4"
      ]
    }
  ],
  "version": 1
});


/** Recursively sorted keys, two-space indent, trailing newline. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable((value as Record<string, unknown>)[k])]));
  }
  return value;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/**
 * Epochs, tokens, attachment and helper request ids are random UUIDs. Each
 * distinct one becomes `00000000-0000-4000-8000-<n>` in order of first
 * appearance across the files (sorted by name), so output doesn't depend on
 * how many UUIDs the desktop happens to draw.
 */
/** Files for the fields a Dispatcher adds while it is off. Every other file keeps the shape phones vendored. */
const DISPATCHER_OFF_FIXTURES = new Set(['dispatcher-off-states.json', 'dispatcher-off-routes.json']);

/**
 * What a phone that doesn't know those fields reads: they are optional and it
 * ignores them, and a snapshot's `dispatcher` that is off reads as none, which is
 * what such a phone does with it.
 */
function withoutDispatcherOffFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDispatcherOffFields);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'dispatcher' && (item as { enabled?: boolean; agent?: unknown } | null)?.enabled === false && (item as { agent?: unknown }).agent !== undefined && !('event' in (item as object))) {
      out[key] = null;
      continue;
    }
    out[key] = withoutDispatcherOffFields(item);
  }
  if ('flagOn' in out) {
    for (const field of ['offReason', 'running', 'status', 'detail', 'commandsWhileOff']) delete out[field];
    if (out.enabled === false) delete out.agent;
  }
  return out;
}

function render(): Map<string, string> {
  const ids = new Map<string, string>();
  const roleIds = new Map<string, string>();
  const controlsIds = new Map<string, string>();
  const handoffIds = new Map<string, string>();
  const routingIds = new Map<string, string>(), routingCommands = new Map<string, string>();
  const routingRevisions: number[] = [];
  const collect = (value: unknown, key?: string): void => {
    if ((key === 'revision' || key === 'helperRoutingRevision') && typeof value === 'string' && /^r\d+\.\d+$/.test(value)) routingRevisions.push(Number(value.slice(1).split('.')[0]));
    else if (Array.isArray(value)) value.forEach((item) => collect(item));
    else if (value && typeof value === 'object') Object.entries(value).forEach(([k, item]) => collect(item, k));
  };
  for (const name of ROUTING_FILES) collect(fixtures.get(name));
  const routingBase = Math.min(...routingRevisions);
  // Routing examples use local opaque IDs, relative revisions and an illustrative event sequence.
  // Keep incrementing the global UUID map too, so unrelated vendored fixtures retain their identities.
  const routingExample = (value: unknown, key?: string): unknown => {
    if (key === 'commandId' && typeof value === 'string') {
      if (!routingCommands.has(value)) routingCommands.set(value, `routing_cmd_${String(routingCommands.size + 1).padStart(3, '0')}`);
      return routingCommands.get(value);
    }
    if ((key === 'revision' || key === 'helperRoutingRevision') && typeof value === 'string' && /^r\d+\.\d+$/.test(value)) {
      const [saved, state] = value.slice(1).split('.'); return `r${Number(saved) - routingBase}.${state}`;
    }
    if (Array.isArray(value)) return value.map((item) => routingExample(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, routingExample(item, k)]));
    return value;
  };
  const out = new Map<string, string>();
  const policyTokens = new Map<string, string>();
  const providerTokens = new Map<string, string>();
  const normalizePolicyTokens = (value: unknown, key?: string): unknown => {
    if (key === 'expectedState' && typeof value === 'string' && /^[a-f0-9]{48}$/.test(value)) {
      if (!policyTokens.has(value)) policyTokens.set(value, `${'0'.repeat(40)}${(policyTokens.size + 1).toString(16).padStart(8, '0')}`);
      return policyTokens.get(value);
    }
    if (Array.isArray(value)) return value.map(item => normalizePolicyTokens(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizePolicyTokens(item, key)]));
    return value;
  };
  const normalizeProviderTokens = (value: unknown, key?: string): unknown => {
    if (key === 'expectedState' && typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) {
      if (!providerTokens.has(value)) providerTokens.set(value, `${'0'.repeat(56)}${(providerTokens.size + 1).toString(16).padStart(8, '0')}`);
      return providerTokens.get(value);
    }
    if (Array.isArray(value)) return value.map((item) => normalizeProviderTokens(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, normalizeProviderTokens((value as Record<string, unknown>)[k], k)]));
    return value;
  };
  for (const name of [...fixtures.keys()].sort()) {
    const raw = normalizePolicyTokens(name === 'provider-control-v2.json' ? normalizeProviderTokens(fixtures.get(name)) : fixtures.get(name));
    const value = ROUTING_FILES.has(name) ? routingExample(raw) : raw;
    const text = `${JSON.stringify(stable(DISPATCHER_OFF_FIXTURES.has(name) ? value : withoutDispatcherOffFields(value)), null, 2)}\n`.replace(UUID, (id) => {
      if (name === 'file-attachments-v1.json' || name === 'received-artifact-previews-v1.json') return id; // Its independently tested opaque examples must not renumber older fixtures.
      const key = id.toLowerCase();
      if (name === 'paired-computer-controls-v1.json') {
        if (!controlsIds.has(key)) controlsIds.set(key, `00000000-0000-4000-8000-${400000000001 + controlsIds.size}`);
        return controlsIds.get(key)!;
      }
      if (name === 'group-roles-v1.json') {
        // A new protocol fixture keeps its own opaque examples without renumbering vendored pairings/receipts.
        if (!roleIds.has(key)) roleIds.set(key, `00000000-0000-4000-8000-${String(roleIds.size + 1).padStart(12, '0')}`);
        return roleIds.get(key)!;
      }
      if (name === 'handoffs-v1.json' && !ids.has(key)) {
        if (!handoffIds.has(key)) handoffIds.set(key, `00000000-0000-4000-8000-${900000000001 + handoffIds.size}`);
        return handoffIds.get(key)!;
      }
      if (!ids.has(key)) ids.set(key, `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, '0')}`);
      if (ROUTING_FILES.has(name)) {
        if (!routingIds.has(key)) routingIds.set(key, `00000000-0000-4000-8000-${String(routingIds.size + 1).padStart(12, '0')}`);
        return routingIds.get(key)!;
      }
      return ids.get(key)!;
    });
    out.set(name, text);
  }
  return out;
}

/** The text of index.json, for both writing it and checking it. */
function renderIndex(names: Iterable<string>): string {
  return `${JSON.stringify({ version: 1, files: [...names].sort() }, null, 2)}\n`;
}

// ── World ────────────────────────────────────────────────────────────────────

const APP = '/work/app';
const ts = (n: number) => NOW - 60_000 + n * 1000;
const CHAT_CAPS = {
  steer: true, queue: 'client', interrupt: true, resume: 'native', planApproval: true, questions: true, subagents: 'full',
  usage: 'cost', limits: true, images: true, slashCommands: true, modelSwitch: 'per_turn', effortSwitch: 'per_turn', effortDefault: false,
  liveLevels: ['plan', 'ask', 'auto_edit', 'full_access'], login: 'terminal', systemPrompt: true,
};
const BASIC_CAPS = { ...CHAT_CAPS, steer: false, images: false, questions: false, modelSwitch: 'none', effortSwitch: 'none', liveLevels: [] };
const PERMISSION_OPTIONS = [
  { optionId: 'allow', kind: 'allow_once', label: 'Allow' },
  { optionId: 'always', kind: 'allow_always', label: 'Always allow', scope: 'npm test:*' },
  { optionId: 'deny', kind: 'reject_once', label: 'Deny' },
];
const MEDIA_REF = `${'ab'.repeat(32)}.png`;

function envelope(seq: number, type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}): ChatEvent {
  return { v: 2, agentId: 'durable_chat', sessionId: 'sess_live', seq, ts: ts(seq), type, data, ...extra } as ChatEvent;
}

/** The live session's transcript: what the chat snapshot folds and pages. */
const LIVE_TRANSCRIPT: ChatEvent[] = [
  envelope(1, 'session_started', { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/work/app/.clubhouse/agents/planner', resumed: false, model: 'opus', level: 'ask', capabilities: CHAT_CAPS }),
  envelope(2, 'session_info', { title: 'Wire the IPC', models: [{ id: 'opus', label: 'Opus', description: 'Most capable', costHint: '1x' }, { id: 'sonnet', label: 'Sonnet' }],
    efforts: ['low', 'medium', 'high'], levelNames: { ask: 'default', plan: 'plan' }, mcpServers: [{ name: 'github', status: 'connected' }],
    contextLimits: { effectiveTokens: 300000, compactAtTokens: 267000, reservedTokens: 33000, note: CLAUDE_WORKING_WINDOW_NOTE } }),
  envelope(3, 'model_changed', { modelId: 'opus', effort: 'high', effortIsDefault: false }),
  envelope(4, 'turn_started', { trigger: 'prompt' }, { turnId: 'turn_1' }),
  envelope(5, 'user_message', { messageId: 'msg_1', clientCommandId: 'cmd_photo', source: 'annex', delivery: 'prompt', content: [
    { type: 'text', text: 'What is on this screen?' },
    { type: 'image', mimeType: 'image/png', path: '/Users/me/Library/Application Support/Clubhouse/chat-attachments/durable_chat/shot.png', mediaRef: MEDIA_REF, width: 1179, height: 2556 },
  ] }, { turnId: 'turn_1' }),
  envelope(6, 'agent_message', { messageId: 'amsg_1', text: 'It shows the **settings** page.' }, { turnId: 'turn_1' }),
  envelope(7, 'tool_call', { toolCallId: 'tool_1', kind: 'execute', title: 'npm test', status: 'pending', toolName: 'Bash', rawInput: { command: 'npm test' } }, { turnId: 'turn_1' }),
  envelope(8, 'permission_request', { requestId: 'perm_1', title: 'Run npm test', description: 'npm test', toolCallId: 'tool_1', toolName: 'Bash', options: PERMISSION_OPTIONS }, { turnId: 'turn_1' }),
  envelope(9, 'question', { requestId: 'q_1', questions: [{ id: 'which', prompt: 'Which branch?', header: 'Branch', options: [{ id: 'main', label: 'main' }, { id: 'dev', label: 'dev', description: 'Next release' }], multiSelect: false, allowFreeText: true }] }, { turnId: 'turn_1' }),
  envelope(10, 'usage', { scope: 'session', tokens: { input: 1200, output: 300, total: 1500 }, costUsd: 0.04, context: { used: 30000, size: 200000 } }),
  envelope(11, 'queue_state', { queuedMessageIds: ['msg_q'], transition: { messageIds: ['msg_q'], status: 'queued' } }),
  envelope(12, 'commands_available', { commands: [{ name: 'compact', description: 'Clear conversation history but keep a summary in context', inputHint: '<optional custom summarization instructions>', startOnly: true },
    { name: 'review', description: 'Review a pull request', inputHint: '<pr>' }, { name: 'frontend-design', description: 'Create distinctive, production-grade frontend interfaces' }] }),
];

function chatRuntime(agentId: string, sessionId: string, caps: Record<string, unknown>, events: ChatEvent[], full: boolean) {
  return {
    kind: 'chat', agentId, isRunning: () => true, getState: () => 'waiting_permission', getSessionId: () => sessionId,
    getCapabilities: () => caps, readTranscript: async () => ({ events }),
    sendMessage: async (_blocks: unknown, opts: { delivery: string }) => ({ delivery: opts.delivery === 'auto' ? 'prompt' : opts.delivery, messageId: `msg_${opts.delivery}` }),
    interrupt: async () => {},
    respondPermission: async () => {},
    answerQuestion: async () => {},
    getPendingPermissionOptions: (id: string) => (id === 'perm_1' ? PERMISSION_OPTIONS : undefined),
    hasPendingQuestion: (id: string) => id === 'q_1',
    getQueueState: () => (full ? { queuedMessageIds: ['msg_q'], queueStateSeq: 11, queueRemovalSupported: true } : { queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: false }),
    ...(full ? { removeQueued: async (ids: string[]) => ids, setModel: async () => {}, setLevel: async () => {} } : { setModel: async () => {} }),
  };
}

function resetWorld() {
  W.projects = [
    { id: 'proj_app', name: 'app', displayName: 'App', path: APP, color: 'indigo', icon: 'proj_app.png' },
    { id: 'proj_docs', name: 'docs', path: '/work/docs' },
  ];
  W.durables = {
    [APP]: [
      { id: 'durable_chat', name: 'planner', color: 'indigo', emoji: '🦊', icon: 'durable_chat.png', orchestrator: 'claude-code', model: 'opus',
        branch: 'planner/standby', worktreePath: `${APP}/.clubhouse/agents/planner`, createdAt: '2026-10-01T09:00:00.000Z', lastSessionId: 'sess_live', mcpIds: ['github'],
        orchestration: { orchestrate: true, maxHelpers: 3 } },
      { id: 'durable_basic', name: 'reviewer', color: 'teal', orchestrator: 'codex-cli', createdAt: '2026-10-02T09:00:00.000Z', lastSessionId: 'sess_basic' },
      { id: 'durable_sleepy', name: 'brave-otter', color: 'amber', branch: 'brave-otter/standby', worktreePath: `${APP}/.clubhouse/agents/brave-otter`,
        createdAt: '2026-10-03T09:00:00.000Z', lastSessionId: 'sess_old', idleSleep: 60 },
      { id: 'durable_term', name: 'shell-runner', color: 'rose', orchestrator: 'claude-code', runtimeMode: 'terminal', createdAt: '2026-10-04T09:00:00.000Z' },
      { id: 'durable_fresh', name: 'fresh', color: 'cyan', createdAt: '2026-10-05T09:00:00.000Z', creation: { state: 'creating', startedAt: '2026-10-05T09:00:00.000Z' } },
      { id: 'durable_docs', name: 'Docs', color: 'violet', parentAgentId: 'durable_chat', worktreePath: `${APP}/.clubhouse/agents/docs`, createdAt: '2026-10-06T09:00:00.000Z' },
    ],
    [DISPATCHER_PATH]: [
      { id: 'durable_dispatcher', name: 'Dispatcher', color: 'indigo', orchestrator: 'claude-code', freeAgentMode: true,
        // A Dispatcher created before #2901 still has this legacy field; nothing reads it.
        persona: 'dispatcher',
        idleSleep: 'never', runtimeMode: 'chat', createdAt: '2026-10-07T09:00:00.000Z', lastSessionId: 'sess_dispatch' },
    ],
  };
  W.dispatcher = { enabled: false, running: false };
  W.dispatcherRequestsUnderWay = 0;
  W.dispatcherSettings = { level: 'standard', models: { byHand: false, chat: null, work: null }, personality: { preset: 'concise', text: 'Be short and direct. Lead with the answer, use as few words as it takes, and skip pleasantries. Add detail only when asked.' } };
  W.running = new Set(['durable_term']);
  W.revert = new Set();
  W.transcripts = {
    durable_sleepy: [
      { v: 2, agentId: 'durable_sleepy', sessionId: 'sess_old', seq: 1, ts: ts(1), type: 'user_message', data: { messageId: 'old_1', source: 'user', delivery: 'prompt', content: [{ type: 'text', text: 'Rename the module' }] } },
      { v: 2, agentId: 'durable_sleepy', sessionId: 'sess_old', seq: 2, ts: ts(2), type: 'agent_message', data: { messageId: 'old_2', text: 'Renamed.' } },
      { v: 2, agentId: 'durable_sleepy', sessionId: 'sess_old', seq: 3, ts: ts(3), type: 'session_ended', data: { reason: 'idle_timeout' } },
    ],
  };
  W.sessions = {
    durable_chat: [
      { sessionId: 'sess_live', nativeSessionId: 'native-live', driver: 'claude_agent_sdk', provider: 'claude-code', startedAt: ts(1), lastActiveAt: ts(11), title: 'Wire the IPC', lastSeq: 11 },
      { sessionId: 'sess_prev', provider: 'claude-code', startedAt: NOW - 86_400_000, lastActiveAt: NOW - 86_000_000, endedAt: NOW - 86_000_000, lastSeq: 40 },
    ],
  };
  W.projectsThrow = false;
  W.spawnShellError = null;
  W.helperStart = 'approve';
  W.dispose = { ok: true, stopped: true };
  W.projectStateReady = true;
  W.finishedReady = true;
  clearChatRuntimes();
  registerChatRuntime(chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, LIVE_TRANSCRIPT, true) as never);
  registerChatRuntime(chatRuntime('durable_basic', 'sess_basic', BASIC_CAPS, [
    { v: 2, agentId: 'durable_basic', sessionId: 'sess_basic', seq: 1, ts: ts(1), type: 'session_started', data: { driver: 'codex_app_server', provider: 'codex-cli', cwd: APP, resumed: false, model: 'gpt-5', level: 'ask', capabilities: BASIC_CAPS } } as ChatEvent,
  ], false) as never);
  (projectStateStore as unknown as { setForTests: (s: object) => void }).setForTests({
    pinnedProjectIds: ['proj_app'], inactiveProjectIds: [], projectActivity: { proj_app: NOW - 5 * 60_000, proj_docs: NOW - 9 * 86_400_000 }, idleDays: 7,
  });
  (finishedQuickStore as unknown as { setForTests: (s: object) => void }).setForTests({
    proj_app: [
      { id: 'quick_done', projectId: 'proj_app', name: 'calm-heron', mission: 'Write the release notes', summary: 'Wrote docs/release.md', filesModified: ['docs/release.md'], exitCode: 0, completedAt: NOW - 3_600_000, parentAgentId: 'durable_chat' },
      { id: 'quick_stopped', projectId: 'proj_app', name: 'bold-lynx', mission: 'Profile the build', summary: null, filesModified: [], exitCode: 130, completedAt: NOW - 7_200_000, cancelled: true },
    ],
    proj_docs: [],
  });
  annexServer._testing.trackedQuickAgents.clear();
  annexServer._testing.trackedQuickAgents.set('quick_1', {
    id: 'quick_1', name: 'swift-fox', kind: 'quick', status: 'running', prompt: 'Fix the flaky test', model: null, orchestrator: 'claude-code',
    freeAgentMode: false, parentAgentId: 'durable_chat', projectId: 'proj_app', spawnedAt: NOW - 120_000,
  });
  _resetStartRequestsForTesting({ keepListeners: true });
  _resetDisposeRequestsForTesting();
  _resetGrantRequestsForTesting({ keepListeners: true });
  W.grantSaves = [];
  W.grantSaveFails = false;
}

function helperStart(args: Record<string, string> = { model: 'opus' }, warning?: HelperStartWarning): string {
  const result = recordStartRequest(APP, 'durable_chat', 'planner', { name: 'impl-ipc', task: 'Wire the IPC', ...args }, NOW - 600_000, warning);
  if (!result.ok) throw new Error('start request not recorded');
  return result.request.requestId;
}
function helperDispose(checks: Record<string, unknown> = { dirty: 2, unpushed: 1, unmerged: 0 }, forceRequested = true): string {
  recordDisposeRequest(APP, 'durable_docs', 'durable_chat', { projectPath: APP, orchestratorId: 'durable_chat', helperId: 'durable_docs', helperName: 'Docs', checks, forceRequested } as never, NOW - 300_000);
  return listDisposeRequests().find((r) => r.request.helperId === 'durable_docs')!.requestId;
}

/** The Dispatcher's Remove device call held by Ask first (#3068), as ask-first.ts records it. `id` is the device's fingerprint. */
function grantCall(at = NOW - 120_000, id = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99'): string {
  const args = { id };
  const detail = 'Remove Phone (phone, in this network). A device in the network goes from this computer and from the computers paired directly with this one. Another computer may keep it until it is removed there too. It comes back here only when a person pairs it again.';
  const argumentsText = JSON.stringify(args, null, 2);
  const result = recordGrantRequest(callKey('durable_dispatcher', 'remove_device', args), {
    kind: 'call', agentId: 'durable_dispatcher', agentName: 'Dispatcher', projectPath: DISPATCHER_PATH, actions: ['device.manage'], where: 'the app',
    toolName: 'remove_device', details: `${detail}\n\n${argumentsText}`, detail, argumentsText, reason: 'You said the phone was lost.',
  }, at);
  if (!result.ok) throw new Error('grant request not recorded');
  return result.request.requestId;
}
/** planner's request_grant ask (#3021). */
function grantAsk(at = NOW - 60_000): string {
  const result = recordGrantRequest('grant\0durable_chat\0settings.app.write', {
    kind: 'grant', agentId: 'durable_chat', agentName: 'planner', projectPath: APP, actions: ['settings.app.write'], where: 'the app',
    target: { kind: 'app' }, reason: 'To set the cheap model for easy tasks.',
  }, at);
  if (!result.ok) throw new Error('grant request not recorded');
  return result.request.requestId;
}

// ── Clients ──────────────────────────────────────────────────────────────────

function certificate(cn: string) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' }).toString());
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(NOW - 86_400_000); cert.validity.notAfter = new Date(NOW + 365 * 86_400_000);
  cert.setSubject([{ name: 'commonName', value: cn }]); cert.setIssuer(cert.subject.attributes);
  cert.sign(forge.pki.privateKeyFromPem(keyPem), forge.md.sha256.create());
  return { cert: forge.pki.certificateToPem(cert), key: keyPem };
}

let port = 0;
let client: { cert: string; key: string };
let epoch = '';
let bearerToken = '';

interface Reply { status: number; body: any; headers?: Record<string, unknown> }
function send(method: string, route: string, body?: Buffer | object, opts: { client?: typeof client | null; headers?: Record<string, string> } = {}): Promise<Reply> {
  // Cases change what the desktop would read between requests, without the events that go with a real change.
  annexServer._testing.clearSettingsCaches();
  return new Promise((resolve, reject) => {
    const raw = Buffer.isBuffer(body) ? body : body ? Buffer.from(JSON.stringify(body)) : undefined;
    const req = https.request({ host: '127.0.0.1', port, path: route, method, ...(opts.client === null ? {} : opts.client ?? client),
      // Loopback self-signed test certificates; the phone pins the desktop certificate.
      rejectUnauthorized: false, agent: false,
      headers: { 'Content-Type': 'application/json', ...(raw && { 'Content-Length': String(raw.length) }), ...opts.headers } }, (res) => {
      let data = ''; res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode!, body: data && !res.headers['content-type']?.startsWith('image/') ? JSON.parse(data) : null, headers: res.headers }));
    });
    req.on('error', reject); if (raw) req.write(raw); req.end();
  });
}
const pickIconHeaders = (headers: Record<string, unknown>) => Object.fromEntries(
  ['etag', 'cache-control', 'content-type', 'content-length'].filter((name) => headers[name] !== undefined).map((name) => [name, headers[name]]),
) as Record<string, string>;
const exchange = async (method: string, route: string, body?: object) => ({ request: { method, path: route, ...(body && { body }) }, response: await send(method, route, body).then(({ status, body }) => ({ status, body })) });

/** A busy machine is slow here, not wrong: each request is a fresh mTLS handshake. These only bound how long a failure takes to report. */
const TEST_TIMEOUT_MS = 30_000;
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

type FakeWs = EventEmitter & { readyState: number; send: ReturnType<typeof vi.fn>; ping: () => void; close: () => void };
async function connect(auth: 'mtls' | 'bearer' = 'mtls', opts: { iconRefs?: boolean; fingerprint?: string } = {}): Promise<FakeWs> {
  const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: () => {} }) as FakeWs;
  if (opts.iconRefs) annexServer._testing.wsIconRefs.add(ws as never);
  annexServer._testing.wsAuthTypes.set(ws as never, auth);
  const fingerprint = opts.fingerprint ?? 'mobile-fixture-identity';
  if (auth === 'mtls') annexServer._testing.registerPeerSocket(ws as never, fingerprint, (W.peers.get(fingerprint) as { tlsCertificateFingerprint: string }).tlsCertificateFingerprint);
  annexServer._testing.wss!.clients.add(ws as never);
  annexServer._testing.wss!.emit('connection', ws);
  // Incremental broadcasts can reach a new socket before its asynchronous snapshot.
  await eventually(() => expect(frames(ws).some((frame) => frame.type === 'snapshot')).toBe(true));
  return ws;
}
const frames = (ws: FakeWs) => ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
/** Send a client frame and collect what this connection gets back. */
async function roundTrip(ws: FakeWs, frame: object, count = 1) {
  ws.send.mockClear();
  ws.emit('message', JSON.stringify(frame));
  // count 0: frames that get no reply are handled synchronously, within the emit above.
  if (count > 0) await eventually(() => expect(ws.send.mock.calls.length).toBeGreaterThanOrEqual(count));
  return frames(ws);
}

// ── Commands ─────────────────────────────────────────────────────────────────

let nextCommand = 0;
const commandFixtures = new Map<string, Array<{ name: string; request: object; response: Reply }>>();
async function command(name: string, fields: Record<string, unknown>, opts: { epoch?: string; commandId?: string; version?: number } = {}) {
  const request = { version: opts.version ?? 1, epoch: opts.epoch ?? epoch, commandId: opts.commandId ?? `cmd_${String(++nextCommand).padStart(3, '0')}`, ...fields };
  const { status, body } = await send('POST', '/api/v1/mobile/commands', request);
  if (name.startsWith('v2:')) return { status, body, request };
  const type = String(fields.type);
  const key = (MOBILE_COMMAND_TYPES as readonly string[]).includes(type) && !name.startsWith('common:') ? type : '_common';
  const list = commandFixtures.get(key) ?? [];
  list.push({ name: name.replace(/^common:/, ''), request, response: { status, body } });
  commandFixtures.set(key, list);
  return { status, body };
}

/** Sequence numbers depend on what the suite published before; the shape is the contract. The cursor sent becomes 1000. */
function renumberFrames(list: any[], before: number) {
  const offset = (n: number) => (typeof n === 'number' ? n - before + 1000 : n);
  return list.map((f) => ({ ...f, ...('seq' in f && { seq: offset(f.seq) }), ...('fromSeq' in f && { fromSeq: offset(f.fromSeq) }),
    ...('toSeq' in f && { toSeq: offset(f.toSeq) }), ...('lastSeq' in f && { lastSeq: offset(f.lastSeq) }), ...('oldestAvailable' in f && { oldestAvailable: 1 }) }));
}

// ── Suite ────────────────────────────────────────────────────────────────────

describe('Annex mobile contract fixtures', { timeout: TEST_TIMEOUT_MS }, () => {
  beforeAll(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    // Clear chat and Forget everything tokens are salted per app run; fixed here so the files don't change.
    _setConfirmationSaltForTesting('fixture-salt');
    const server = certificate('clubhouse-fixture-desktop');
    client = certificate('mobile-fixture-identity');
    W.tls = { ...server, requestCert: true, rejectUnauthorized: false };
    W.tlsFingerprint = new crypto.X509Certificate(server.cert).fingerprint256;
    resetWorld();
    annexServer.start();
    await eventually(() => expect(annexServer.getStatus().port).toBeGreaterThan(0));
    port = annexServer.getStatus().port;
    const publicKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const pair = await send('POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, alias: 'Mason’s iPhone', icon: 'iphone', color: 'emerald', pairingMode: 'persistent' });
    expect(pair.status).toBe(200);
    bearerToken = pair.body.token;
    fixtures.set('pairing.json', { request: { method: 'POST', path: '/pair', body: { pin: '123456', publicKey: '<base64 Ed25519 SPKI DER>', alias: 'Mason’s iPhone', icon: 'iphone', color: 'emerald', pairingMode: 'persistent' } },
      // The client certificate is generated per run.
      response: { status: pair.status, body: { ...pair.body, tlsCertificateFingerprint: Array(32).fill('AB').join(':') } } });
  }, TEST_TIMEOUT_MS);
  afterAll(() => { annexServer.stop(); clearChatRuntimes(); });
  // restoreMocks clears the clock between tests.
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    // The fixtures are stamped from NOW, a fixed date, while the record started at the real load time.
    // Cover them, as if sent since start, so approvals don't depend on today's date.
    _forgetSentPermissionsForTest(0);
  });

  it('capabilities', async () => {
    const res = await send('GET', '/api/v1/mobile/capabilities');
    expect(res.status).toBe(200);
    expect(res.body.controlAvailable).toBe(true);
    expect(res.body.handoffs).toMatchObject({ version: 1, enabled: true, commands: ['handoff.offer', 'handoff.respond', 'handoff.cancel'] });
    expect(res.body.groupRoles).toMatchObject({ phoneAllowed: true, methods: ['GET', 'POST'], outcomeMethod: 'GET' });
    expect(res.body.managedCreate).toEqual({ version: 1 });
    expect(res.body.chatDelta).toEqual({
      version: 1, path: '/api/v1/mobile/agents/{agentId}/chat', afterSeqParam: 'afterSeq', sessionIdParam: 'sessionId', defaultLimit: 100, maxLimit: 2000, supportsNotModified: true,
    });
    expect(res.body.wsResume).toEqual({ version: 1, params: ['sinceSeq', 'epoch', 'sessionId', 'capsHash'], frames: ['resume:ok', 'replay:start', 'replay:end', 'replay:gap'] });
    expect(res.body.progressiveSnapshot).toEqual({ version: 1, connectParam: 'progressive=1', tier1Type: 'snapshot:tier1', tier2Type: 'snapshot:tier2', patches: ['agent:updated', 'project:updated', 'network:updated'] });
    expect(res.body.backgroundLease).toEqual({ version: 1, clientFrames: ['client:backgrounding', 'client:foreground'], serverFrames: ['lease:ack'], defaultLeaseMs: 180_000, maxLeaseMs: 300_000 });
    expect(res.body.providerControl).toEqual({ version: 1, preview: 'agent.providerPreview', change: 'agent.providerChange', stoppedAcknowledgment: true, strictStart: true });
    expect(res.body.providerControlV2).toMatchObject({ version: 2, requestContractVersion: 2, applyStartsAgent: false });
    expect(res.body.providerStartV2).toMatchObject({ version: 2, command: 'agent.start' });
    epoch = res.body.epoch;
    // The bound port is the OS's choice.
    if (res.body.routes) res.body.routes.port = 7432;
    fixtures.set('capabilities.json', { request: { method: 'GET', path: '/api/v1/mobile/capabilities' }, response: { status: res.status, body: res.body } });
  });

  it('WebSocket snapshot and REST catalog', async () => {
    const ws = await connect();
    const [snapshot] = frames(ws);
    expect(snapshot.type).toBe('snapshot');
    expect(snapshot.payload).toHaveProperty('projectState');
    expect(snapshot.payload).toHaveProperty('finishedQuickAgents');
    expect(snapshot.payload.theme.emphasis).toBe(catppuccinMocha.colors.emphasis);
    expect(snapshot.payload).not.toHaveProperty('pendingGrantRequests');
    const durable = (id: string) => snapshot.payload.agents.proj_app.find((a: { id: string }) => a.id === id);
    expect(durable('durable_docs').parentAgentId).toBe('durable_chat');
    expect(durable('durable_chat')).not.toHaveProperty('parentAgentId');
    // The host platform is the machine's; record it as a Mac's so the file is the same on every CI runner.
    expect(snapshot.payload.ptyHost.platform).toBe(process.platform);
    snapshot.payload.ptyHost = annexPtyHost('darwin', undefined);
    fixtures.set('snapshot.json', { direction: 'desktop-to-phone', frame: snapshot });
    // Helper requests, both kinds, as the snapshot lists them.
    helperStart(); helperDispose();
    const withHelpers = await connect();
    const helperFrame = frames(withHelpers)[0];
    expect(helperFrame.payload.helperRequests).toHaveLength(2);
    fixtures.set('snapshot-helper-requests.json', { direction: 'desktop-to-phone', field: 'helperRequests', value: helperFrame.payload.helperRequests });
    _resetStartRequestsForTesting({ keepListeners: true }); _resetDisposeRequestsForTesting();
    fixtures.set('rest-catalog.json', {
      projects: await exchange('GET', '/api/v1/projects'),
      agents: await exchange('GET', '/api/v1/projects/proj_app/agents'),
      unknownProject: await exchange('GET', '/api/v1/projects/missing/agents'),
    });
  });

  it('a snapshot over its limit, and the routes for what it left out', async () => {
    W.canvases = [{ id: 'canvas_1', name: 'Main', views: [{ id: 'cv_1', type: 'sticky-note', content: 'x'.repeat(9 * 1024 * 1024) }] }];
    // A phone never had the canvases, so its snapshot fits as it is.
    const onPhone = frames(await connect()).find((f) => f.type === 'snapshot').payload;
    for (const field of ['canvasState', 'appCanvasState', 'terminalColors', 'snapshotTruncated']) expect(onPhone).not.toHaveProperty(field);
    // The marker as a desktop gets it, and as a phone did from an older desktop.
    W.peers.set('desktop-fixture-identity', { ...W.peers.get('mobile-fixture-identity'), fingerprint: 'desktop-fixture-identity', icon: 'computer' });
    const controller = await connect('mtls', { fingerprint: 'desktop-fixture-identity' });
    const snapshot = frames(controller).find((f) => f.type === 'snapshot').payload;
    controller.readyState = 3;
    controller.emit('close', 1000);
    annexServer._testing.wss!.clients.delete(controller as never);
    W.peers.delete('desktop-fixture-identity');
    expect(snapshot).not.toHaveProperty('canvasState');
    expect(snapshot).not.toHaveProperty('appCanvasState');
    expect(snapshot.snapshotTruncated.bytes).toBeGreaterThan(9 * 1024 * 1024);
    // The agents and icons are still there.
    expect(snapshot.agents.proj_app.length).toBeGreaterThan(0);
    expect(Object.keys(snapshot.agentIcons).length).toBeGreaterThan(0);
    fixtures.set('snapshot-truncated.json', {
      direction: 'desktop-to-phone',
      note: 'A field in omitted is unknown, not empty: keep what you have. bytes is pinned here, and is the frame size before anything was given up.',
      value: { snapshotTruncated: { ...snapshot.snapshotTruncated, bytes: 9437184 } },
    });

    W.canvases = [{ id: 'canvas_1', name: 'Main', views: [] }];
    const project = await exchange('GET', '/api/v1/mobile/canvas/proj_app');
    const app = await exchange('GET', '/api/v1/mobile/canvas');
    W.canvases = null;
    const none = await exchange('GET', '/api/v1/mobile/canvas/proj_app');
    const missing = await exchange('GET', '/api/v1/mobile/canvas/nope');
    expect(project.response.status).toBe(200);
    expect(missing.response.status).toBe(404);
    fixtures.set('canvas-route.json', { project, app, none, missing });
  });

  it('chat snapshots and sessions', async () => {
    const live = await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat');
    expect(live.response.body.chatControls).toMatchObject({ model: 'opus', startModel: 'opus' });
    expect(live.response.body.slashCommands).toHaveLength(3);
    expect(JSON.stringify(live)).not.toContain('/Users/me');
    fixtures.set('chat-snapshot.json', live);
    const sleeping = await exchange('GET', '/api/v1/mobile/agents/durable_sleepy/chat');
    expect(sleeping.response.body.readOnly).toBe(true);
    fixtures.set('chat-snapshot-sleeping.json', sleeping);
    fixtures.set('chat-snapshot-errors.json', {
      agentNotFound: await exchange('GET', '/api/v1/mobile/agents/missing/chat'),
      invalidQuery: await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat?limit=0'),
    });
    fixtures.set('chat-page.json', await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat?beforeSeq=6&limit=2'));
    fixtures.set('chat-sessions.json', await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat/sessions'));
  });

  it('exposes the original model in snapshots and bounded pages after a live model change (#3408)', async () => {
    const events = [...LIVE_TRANSCRIPT, envelope(13, 'model_changed', { modelId: 'sonnet', effort: 'high' })];
    registerChatRuntime(chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, events, true) as never);
    try {
      const snapshot = await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat');
      const page = await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat?limit=1');
      for (const response of [snapshot, page]) {
        expect(response.response.status).toBe(200);
        expect(response.response.body.chatControls).toMatchObject({ model: 'sonnet', startModel: 'opus' });
      }
      expect(page.response.body.events).toHaveLength(1);
      expect(page.response.body.events[0].type).toBe('model_changed');
      fixtures.set('chat-start-model.json', { note: 'The running session changed from opus to sonnet. The durable agent still saves opus for its next start.', snapshot, page });
    } finally {
      registerChatRuntime(chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, LIVE_TRANSCRIPT, true) as never);
    }
  });

  it('agent state, for catching up after a reconnect', async () => {
    const state = await exchange('GET', '/api/v1/mobile/agents/state');
    const agents = state.response.body.agents as Array<{ agentId: string; status: string; sessionState: string | null }>;
    expect(agents.find((a) => a.agentId === 'durable_sleepy')).toMatchObject({ status: 'sleeping', sessionState: null });
    expect(agents.find((a) => a.agentId === 'durable_chat')?.sessionState).not.toBeNull();
    fixtures.set('agent-state.json', state);
  });

  it('a durable agent going to sleep', async () => {
    const ws = await connect();
    ws.send.mockClear();
    W.ptyExit.at(-1)!('durable_chat', 0);
    // pty:exit reaches the phone's terminal only; agent:status is what its agent list hears.
    fixtures.set('agent-sleep.json', { direction: 'desktop-to-phone', frames: frames(ws) });
  });

  it('advertises additive project management routes and human approval receipts', async () => {
    const add = await exchange('POST', '/api/v1/mobile/projects/add', { path: '/projects/chosen', operationId: 'chosen-project' });
    expect(add.response.status).toBe(202);
    const close = await exchange('POST', '/api/v1/mobile/projects/proj_app/close', { operationId: 'close-project' });
    expect(close.response.status).toBe(200);
    const queued = await exchange('POST', '/api/v1/mobile/projects/add', { path: '/projects/empty-host', operationId: 'empty-host' });
    expect(queued.response.status).toBe(202);
    fixtures.set('project-management-v1.json', { add, close, queued });
  });

  it('exposes reset, environment defaults and import progress/cancel without a protocol bump', async () => {
    const cases = {
      defaults: await exchange('GET', '/api/v1/mobile/projects/proj_app/defaults'),
      saveDefaults: await exchange('POST', '/api/v1/mobile/projects/proj_app/defaults', { operationId: 'save-defaults', patch: { agentDefaults: { sourceControlProvider: 'azure-devops' } } }),
      resetPreview: await exchange('GET', '/api/v1/mobile/projects/proj_app/reset-preview'),
      reset: await exchange('POST', '/api/v1/mobile/projects/proj_app/reset', { operationId: 'reset', confirmName: 'App', expectedDigest: 'example-reviewed-digest' }),
      imports: await exchange('GET', '/api/v1/mobile/projects/imports'),
      cancelImport: await exchange('POST', '/api/v1/mobile/projects/imports/cancel', { operationId: 'cancel', importId: 'owned-import', destination: '/projects/imported' }),
    };
    for (const name of ['saveDefaults', 'reset', 'cancelImport'] as const) expect(cases[name].response.status).toBe(202);
    for (const name of ['defaults', 'resetPreview', 'imports'] as const) expect(cases[name].response.status).toBe(200);
    fixtures.set('project-maintenance-v1.json', cases);
  });

  it('create options and agent settings', async () => {
    const createOptions = await exchange('GET', '/api/v1/mobile/projects/proj_app/create-options');
    expect(createOptions.response.body.managed).toEqual({ defaultOn: true, templates: [
      { id: 'builtin-template-helper', name: 'Helper', description: 'A focused helper', builtin: true },
      { id: 'user-lead', name: 'Team lead', description: 'Coordinates work', builtin: false, orchestrator: 'claude-code', model: 'opus', access: 'plan' },
    ] });
    fixtures.set('create-options.json', createOptions);
    fixtures.set('create-options-errors.json', { projectNotFound: await exchange('GET', '/api/v1/mobile/projects/missing/create-options') });
    const settings = await exchange('GET', '/api/v1/mobile/agents/durable_sleepy/settings');
    expect(settings.response.body.details.changes).toMatchObject({ files: 2 });
    fixtures.set('agent-settings.json', settings);
    expect(settings.response.body).not.toHaveProperty('parentAgentId');
    fixtures.set('agent-settings-running.json', await exchange('GET', '/api/v1/mobile/agents/durable_chat/settings'));
    // A helper names its parent (#2618), which is how a phone knows Connect to Dispatcher doesn't apply.
    const helper = await exchange('GET', '/api/v1/mobile/agents/durable_docs/settings');
    expect(helper.response.body).toMatchObject({ parentAgentId: 'durable_chat', orchestration: { connectToDispatcher: false } });
    fixtures.set('agent-settings-helper.json', helper);
    fixtures.set('agent-settings-errors.json', { agentNotFound: await exchange('GET', '/api/v1/mobile/agents/missing/settings') });
    // The Clubhouse MCP always runs (D69): mcpEnabled stays in the contract, always true.
    expect(settings.response.body.orchestration).toMatchObject({ mcpEnabled: true });
  });

  it('PHONE16 original read handles retain/clear axes, refuse stale mixed target writes and keep legacy updates separate', async () => {
    const row = structuredClone(W.durables[APP].find(agent => agent.id === 'durable_sleepy')!); row.id = 'durable_policy_fixture';
    W.durables[APP].push(row);
    try {
      Object.assign(row, { orchestrator: 'codex-cli', sandbox: 'read-only', approvalPolicy: 'on-request', access: 'full_access', freeAgentMode: true });
      const view = await exchange('GET', '/api/v1/mobile/agents/durable_policy_fixture/settings');
      expect(view.response.status).toBe(200);
      const expectedState = view.response.body.executionPolicy.expectedState;
      const request = { version: 1, epoch, commandId: 'phone16-clear', type: 'agent.update', agentId: row.id, approvalPolicy: null, expectedState, name: 'phone-policy-name', access: 'full_access' };
      const clear = await exchange('POST', '/api/v1/mobile/commands', request);
      expect(clear.response.body).toMatchObject({ status: 'completed' });
      expect(row).toMatchObject({ name: 'phone-policy-name', sandbox: 'read-only', access: 'full_access' }); expect(row).not.toHaveProperty('approvalPolicy');
      const replay = await exchange('POST', '/api/v1/mobile/commands', { ...request, commandId: 'phone16-spent' });
      expect(replay.response.body.error.code).toBe('execution_policy_stale');
      const fresh = await exchange('GET', '/api/v1/mobile/agents/durable_policy_fixture/settings');
      expect(fresh.response.body.executionPolicy.resolved).toMatchObject({ version: 1, sandbox: { state: 'known', value: 'read-only', source: 'agent_override', applies: 'next_start' }, approvalPolicy: { state: 'known', value: 'never', source: 'agent_access', applies: 'next_start' }, runningSession: { state: 'unavailable' } });
      const previous = structuredClone(row); row.createdAt = 'replacement-incarnation';
      const replacement = await exchange('POST', '/api/v1/mobile/commands', { ...request, commandId: 'phone16-replaced', expectedState: fresh.response.body.executionPolicy.expectedState, sandbox: 'workspace-write', color: 'rose' });
      expect(replacement.response.body.error.code).toBe('execution_policy_stale'); expect(row.color).toBe(previous.color); expect(row.sandbox).toBe(previous.sandbox);
      const legacy = await exchange('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'phone16-legacy', type: 'agent.update', agentId: row.id, idleSleep: 30 });
      expect(legacy.response.body.status).toBe('completed');
      fixtures.set('execution-policy-v1.json', { note: 'Synthetic mTLS/routes with real parser, bounded original read handles and mobile service; native cache/atomic-file proof is separate. Omitted axes retain, null clears only one. No runtime or device action.', view, clear, afterReset: fresh, spent: replay, replacement, legacy });
    } finally { W.durables[APP] = W.durables[APP].filter(agent => agent !== row); }
  });

  it('PHONE16 optional full-ledger and missing-registration failures keep the complete ordinary settings GET', async () => {
    const row = structuredClone(W.durables[APP].find(agent => agent.id === 'durable_sleepy')!);
    Object.assign(row, { id: 'durable_policy_fallback', orchestrator: 'codex-cli', name: 'Fallback identity', model: 'host-model', access: 'ask', orchestration: { maxHelpers: 2 } });
    W.durables[APP].push(row); mobileExecutionPolicies.clear();
    try {
      const initial = await send('GET', `/api/v1/mobile/agents/${row.id}/settings`);
      expect(initial.status).toBe(200); expect(initial.body.executionPolicy.expectedState).toMatch(/^[a-f0-9]{48}$/);
      const { executionPolicy: _handle, ...base } = initial.body;
      expect(base).toMatchObject({ settings: { name: { value: 'Fallback identity' }, model: { value: 'host-model' }, access: { value: 'ask' } }, orchestration: { maxHelpers: 2 } });
      mobileExecutionPolicies.clear();
      for (let i = 0; i < 128; i++) await mobileExecutionPolicies.issue({ id: 'proj_app', path: APP }, row as DurableAgentConfig,
        { provider: 'codex-cli', runtime: 'terminal' }, `full-ledger-owner-${i}`, () => {});
      const full = await send('GET', `/api/v1/mobile/agents/${row.id}/settings`);
      expect(full.status).toBe(200); expect(full.body).toEqual(base); expect(full.body).not.toHaveProperty('executionPolicy');
      mobileExecutionPolicies.clear(); W.policyRegistrationMissing = true;
      const missing = await send('GET', `/api/v1/mobile/agents/${row.id}/settings`);
      expect(missing.status).toBe(200); expect(missing.body).toEqual(base); expect(missing.body).not.toHaveProperty('executionPolicy');
      // Old readers need only the ordinary settings fields, without a new capability.
      expect(missing.body.settings.orchestrator.resolved).toBe('codex-cli'); expect(missing.body.options).toEqual(initial.body.options);
    } finally {
      W.policyRegistrationMissing = false; mobileExecutionPolicies.clear(); W.durables[APP] = W.durables[APP].filter(agent => agent !== row);
    }
  });

  it.each(['withdrawal', 'explicit_revocation'] as const)('PHONE16 optional issuance fallback never publishes settings after authority retires (%s)', async kind => {
    const row = structuredClone(W.durables[APP].find(agent => agent.id === 'durable_sleepy')!);
    Object.assign(row, { id: 'durable_policy_retired', orchestrator: 'codex-cli' }); W.durables[APP].push(row);
    const originalPeers = [...W.peers.entries()]; mobileExecutionPolicies.clear();
    try {
      W.policyRegistrationMissing = true;
      W.policyBeforeRegistration = () => {
        if (kind === 'explicit_revocation') throw new MobileControlError('authorization_revoked', 403);
        W.peers.clear();
      };
      const retired = await send('GET', `/api/v1/mobile/agents/${row.id}/settings`);
      expect(retired.status).toBe(403); expect(retired.body).toEqual({ error: 'authorization_revoked' });
      expect(retired.body).not.toHaveProperty('settings'); expect(retired.body).not.toHaveProperty('executionPolicy');
    } finally {
      W.policyRegistrationMissing = false; W.policyBeforeRegistration = undefined;
      for (const [fingerprint, peer] of originalPeers) W.peers.set(fingerprint, peer);
      mobileExecutionPolicies.clear(); W.durables[APP] = W.durables[APP].filter(agent => agent !== row);
    }
  });

  describe('chat.question ids and the 1 MiB request body limit (#2676)', () => {
    const LIMIT = 1024 * 1024;
    const ROUTE = '/api/v1/mobile/commands';
    /** A command with these full-length ids, padded with answer text to `size` UTF-8 bytes if given. */
    const body = (ids: string[], size?: number) => {
      const request = { version: 1, epoch, commandId: `cmd_body_${ids.length}_${size ?? 0}_${ids[0].codePointAt(64000)}`, type: 'chat.question', agentId: 'durable_chat', sessionId: 'sess_live', requestId: 'q_1',
        answers: Object.fromEntries(ids.map((id) => [id, 'a'])) };
      if (size) request.answers[ids[0]] = 'a'.repeat(size - Buffer.byteLength(JSON.stringify(request)) + 1);
      return Buffer.from(JSON.stringify(request));
    };
    const ids = (unit: string, count: number) => Array.from({ length: count }, (_, i) => String(i).padStart(2, '0') + unit.repeat(Math.floor((65536 - 2) / unit.length)));
    const accepted = { status: 200, body: { status: 'completed' } };
    const refusal = () => ({ version: 1, epoch, status: 'rejected', error: { code: 'too_large', message: 'too_large' } });
    const refused = async (raw: Buffer) => {
      const reply = await send('POST', ROUTE, raw);
      expect(reply).toMatchObject({ status: 413, headers: { connection: 'close' } });
      expect(reply.body).toEqual(refusal());
    };
    const answered = () => vi.spyOn(getAgentRuntime('durable_chat') as unknown as { answerQuestion: () => Promise<void> }, 'answerQuestion');

    /**
     * What a phone sees on the wire: uploads over a raw mTLS socket, reading the
     * answer as it goes. `send` stops at `stopAt` bytes (default all) and honors
     * backpressure, so `sent` is how far the upload had got. A socket error is
     * kept, not thrown: past the drain bound the client can see one.
     */
    function upload(payload: Buffer | number, opts: { chunked?: boolean; stopAt?: number; closeOnAnswer?: boolean } = {}) {
      const total = typeof payload === 'number' ? payload : payload.length;
      const block = Buffer.alloc(64 * 1024, 'a');
      return new Promise<{ raw: string; sent: number; sentAtAnswer: number | null; socketError: string | null; closedBeforeAllSent: boolean }>((resolve) => {
        let raw = '';
        let sent = 0;
        let sentAtAnswer: number | null = null;
        let socketError: string | null = null;
        const stopAt = opts.stopAt ?? total;
        const socket = tls.connect({ host: '127.0.0.1', port, ...client, rejectUnauthorized: false }, () => {
          socket.write(`POST ${ROUTE} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n${opts.chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${total}`}\r\n\r\n`);
          pump();
        });
        const pump = () => {
          while (sent < stopAt && !socket.destroyed) {
            const size = Math.min(block.length, stopAt - sent);
            const part = typeof payload === 'number' ? block.subarray(0, size) : payload.subarray(sent, sent + size);
            sent += size;
            const framed = opts.chunked ? Buffer.concat([Buffer.from(`${size.toString(16)}\r\n`), part, Buffer.from('\r\n')]) : part;
            if (!socket.write(framed)) { socket.once('drain', pump); return; }
          }
          if (opts.chunked && sent >= total && !socket.destroyed) socket.write('0\r\n\r\n');
        };
        socket.on('data', (data) => {
          sentAtAnswer ??= sent;
          raw += data.toString();
          if (opts.closeOnAnswer && raw.endsWith('}')) socket.destroy();
        });
        socket.on('error', (err) => { socketError = err.message; });
        socket.on('close', () => resolve({ raw, sent, sentAtAnswer, socketError, closedBeforeAllSent: sent < stopAt }));
      });
    }
    /** The response head and body exactly as sent. Date changes every run, so it's left out. */
    const parsed = (raw: string) => {
      const [head, bytes] = raw.split('\r\n\r\n');
      const [statusLine, ...lines] = head.split('\r\n');
      return { statusLine, headers: Object.fromEntries(lines.map((l) => l.split(': ')).filter(([name]) => name !== 'Date')), bytes };
    };
    const onTheWire = () => {
      const bytes = JSON.stringify(refusal());
      return { statusLine: 'HTTP/1.1 413 Payload Too Large', headers: { 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'x-clubhouse-server': serializeAnnexClientHeader(clientInfoContract.json.capabilities.client), 'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(bytes)), Connection: 'close' }, bytes };
    };

    it('takes exactly 1 MiB and refuses one byte more', async () => {
      const atLimit = body(ids('k', 15), LIMIT);
      expect(atLimit).toHaveLength(LIMIT);
      expect(await send('POST', ROUTE, atLimit)).toMatchObject(accepted);
      const over = body(ids('k', 15), LIMIT + 1);
      expect(over).toHaveLength(LIMIT + 1);
      await refused(over);
    });
    it('counts encoded bytes, not characters', async () => {
      const over = body(ids('€', 6));
      expect(over.toString()).not.toHaveLength(over.length);
      expect(over.toString().length).toBeLessThan(LIMIT);
      expect(over.length).toBeGreaterThan(LIMIT);
      await refused(over);
    });
    it('does not run a refused command or keep anything for it', async () => {
      const spy = answered();
      const named = (commandId: string) => ({ ...JSON.parse(body(ids('k', 15)).toString()), commandId });
      const pad = (request: Record<string, any>, bytes: number) => {
        const key = Object.keys(request.answers)[0];
        request.answers[key] = 'a'.repeat(request.answers[key].length + bytes - Buffer.byteLength(JSON.stringify(request)));
        const raw = Buffer.from(JSON.stringify(request));
        expect(raw).toHaveLength(bytes);
        return raw;
      };
      // The same command at the limit does run, so not running below means something.
      expect(await send('POST', ROUTE, pad(named('cmd_runs_at_limit'), LIMIT))).toMatchObject(accepted);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockClear();

      const over = pad(named('cmd_refused'), LIMIT + 1);
      await refused(over);
      await refused(over);
      expect(parsed((await upload(over, { chunked: true })).raw)).toEqual(onTheWire());
      expect(spy).not.toHaveBeenCalled();
      // No receipt holds the id: different content under it runs, where a kept id would be command_conflict.
      const small = { version: 1, epoch, commandId: 'cmd_refused', type: 'chat.question', agentId: 'durable_chat', sessionId: 'sess_live', requestId: 'q_1', answers: { which: 'main' } };
      expect(await send('POST', ROUTE, small)).toMatchObject(accepted);
      expect(spy).toHaveBeenCalledTimes(1);
    });
    it('delivers the answer during an upload just over the limit, and reads the upload to its end', async () => {
      const over = body(ids('k', 15), LIMIT + 1);
      const result = await upload(over);
      expect(parsed(result.raw)).toEqual(onTheWire());
      expect(result).toMatchObject({ sent: over.length, socketError: null, closedBeforeAllSent: false });
      fixtures.set('command-too-large.json', {
        note: 'requestBytes replaces the request: a real one is over 1 MiB. bodyBytes is the response body exactly as sent; Date is left out. Epoch is the desktop\'s, there is no commandId, and no receipt is kept.',
        request: { method: 'POST', path: ROUTE, requestBytes: LIMIT + 1 },
        response: { status: 413, statusLine: 'HTTP/1.1 413 Payload Too Large', headers: parsed(result.raw).headers, body: refusal(), bodyBytes: parsed(result.raw).bytes },
      });
    });
    it('answers a chunked upload once it passes the limit, before it ends', async () => {
      // The end is never sent, so an answer can only have come before it.
      const result = await upload(LIMIT * 4, { chunked: true, stopAt: LIMIT * 2, closeOnAnswer: true });
      expect(parsed(result.raw)).toEqual(onTheWire());
    });
    it('answers an upload over the drain bound, then closes before taking all of it', async () => {
      const total = 64 * LIMIT;
      const result = await upload(total);
      expect(parsed(result.raw)).toEqual(onTheWire());
      // Answered from Content-Length, long before the bound; closed well short of the whole upload.
      expect(result.sentAtAnswer).toBeLessThan(16 * LIMIT);
      expect(result.closedBeforeAllSent).toBe(true);
      expect(result.sent).toBeLessThan(total);
    });
    it('closes a stalled upload at the time bound, having answered at once', async () => {
      const realSetTimeout = globalThis.setTimeout;
      // Ten real seconds would only slow the suite; what's checked is that this delay is asked for and the socket closes on it.
      const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => realSetTimeout(fn, ms === 10_000 ? 200 : ms)) as typeof setTimeout);
      const result = await upload(4 * LIMIT, { stopAt: 64 * 1024 });
      expect(timers).toHaveBeenCalledWith(expect.any(Function), 10_000);
      expect(parsed(result.raw)).toEqual(onTheWire());
      expect(result.sent).toBe(64 * 1024);
    });
    it('stops draining when the client hangs up on the answer', async () => {
      const result = await upload(64 * LIMIT, { closeOnAnswer: true });
      expect(parsed(result.raw).statusLine).toBe('HTTP/1.1 413 Payload Too Large');
      expect(await send('POST', ROUTE, body(ids('k', 1)))).toMatchObject(accepted);
    });
    it.each([
      ['ASCII', 'k', 15],
      ['three-byte', '€', 5],
      ['four-byte', '😀', 7],
    ])('fits only so many full-length %s ids', async (_name, unit, most) => {
      const fits = ids(unit, most);
      for (const id of fits) expect(id).toHaveLength(65536);
      expect(await send('POST', ROUTE, body(fits))).toMatchObject(accepted);
      await refused(body(ids(unit, most + 1)));
    });
    it('always fits one full-length id, even when every character is escaped in JSON', async () => {
      const raw = body([`\u0001`.repeat(65536)]);
      expect(raw.length).toBeLessThan(LIMIT);
      expect(await send('POST', ROUTE, raw)).toMatchObject(accepted);
    });
  });

  it('pins a held chat message to the accepted device after its request has ended', async () => {
    let release: (() => void) | undefined;
    const runtime = chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, LIVE_TRANSCRIPT, true);
    registerChatRuntime({ ...runtime, sendMessage: async (_blocks: unknown, opts: { stillAllowed?: () => void }) => { release = opts.stillAllowed; return { delivery: 'queued', messageId: 'held-device-input' }; } } as never);
    const peer = W.peers.get('mobile-fixture-identity');
    try {
      const reply = await send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'held-device-pin', type: 'chat.send', agentId: 'durable_chat', sessionId: 'sess_live', text: 'held text' });
      expect(reply.status).toBe(200); expect(release).toBeDefined(); expect(() => release!()).not.toThrow();
      W.peers.set('mobile-fixture-identity', { ...peer, tlsCertificateFingerprint: 'different-device-pin', pairingId: 'new-pairing' });
      expect(() => release!()).toThrow();
    } finally { W.peers.set('mobile-fixture-identity', peer); registerChatRuntime(runtime as never); }
  });

  it('chat commands', async () => {
    const chat = { agentId: 'durable_chat', sessionId: 'sess_live' };
    await command('accepted', { type: 'chat.send', ...chat, text: 'Run the tests', delivery: 'auto' });
    await command('accepted queued', { type: 'chat.send', ...chat, text: 'Then the linter', delivery: 'queued' });
    await command('session_mismatch', { type: 'chat.send', ...chat, sessionId: 'sess_stale', text: 'hi' });
    await command('not_chat', { type: 'chat.send', agentId: 'durable_sleepy', sessionId: 'sess_old', text: 'hi' });
    await command('agent_not_found', { type: 'chat.send', agentId: 'missing', sessionId: 's', text: 'hi' });
    W.revert.add('durable_chat');
    await command('revert_in_progress', { type: 'chat.send', ...chat, text: 'hi' });
    W.revert.clear();
    await command('attachment_unavailable (non-image/unknown id on no-images agent)', { type: 'chat.send', agentId: 'durable_basic', sessionId: 'sess_basic', text: '', attachmentIds: ['att_x'] });
    await command('attachment_unavailable', { type: 'chat.send', ...chat, text: '', attachmentIds: ['not-uploaded'] });
    await command('invalid_command (empty text without images)', { type: 'chat.send', ...chat, text: '' });

    await command('accepted', { type: 'chat.interrupt', ...chat });
    await command('not_chat', { type: 'chat.interrupt', agentId: 'durable_sleepy', sessionId: 'sess_old' });

    await command('accepted', { type: 'chat.queue.remove', ...chat, messageIds: ['msg_q'] });
    await command('queue_removal_not_supported', { type: 'chat.queue.remove', agentId: 'durable_basic', sessionId: 'sess_basic', messageIds: ['msg_q'] });

    await command('accepted', { type: 'chat.permission', ...chat, requestId: 'perm_1', optionId: 'allow' });
    await command('accepted persistent option', { type: 'chat.permission', ...chat, requestId: 'perm_1', optionId: 'always' });
    await command('pending_request_not_found', { type: 'chat.permission', ...chat, requestId: 'perm_gone', optionId: 'allow' });

    await command('accepted', { type: 'chat.question', ...chat, requestId: 'q_1', answers: { which: 'main' } });
    await command('accepted multiple choices', { type: 'chat.question', ...chat, requestId: 'q_1', answers: { which: ['main', 'dev'] } });
    await command('pending_request_not_found', { type: 'chat.question', ...chat, requestId: 'q_gone', answers: { which: 'main' } });
    // A Claude question's id is its text. Its own commandId keeps the numbering of the fixtures after it.
    const longId = `  Long question ${'x'.repeat(349 - 19)}?  `;
    const shorterId = `Shorter question é ${'y'.repeat(212 - 20)}?`;
    expect([longId.length, shorterId.length]).toEqual([349, 212]);
    await command('accepted long question ids', { type: 'chat.question', ...chat, requestId: 'q_1', answers: { [longId]: 'main', [shorterId]: ['main', 'dev'] } }, { commandId: 'cmd_long_questions' });

    await command('accepted switch', { type: 'chat.setModel', ...chat, model: 'sonnet' });
    await command('accepted effort', { type: 'chat.setModel', ...chat, model: 'opus', effort: 'low' });
    await command('unchanged', { type: 'chat.setModel', ...chat, model: 'opus' });
    await command('unknown_model', { type: 'chat.setModel', ...chat, model: 'gpt-9' });
    await command('unknown_effort', { type: 'chat.setModel', ...chat, model: 'opus', effort: 'max' });
    await command('effort_default_not_supported', { type: 'chat.setModel', ...chat, model: 'opus', effort: null });
    await command('model_switch_not_supported', { type: 'chat.setModel', agentId: 'durable_basic', sessionId: 'sess_basic', model: 'o3' });
    await command('effort_switch_not_supported', { type: 'chat.setModel', agentId: 'durable_basic', sessionId: 'sess_basic', model: 'gpt-5', effort: 'high' });

    await command('accepted', { type: 'chat.setLevel', ...chat, level: 'full_access' });
    await command('unchanged', { type: 'chat.setLevel', ...chat, level: 'ask' });
    await command('level_not_live', { type: 'chat.setLevel', ...chat, level: 'auto' });
    await command('level_switch_not_supported', { type: 'chat.setLevel', agentId: 'durable_basic', sessionId: 'sess_basic', level: 'plan' });
    await command('invalid_command (unknown level)', { type: 'chat.setLevel', ...chat, level: 'yolo' });
  });

  it('human group.create acknowledgement and original GET-only result', async () => {
    const privateReply = (reply: Reply): Reply => {
      expect(reply.headers?.['cache-control']).toBe('no-store');
      return { status: reply.status, body: reply.body, headers: { 'cache-control': 'no-store' } };
    };
    const body = { version: 1, epoch, commandId: 'phone-group-create', type: 'group.create', name: 'Phone planning', scope: { level: 'project', projectId: 'proj_app', reach: 'local' }, membership: { autoJoin: true, includeLinkedComputers: false } };
    const submit = { method: 'POST', path: '/api/v1/mobile/commands?receiptVersion=1', body };
    const accepted = privateReply(await send('POST', submit.path, body));
    commandFixtures.set('group.create', [{ name: 'POST acknowledgement only; original GET outcome is in group-create-v1.json', request: body, response: accepted }]);
    expect(accepted.status).toBe(202); expect(accepted.body).not.toHaveProperty('result');
    const path = `/api/v1/mobile/command-receipt?epoch=${epoch}&commandId=${body.commandId}`;
    let outcome: Reply;
    await vi.waitFor(async () => { outcome = privateReply(await send('GET', path)); expect(outcome.body).toMatchObject({ status: 'completed', result: { version: 1, groupProjectId: 'gp_phone_fixture', scope: body.scope } }); });
    const duplicate = privateReply(await send('POST', submit.path, body));
    expect(duplicate.body).not.toHaveProperty('result');
    fixtures.set('group-create-v1.json', { note: 'Synthetic managed-create leaf; only a human command on the paired host. The host derives scope from registered ids. No host/path/agent fields. POST only acknowledges: a lost reply is recovered by this original GET, never a new create. Partial native failures are group_create_outcome_unknown and do not prove rollback. Receipt ownership includes the original human pairing nonce and host epoch.', submit, accepted, duplicate, recovery: { method: 'GET', path, response: outcome! } });
  });

  it('managed agent.create contract', async () => {
    const base = { type: 'agent.create', projectId: 'proj_app', name: 'managed-otter', color: 'emerald', managed: true };
    let number = 0;
    const managedCommand = (name: string, fields: object) => command(name, { ...base, ...fields }, { commandId: `cmd_managed_${++number}` });
    const cases = [
      ['accepted managed template', { templateId: 'user-lead' }, 200, undefined],
      ['accepted managed template overrides', { templateId: 'user-lead', orchestrator: 'codex-cli', model: 'gpt-5' }, 200, undefined],
      ['accepted managed blank', { blank: true }, 200, undefined],
      ['template_not_found', { templateId: 'removed' }, 404, 'template_not_found'],
      ['invalid_managed_selection (both)', { templateId: 'user-lead', blank: true }, 400, 'invalid_managed_selection'],
      ['invalid_managed_selection (neither)', {}, 400, 'invalid_managed_selection'],
      ['invalid_managed_selection (blank false)', { blank: false }, 400, 'invalid_managed_selection'],
      ['managed_required (template)', { managed: false, templateId: 'user-lead' }, 400, 'managed_required'],
      ['managed_required (blank)', { managed: false, blank: true }, 400, 'managed_required'],
      ['managed_options_conflict', { blank: true, useWorktree: false }, 400, 'managed_options_conflict'],
      ['managed_agent (managed persona)', { blank: true, persona: 'qa' }, 409, 'managed_agent'],
      ['invalid_command (managed unknown field)', { blank: true, setup: {} }, 400, 'invalid_command'],
      ['create_refused (managed)', { blank: true, name: 'taken' }, 409, 'create_refused'],
    ] as const;
    for (const [name, fields, status, code] of cases) {
      const reply = await managedCommand(name, fields);
      expect(reply.status, name).toBe(status);
      if (code) expect(reply.body.error, name).toMatchObject({ code });
      else {
        expect(reply.body.status, name).toBe('completed');
        const config = W.durables[APP].find((a) => a.id === 'durable_managed')!;
        expect(config.managed).toMatchObject({ version: 1, blocks: ['builtin-block-identity'], mcps: ['builtin-mcp-clubhouse'] });
        if ('templateId' in fields) expect(config).toMatchObject({ model: 'model' in fields ? fields.model : 'opus', access: 'plan', managed: { templateId: 'user-lead', skills: ['builtin-skill-build'] } });
        else expect(config.managed).not.toHaveProperty('templateId');
      }
    }
    W.durables[APP] = W.durables[APP].filter((d) => d.id !== 'durable_managed');
  });

  it('agent commands', async () => {
    await command('accepted', { type: 'agent.start', agentId: 'durable_sleepy', message: 'Pick up where you left off', resume: true });
    // The phone's Wake: resume the last session, no first message.
    await command('accepted wake', { type: 'agent.start', agentId: 'durable_sleepy', resume: true });
    await command('agent_already_running', { type: 'agent.start', agentId: 'durable_chat' });
    await command('agent_not_found', { type: 'agent.start', agentId: 'missing' });
    await command('accepted', { type: 'agent.stop', agentId: 'durable_term' });
    await command('agent_not_found', { type: 'agent.stop', agentId: 'missing' });
    const quick = await command('accepted', { type: 'agent.spawn', projectId: 'proj_app', prompt: 'Fix the flaky test', model: 'sonnet', orchestrator: 'claude-code' });
    expect(quick.body.status, JSON.stringify(quick)).toBe('completed');
    await command('project_not_found', { type: 'agent.spawn', projectId: 'missing', prompt: 'x' });
    annexServer._testing.trackedQuickAgents.delete('quick_new');

    const create = { type: 'agent.create', projectId: 'proj_app', name: 'calm-otter', color: 'emerald' };
    await command('accepted', { ...create, orchestrator: 'claude-code', model: 'opus', freeAgentMode: true, useWorktree: true, mcpIds: ['github'], branchFrom: 'main' });
    await command('accepted minimal', { ...create, name: 'quiet-wren' });
    await command('accepted with folder and branch', { ...create, name: 'calm-otter', folderName: 'otter', branchName: 'feature/otter', useWorktree: true });
    await command('project_not_found', { ...create, projectId: 'missing' });
    await command('invalid_name', { ...create, name: 'bad..name' });
    await command('invalid_color', { ...create, color: 'chartreuse' });
    await command('not_git_repo', { ...create, projectId: 'proj_docs', useWorktree: true });
    await command('worktree_options_require_worktree', { ...create, useWorktree: false, branchName: 'feature/x' });
    await command('invalid_folder_name', { ...create, folderName: 'bad..folder' });
    await command('invalid_branch_name', { ...create, branchName: 'bad..branch' });
    await command('orchestrator_unavailable', { ...create, orchestrator: 'copilot-cli' });
    await command('free_agent_mode_unavailable', { ...create, orchestrator: 'codex-cli', freeAgentMode: true });
    // Saved Access (#3207): a level wins over freeAgentMode beside it; one the CLI can't start at is refused.
    await command('accepted with access', { ...create, name: 'careful-otter', access: 'auto_edit' });
    await command('access_unavailable', { ...create, orchestrator: 'codex-cli', access: 'auto' });
    await command('invalid_command (unknown access level)', { ...create, access: 'yolo' });
    // Personas were retired (#2901): any persona is refused, the existing 409.
    await command('managed_agent (persona)', { ...create, persona: 'qa' });
    await command('unknown_mcp', { ...create, mcpIds: ['jira'] });
    await command('create_refused', { ...create, name: 'taken' });
    await command('invalid_command (unknown field)', { ...create, instructions: 'be nice' });
    await command('accepted with orchestration', { ...create, name: 'lead-otter', orchestration: { orchestrate: true, control: 'ask-before-start', maxHelpers: 4 } });
    await command('invalid_orchestration (maxHelpers above the cap)', { ...create, orchestration: { maxHelpers: 21 } });
    await command('invalid_orchestration (clear on create)', { ...create, orchestration: { access: null } });
    await command('invalid_command (orchestration null)', { ...create, orchestration: null });
    W.durables[APP] = W.durables[APP].filter((d) => d.id !== 'durable_created');

    await command('accepted', { type: 'agent.update', agentId: 'durable_sleepy', name: 'bright-otter', color: 'rose', emoji: '🦦', model: 'sonnet', freeAgentMode: true, runtime: 'chat', idleSleep: 30 });
    await command('accepted clear', { type: 'agent.update', agentId: 'durable_sleepy', emoji: null, runtime: 'default', idleSleep: 'inherit' });
    await command('accepted orchestrator', { type: 'agent.update', agentId: 'durable_sleepy', orchestrator: 'claude-code' });
    await command('accepted while running (idleSleep)', { type: 'agent.update', agentId: 'durable_chat', idleSleep: 'never' });
    await command('agent_not_found', { type: 'agent.update', agentId: 'missing', idleSleep: 30 });
    await command('agent_running', { type: 'agent.update', agentId: 'durable_chat', name: 'renamed' });
    await command('agent_creating', { type: 'agent.update', agentId: 'durable_fresh', name: 'renamed' });
    await command('invalid_name', { type: 'agent.update', agentId: 'durable_sleepy', name: 'bad..name' });
    await command('orchestrator_unavailable', { type: 'agent.update', agentId: 'durable_sleepy', orchestrator: 'copilot-cli' });
    await command('runtime_unavailable', { type: 'agent.update', agentId: 'durable_sleepy', orchestrator: 'codex-cli', runtime: 'chat' });
    await command('free_agent_mode_unavailable', { type: 'agent.update', agentId: 'durable_sleepy', orchestrator: 'codex-cli', freeAgentMode: true });
    // Saved Access (#3207): Auto and Full access both read freeAgentMode true; `access` tells them apart.
    const auto = await command('accepted access', { type: 'agent.update', agentId: 'durable_sleepy', access: 'auto' });
    expect(auto.body.result.settings).toMatchObject({ freeAgentMode: { value: true }, access: { value: 'auto', applies: 'next_start' } });
    await command('accepted access below Auto (freeAgentMode false)', { type: 'agent.update', agentId: 'durable_sleepy', access: 'plan' });
    await command('access_unavailable', { type: 'agent.update', agentId: 'durable_sleepy', orchestrator: 'codex-cli', access: 'full_access' });
    await command('agent_running (access)', { type: 'agent.update', agentId: 'durable_chat', access: 'plan' });
    await command('invalid_command (unknown access level)', { type: 'agent.update', agentId: 'durable_sleepy', access: 'yolo' });
    await command('managed_agent (clubhouseMode)', { type: 'agent.update', agentId: 'durable_sleepy', clubhouseMode: true });
    await command('managed_agent (persona)', { type: 'agent.update', agentId: 'durable_sleepy', persona: 'qa' });
    // Clearing a persona is a no-op: there is none to clear.
    await command('accepted persona clear (no-op)', { type: 'agent.update', agentId: 'durable_sleepy', persona: null });
    await command('invalid_color', { type: 'agent.update', agentId: 'durable_sleepy', color: 'chartreuse' });
    await command('invalid_command (no settings)', { type: 'agent.update', agentId: 'durable_sleepy' });
    await command('invalid_command (unknown field)', { type: 'agent.update', agentId: 'durable_sleepy', instructions: 'be nice' });

    // Orchestration (#2228): changes while the agent runs, as on the Orchestration card.
    const chatPolicy = { ...W.durables[APP][0].orchestration };
    await command('accepted orchestration', { type: 'agent.update', agentId: 'durable_chat', orchestration: { access: 'auto', control: 'ask-everything', maxHelpers: 20 } });
    await command('accepted orchestration clear field', { type: 'agent.update', agentId: 'durable_chat', orchestration: { maxHelpers: null } });
    await command('accepted orchestration clear all', { type: 'agent.update', agentId: 'durable_sleepy', orchestration: null });
    await command('invalid_orchestration (maxHelpers above the cap)', { type: 'agent.update', agentId: 'durable_chat', orchestration: { maxHelpers: 21 } });
    await command('invalid_orchestration (control)', { type: 'agent.update', agentId: 'durable_chat', orchestration: { control: 'yolo' } });
    await command('invalid_orchestration (unknown field)', { type: 'agent.update', agentId: 'durable_chat', orchestration: { helpers: 2 } });
    await command('orchestration_has_helpers', { type: 'agent.update', agentId: 'durable_chat', orchestration: { orchestrate: false } });
    await command('invalid_command (orchestration not an object)', { type: 'agent.update', agentId: 'durable_chat', orchestration: 'on' });
    W.durables[APP][0].orchestration = chatPolicy;
  });

  it('project, finished quick agent and helper commands', async () => {
    await command('accepted', { type: 'project.setPinned', projectId: 'proj_docs', pinned: true });
    await command('accepted unpin', { type: 'project.setPinned', projectId: 'proj_docs', pinned: false });
    await command('project_not_found', { type: 'project.setPinned', projectId: 'missing', pinned: true });
    await command('accepted', { type: 'project.setInactive', projectId: 'proj_docs', inactive: true });
    await command('accepted mark active', { type: 'project.setInactive', projectId: 'proj_docs', inactive: false });
    await command('project_pinned', { type: 'project.setInactive', projectId: 'proj_app', inactive: true });
    W.projectStateReady = false;
    await command('project_state_unavailable', { type: 'project.setPinned', projectId: 'proj_app', pinned: false });
    await command('project_state_unavailable', { type: 'project.setInactive', projectId: 'proj_app', inactive: false });
    W.projectStateReady = true;

    await command('accepted', { type: 'quick.dismiss', projectId: 'proj_app', agentId: 'quick_done' });
    await command('accepted not listed', { type: 'quick.dismiss', projectId: 'proj_app', agentId: 'quick_unknown' });
    await command('project_not_found', { type: 'quick.dismiss', projectId: 'missing', agentId: 'quick_done' });
    await command('accepted', { type: 'quick.clear', projectId: 'proj_app' });
    await command('project_not_found', { type: 'quick.clear', projectId: 'missing' });
    W.finishedReady = false;
    await command('finished_quick_agents_unavailable', { type: 'quick.dismiss', projectId: 'proj_app', agentId: 'quick_done' });
    await command('finished_quick_agents_unavailable', { type: 'quick.clear', projectId: 'proj_app' });
    W.finishedReady = true;

    await command('accepted start', { type: 'helper.approve', requestId: helperStart() });
    W.helperStart = 'blocked';
    await command('helper_start_blocked', { type: 'helper.approve', requestId: helperStart() });
    _resetStartRequestsForTesting({ keepListeners: true });
    W.helperStart = 'refused';
    await command('helper_start_refused', { type: 'helper.approve', requestId: helperStart() });
    // Definite, and the request is used up: a phone shows the sentence and offers no retry (#2671).
    W.helperStart = 'no_valid_mapping';
    const held = helperStart();
    const removal = await connect();
    removal.send.mockClear();
    const NO_MAPPING_MESSAGE = 'Couldn’t start impl-ipc because no hard preset for codex-cli is offered now. Change it in Settings > Smart routing.';
    const noMapping = await command('no_valid_mapping', { type: 'helper.approve', requestId: held }, { commandId: 'cmd_no_mapping' });
    expect(noMapping).toEqual({ status: 409, body: {
      version: 1, commandId: 'cmd_no_mapping', epoch, status: 'rejected', error: { code: 'no_valid_mapping', message: NO_MAPPING_MESSAGE },
    } });
    // A fresh snapshot takes the row away, whichever arrives first.
    await eventually(() => {
      const snapshot = frames(removal).filter((f) => f.type === 'snapshot').at(-1);
      expect(snapshot?.payload.helperRequests.map((r: { requestId: string }) => r.requestId)).not.toContain(held);
    });
    expect(W.helperStartRefusals).toBe(1);
    // The same command again gets the same receipt, and the start isn't tried twice.
    const replay = await command('no_valid_mapping (same commandId replays the receipt)', { type: 'helper.approve', requestId: held }, { commandId: 'cmd_no_mapping' });
    expect(replay).toEqual(noMapping);
    expect(W.helperStartRefusals).toBe(1);
    // A new command finds nothing to approve, so nothing can be created twice.
    const again = await command('helper_request_not_found (consumed, new commandId)', { type: 'helper.approve', requestId: held }, { commandId: 'cmd_no_mapping_again' });
    expect(again).toMatchObject({ status: 404, body: { commandId: 'cmd_no_mapping_again', status: 'rejected', error: { code: 'helper_request_not_found' } } });
    expect(W.helperStartRefusals).toBe(1);
    W.helperStart = 'approve';
    await command('accepted dispose anyway', { type: 'helper.approve', requestId: helperDispose(), force: true });
    await command('accepted dispose (nothing at risk)', { type: 'helper.approve', requestId: helperDispose({ dirty: 0, unpushed: 0, unmerged: 3 }, false) });
    await command('helper_work_at_risk', { type: 'helper.approve', requestId: helperDispose() });
    _resetDisposeRequestsForTesting();
    await command('helper_check_failed', { type: 'helper.approve', requestId: helperDispose({ dirty: 0, unpushed: 0, unmerged: null, error: 'git status failed' }, false) });
    _resetDisposeRequestsForTesting();
    W.dispose = { ok: false, changed: true, message: 'Docs has new work.', checks: { dirty: 3, unpushed: 1, unmerged: 0 }, stopped: true };
    await command('helper_work_changed', { type: 'helper.approve', requestId: helperDispose(), force: true });
    _resetDisposeRequestsForTesting();
    W.dispose = { ok: false, message: 'Couldn’t remove the worktree.', stopped: true };
    await command('helper_dispose_failed', { type: 'helper.approve', requestId: helperDispose(), force: true });
    _resetDisposeRequestsForTesting();
    W.dispose = { ok: true, stopped: true };
    await command('helper_request_not_found', { type: 'helper.approve', requestId: 'hstart_gone' });

    await command('accepted start', { type: 'helper.decline', requestId: helperStart() });
    await command('accepted dispose', { type: 'helper.decline', requestId: helperDispose() });
    await command('helper_request_not_found', { type: 'helper.decline', requestId: 'hdispose_gone' });
  });

  it('errors common to every command', async () => {
    const base = { type: 'agent.stop', agentId: 'durable_term' };
    await command('common:invalid_command (unknown type)', { type: 'agent.teleport', agentId: 'durable_term' });
    await command('common:invalid_command (unknown field)', { ...base, extra: true });
    await command('common:invalid_command (wrong field type)', { type: 'project.setPinned', projectId: 'proj_app', pinned: 'yes' });
    await command('common:unsupported_version', base, { version: 2 });
    await command('common:epoch_mismatch', base, { epoch: 'previous-epoch' });
    await command('common:retry returns the first receipt', base, { commandId: 'cmd_retry' });
    await command('common:retry returns the first receipt', base, { commandId: 'cmd_retry' });
    await command('common:command_conflict', { ...base, agentId: 'durable_chat' }, { commandId: 'cmd_retry' });
    const bearer = await send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'cmd_bearer', ...base }, { client: null, headers: { Authorization: `Bearer ${bearerToken}` } });
    commandFixtures.get('_common')!.push({ name: 'client_certificate_required (bearer token, no client certificate)', request: { version: 1, epoch, commandId: 'cmd_bearer', ...base }, response: { status: bearer.status, body: bearer.body } });
    // Capacity is 2048 receipts; the same service with room for none answers as a full one does.
    const full = new MobileCommandService(Date.now, 0);
    const capacity = await full.execute('peer', { version: 1, epoch: full.epoch, commandId: 'cmd_full', ...base }, async () => ({}));
    commandFixtures.get('_common')!.push({ name: 'command_capacity (MobileCommandService at capacity)', request: { version: 1, epoch: full.epoch, commandId: 'cmd_full', ...base }, response: { status: capacity.statusCode, body: capacity.body } });
  });

  it('chat events: one of every type, then each form of routed, as the WebSocket sends them', async () => {
    const ws = await connect();
    const turn = { turnId: 'turn_2' };
    const samples: Record<string, [Record<string, unknown>, Record<string, unknown>?]> = {
      session_started: [{ driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/work/app/.clubhouse/agents/planner', resumed: true, nativeSessionId: 'native-live', cliVersion: '2.1.0', model: 'opus', level: 'ask', capabilities: CHAT_CAPS }],
      session_info: [{ nativeSessionId: 'native-live', title: 'Wire the IPC', cliVersion: '2.1.0', model: null, models: [{ id: 'opus', label: 'Opus' }], efforts: ['low', 'high'], level: 'ask', levelNames: { ask: 'default' }, mcpServers: [{ name: 'github', status: 'needs_auth' }], capabilities: { images: true } }],
      session_state: [{ state: 'running' }],
      session_ended: [{ reason: 'process_exit', exitCode: 1, message: 'CLI exited' }],
      turn_started: [{ trigger: 'prompt', nativeTurnId: 'native-turn' }, turn],
      turn_ended: [{ stopReason: 'end_turn', durationMs: 4200, usage: { input: 1000, output: 200 }, costUsd: 0.02 }, turn],
      user_message: [{ messageId: 'msg_10', clientCommandId: 'cmd_photo', source: 'annex', delivery: 'steer', queuedWith: 'msg_9', content: [
        { type: 'text', text: 'Like this?' },
        { type: 'image', mimeType: 'image/jpeg', path: '/Users/me/Library/Application Support/Clubhouse/chat-attachments/durable_chat/p.jpg', mediaRef: `${'cd'.repeat(32)}.jpg`, width: 640, height: 480 },
        { type: 'resource', uri: 'file:///work/app/README.md', mimeType: 'text/markdown', text: '# App' },
        { type: 'file', path: 'src/main.ts' },
      ] }, turn],
      queue_removed: [{ messageIds: ['msg_q'] }],
      queue_state: [{ queuedMessageIds: [], transition: { messageIds: ['msg_q'], status: 'dispatching' } }],
      agent_message_chunk: [{ messageId: 'amsg_2', text: 'Look', subagentId: 'sub_1' }, turn],
      agent_message: [{ messageId: 'amsg_2', text: 'Looks good. See `src/main.ts:12`.' }, turn],
      agent_thought_chunk: [{ messageId: 'th_1', text: 'Considering' }, turn],
      agent_thought: [{ messageId: 'th_1', text: 'Considering the options', durationMs: 900 }, turn],
      tool_call: [{ toolCallId: 'tool_2', kind: 'read', title: 'Screenshot', status: 'completed', toolName: 'mcp__browser__screenshot', locations: [{ path: 'src/main.ts', line: 12 }],
        content: [{ type: 'text', text: 'Captured' }, { type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b' }, { type: 'terminal', command: 'ls', cwd: '/work/app', output: 'a.ts\n', exitCode: 0 }],
        media: [{ type: 'image', mimeType: 'image/png', mediaRef: MEDIA_REF, width: 800, height: 600, sourcePath: '/work/app/shot.png' }], mediaOnly: false }, turn],
      tool_call_update: [{ toolCallId: 'tool_2', status: 'completed', title: 'Screenshot', contentMode: 'append', content: [{ type: 'text', text: 'done' }],
        media: [{ type: 'image', mimeType: 'image/png', mediaRef: `${'ef'.repeat(32)}.png`, width: 10, height: 10 }, { type: 'image', mimeType: 'image/png', unavailable: true }], rawOutput: { ok: true }, durationMs: 1200, error: undefined }, turn],
      permission_request: [{ requestId: 'perm_2', title: 'Edit src/a.ts', description: 'src/a.ts', content: [{ type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b' }], toolCallId: 'tool_3', toolName: 'Edit', options: PERMISSION_OPTIONS }, turn],
      permission_resolved: [{ requestId: 'perm_2', optionId: 'allow', decision: 'allow', by: 'annex' }, turn],
      question: [{ requestId: 'q_2', questions: [{ id: 'name', prompt: 'Name it?', allowFreeText: true }], routedTo: { agentId: 'durable_chat', name: 'planner' } }, turn],
      question_resolved: [{ requestId: 'q_2', answers: { name: 'otter' } }, turn],
      plan: [{ entries: [{ id: 'p1', content: 'Write tests', status: 'completed', priority: 'high' }, { content: 'Ship', status: 'pending' }] }, turn],
      plan_document: [{ planId: 'plan_1', markdown: '# Plan\n\n1. Tests', status: 'ready', toolCallId: 'tool_4' }, turn],
      subagent: [{ subagentId: 'sub_1', name: 'Explore', description: 'Find usages', status: 'completed', parentToolCallId: 'tool_5', toolCount: 4, usage: { input: 100, output: 20 } }, turn],
      usage: [{ scope: 'turn', tokens: { input: 1000, cachedInput: 800, cacheWrite: 100, output: 200, reasoning: 50, total: 1200 }, costUsd: 0.01, costIsEstimate: true,
        context: { used: 272000, size: 400000, window: 'input' }, limits: [{ window: '5h', utilization: 0.42, resetsAt: NOW + 3_600_000 }, { window: 'week', status: 'warning' }] }],
      mode_changed: [{ level: 'auto_edit', nativeMode: 'acceptEdits' }],
      model_changed: [{ modelId: 'sonnet', effort: 'medium', effortIsDefault: true }],
      commands_available: [{ commands: [{ name: 'compact', description: 'Compact the context', startOnly: true }, { name: 'review', inputHint: '<pr>' }] }],
      workspace_changed: [{ reason: 'vcs', vcsKind: 'commit', branch: 'planner/standby' }],
      notice: [{ level: 'info', code: 'compaction_in_progress', message: 'Compacting the conversation' }],
      error: [{ code: 'rate_limited', message: 'Rate limited', fatal: false, willRetry: true }],
      protocol_unknown: [{ driver: 'claude_agent_sdk', kind: 'notification', name: 'future/thing' }],
    };
    expect(Object.keys(samples).sort()).toEqual([...CHAT_EVENT_TYPES].sort());
    ws.send.mockClear();
    let seq = 100;
    for (const type of CHAT_EVENT_TYPES) {
      const [data, extra] = samples[type];
      publishChatEvent(envelope(++seq, type, JSON.parse(JSON.stringify(data)), extra));
    }
    // Messages from other agents and Clubhouse (#2605): content is what the agent received, routed is who sent what.
    const routedMessages: Array<{ messageId: string; text: string; routed: Array<Record<string, unknown>> }> = [
      { messageId: 'msg_routed_one', text: '[FROM:Docs@App] The docs are up to date.',
        routed: [{ sender: { agentId: 'durable_docs', name: 'Docs' }, text: 'The docs are up to date.' }] },
      { messageId: 'msg_routed_burst', text: '2 updates, oldest first:\n\n--- 1 of 2 ---\n[FROM:Docs@App] Started on the guide.\n\n--- 2 of 2 ---\n[FROM:reviewer@App] The tests pass.',
        routed: [{ sender: { agentId: 'durable_docs', name: 'Docs' }, text: 'Started on the guide.' }, { sender: { name: 'reviewer' }, text: 'The tests pass.' }] },
      { messageId: 'msg_routed_clubhouse', text: '[Clubhouse] Docs was disposed.',
        routed: [{ fromClubhouse: true, text: 'Docs was disposed.' }] },
      { messageId: 'msg_routed_no_sender', text: 'The nightly build finished.',
        routed: [{ text: 'The nightly build finished.' }] },
    ];
    for (const { messageId, text, routed } of routedMessages) {
      publishChatEvent(envelope(++seq, 'user_message', { messageId, source: 'mcp', delivery: 'prompt', content: [{ type: 'text', text }], routed }, turn));
    }
    const chat = frames(ws).filter((f) => f.type === 'chat:event');
    expect(chat.map((f) => f.payload.event.type)).toEqual([...CHAT_EVENT_TYPES, ...routedMessages.map(() => 'user_message')]);
    expect(chat.slice(-routedMessages.length).map((f) => f.payload.event.data.routed)).toEqual(routedMessages.map((m) => m.routed));
    expect(JSON.stringify(chat)).not.toContain('/Users/me');
    fixtures.set('chat-events.json', { direction: 'desktop-to-phone', frames: chat });
  });

  it('terminal (pty:*) messages', async () => {
    const ws = await connect();
    const other = await connect();
    const bearer = await connect('bearer');
    const cases: Array<{ name: string; request?: object; replies: unknown[] }> = [];
    const step = async (name: string, socket: FakeWs, frame: object, count = 1) => { cases.push({ name, request: frame, replies: await roundTrip(socket, frame, count) }); };
    await step('spawn project shell', ws, { type: 'pty:spawn-shell', payload: { sessionId: 'shell_1', projectId: 'proj_app' } });
    await step('spawn agent worktree shell', ws, { type: 'pty:spawn-shell', payload: { sessionId: 'shell_2', projectId: 'proj_app', agentId: 'durable_sleepy' } });
    await step('spawn: invalid_session_id', ws, { type: 'pty:spawn-shell', payload: { projectId: 'proj_app' } });
    await step('spawn: project_not_found', ws, { type: 'pty:spawn-shell', payload: { sessionId: 'shell_3', projectId: 'missing' } });
    await step('spawn: agent_not_found', ws, { type: 'pty:spawn-shell', payload: { sessionId: 'shell_3', projectId: 'proj_app', agentId: 'missing' } });
    await step('spawn: session_in_use', other, { type: 'pty:spawn-shell', payload: { sessionId: 'durable_term', projectId: 'proj_app' } });
    W.spawnShellError = 'cwd_invalid';
    await step('spawn: spawn error text', ws, { type: 'pty:spawn-shell', payload: { sessionId: 'shell_3', projectId: 'proj_app' } });
    W.spawnShellError = null;
    W.projectsThrow = true;
    await step('spawn: internal_error', ws, { type: 'pty:spawn-shell', payload: { sessionId: 'shell_3', projectId: 'proj_app' } });
    W.projectsThrow = false;
    for (let i = 3; i <= 8; i++) await roundTrip(ws, { type: 'pty:spawn-shell', payload: { sessionId: `shell_${i}`, projectId: 'proj_app' } });
    await step('spawn: too_many_shells', ws, { type: 'pty:spawn-shell', payload: { sessionId: 'shell_9', projectId: 'proj_app' } });
    await step('input', ws, { type: 'pty:input', payload: { agentId: 'shell_1', data: 'ls\r' } }, 0);
    await step('resize', ws, { type: 'pty:resize', payload: { agentId: 'shell_1', cols: 80, rows: 24 } }, 0);
    await step('input: session_not_found', other, { type: 'pty:input', payload: { agentId: 'shell_1', data: 'ls\r' } });
    await step('resize: session_not_found', other, { type: 'pty:resize', payload: { agentId: 'shell_1', cols: 80, rows: 24 } });
    await step('resize: invalid_size', ws, { type: 'pty:resize', payload: { agentId: 'shell_1', cols: 0, rows: 24 } });
    W.ptyWriteRestarting = true;
    await step('input: host_restarting', ws, { type: 'pty:input', payload: { agentId: 'shell_1', data: 'ls\r' } });
    W.ptyWriteRestarting = false;
    await step('input: too long', ws, { type: 'pty:input', payload: { agentId: 'shell_1', data: 'x'.repeat(65537) } });
    cases[cases.length - 1].request = { type: 'pty:input', payload: { agentId: 'shell_1', data: '<65537 × "x">' } };
    // Shell output and exit go only to the connection that owns the shell.
    ws.send.mockClear(); other.send.mockClear();
    W.ptyData.at(-1)!('shell_1', 'a.ts\r\nb.ts\r\n', 12);
    W.ptyExit.at(-1)!('shell_2', 0);
    expect(other.send).not.toHaveBeenCalled();
    cases.push({ name: 'shell output and exit (owner only, no seq)', replies: frames(ws) });
    // Agent PTY output is broadcast to every controller, with a replay seq.
    ws.send.mockClear();
    W.ptyData.at(-1)!('durable_term', 'npm test\r\n', 52);
    W.ptyExit.at(-1)!('durable_term', 0);
    cases.push({ name: 'agent output and exit (broadcast)', replies: frames(ws) });
    W.running.add('durable_term');
    await step('close', ws, { type: 'pty:close', payload: { sessionId: 'shell_1' } });
    await step('close: session_not_found', other, { type: 'pty:close', payload: { sessionId: 'shell_3' } });
    await step('attach', ws, { type: 'pty:attach', payload: { agentId: 'durable_term' } });
    await step('attach: agent_not_terminal', ws, { type: 'pty:attach', payload: { agentId: 'durable_chat' } });
    await step('attach: agent_not_running', ws, { type: 'pty:attach', payload: { agentId: 'durable_sleepy' } });
    await step('attach: agent_not_found', ws, { type: 'pty:attach', payload: {} });
    await step('bearer connection refused', bearer, { type: 'pty:spawn-shell', payload: { sessionId: 'shell_b', projectId: 'proj_app' } });
    fixtures.set('pty.json', { cases });
  });

  it('terminal shell reattach (#3843)', async () => {
    W.shellCwds.clear();
    const cases: Array<{ name: string; request?: object; replies: unknown[] }> = [];
    const step = async (name: string, socket: FakeWs, frame: object) => { cases.push({ name, request: frame, replies: await roundTrip(socket, frame) }); };
    const started = async (socket: FakeWs, sessionId: string) => {
      await roundTrip(socket, { type: 'pty:spawn-shell', payload: { sessionId, projectId: 'proj_app' } });
      W.running.add(sessionId);
      W.shellCwds.set(sessionId, '/work/app');
    };
    const drop = (socket: FakeWs) => { socket.readyState = 3; socket.emit('close', 1006, Buffer.from('')); };

    // The phone backgrounds (its connection drops) and comes back to the same shell.
    const before = await connect();
    await started(before, 'shell_r1');
    drop(before);
    const back = await connect();
    await step('reattach', back, { type: 'pty:reattach-shell', payload: { sessionId: 'shell_r1', cols: 80, rows: 40 } });
    // A later reattach from the same device wins; the socket holding it is told.
    await started(back, 'shell_r2');
    const later = await connect();
    back.send.mockClear();
    await step('reattach over a socket still holding it', later, { type: 'pty:reattach-shell', payload: { sessionId: 'shell_r2' } });
    cases.push({ name: 'superseded socket: session_in_use', replies: frames(back) });
    await step('reattach: session_not_found', later, { type: 'pty:reattach-shell', payload: { sessionId: 'shell_never' } });
    await step('reattach: invalid_session_id', later, { type: 'pty:reattach-shell', payload: { sessionId: '' } });
    // The shell exits while the phone is away.
    await started(later, 'shell_r3');
    drop(later);
    W.ptyExit.at(-1)!('shell_r3', 130);
    const third = await connect();
    await step('reattach: session_exited', third, { type: 'pty:reattach-shell', payload: { sessionId: 'shell_r3' } });
    // The phone stays away past the grace.
    await started(third, 'shell_r4');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      drop(third);
      vi.advanceTimersByTime(annexServer._testing.SHELL_REATTACH_GRACE_MS);
    } finally { vi.useRealTimers(); }
    const fourth = await connect();
    await step('reattach: session_expired', fourth, { type: 'pty:reattach-shell', payload: { sessionId: 'shell_r4' } });
    fixtures.set('pty-reattach.json', { cases });
  });

  it('replay', async () => {
    const ws = await connect();
    const before = eventReplay.getLastSeq();
    publishChatEvent(envelope(200, 'agent_message', { messageId: 'amsg_r', text: 'replayed' }));
    const replay = await roundTrip(ws, { type: 'mobile:replay', epoch, since: before }, 3);
    const gap = await roundTrip(ws, { type: 'mobile:replay', epoch: 'previous-epoch', since: before });
    const ahead = await roundTrip(ws, { type: 'mobile:replay', epoch, since: before + 1000 });
    const renumber = (list: any[]) => renumberFrames(list, before);
    fixtures.set('replay.json', {
      note: 'Sequence numbers are renumbered so the cursor sent is 1000.',
      cases: [
        { name: 'replay', request: { type: 'mobile:replay', epoch, since: 1000 }, replies: renumber(replay) },
        { name: 'gap: stale epoch', request: { type: 'mobile:replay', epoch: 'previous-epoch', since: 1000 }, replies: renumber(gap) },
        { name: 'gap: cursor ahead of lastSeq', request: { type: 'mobile:replay', epoch, since: 2000 }, replies: renumber(ahead) },
      ],
    });
  });

  it('attachments', async () => {
    // Staging prunes files by their real age; nothing here records a time.
    vi.mocked(Date.now).mockRestore();
    const route = '/api/v1/mobile/agents/durable_chat/attachments';
    const png = pngFixture();
    const cases: Array<{ name: string; request: object; response: Reply }> = [];
    const upload = async (name: string, body: Buffer | object, headers: Record<string, string>, opts: { route?: string; client?: null; bearer?: boolean } = {}) => {
      const res = await send('POST', opts.route ?? route, body, { headers: opts.bearer ? { ...headers, Authorization: `Bearer ${bearerToken}` } : headers, client: opts.client });
      cases.push({ name, request: { method: 'POST', path: opts.route ?? route, headers, body: Buffer.isBuffer(body) ? `<${body.length} bytes>` : body },
        response: { status: res.status, body: res.body, ...(res.headers?.['retry-after'] && { headers: { 'retry-after': res.headers['retry-after'] } }) } });
      return res;
    };
    const uploaded = await upload('accepted', png, { 'Content-Type': 'image/png' });
    expect(uploaded.body.attachmentId).toBeTruthy();
    await upload('accepted (octet-stream, sniffed)', png, { 'Content-Type': 'application/octet-stream' });
    const jpeg = await upload('accepted (JPEG)', JPEG_2X3, { 'Content-Type': 'image/jpeg' });
    expect(jpeg).toMatchObject({ status: 200, body: { width: 2, height: 3 } });
    const truncated = await upload('invalid_image (truncated JPEG)', Buffer.from([0xff, 0xd8, 0xff]), { 'Content-Type': 'image/jpeg' });
    expect(truncated).toMatchObject({ status: 422, body: { error: 'invalid_image' } });
    await command('accepted with images', { type: 'chat.send', agentId: 'durable_chat', sessionId: 'sess_live', text: '', attachmentIds: [uploaded.body.attachmentId] });
    await upload('empty_body', Buffer.alloc(0), { 'Content-Type': 'image/png' });
    await upload('unsupported_media_type', { base64: 'x' }, { 'Content-Type': 'application/json' });
    await upload('unsupported_image', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), { 'Content-Type': 'image/png' });
    await upload('agent_not_found', png, { 'Content-Type': 'image/png' }, { route: '/api/v1/mobile/agents/missing/attachments' });
    await upload('not_chat', png, { 'Content-Type': 'image/png' }, { route: '/api/v1/mobile/agents/durable_sleepy/attachments' });
    await upload('images_not_supported', png, { 'Content-Type': 'image/png' }, { route: '/api/v1/mobile/agents/durable_basic/attachments' });
    await upload('client_certificate_required (bearer token, no client certificate)', png, { 'Content-Type': 'image/png', Authorization: 'Bearer <token>' }, { client: null, bearer: true });
    const tooLarge = await new Promise<Reply>((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port, path: route, method: 'POST', ...client, rejectUnauthorized: false, agent: false,
        headers: { 'Content-Type': 'image/png', 'Content-Length': '26214401' } }, (res) => {
        let data = ''; res.on('data', (c) => { data += c; });
        res.on('end', () => { resolve({ status: res.statusCode!, body: JSON.parse(data) }); req.destroy(); });
      }); req.on('error', reject); req.flushHeaders();
    });
    cases.push({ name: 'too_large', request: { method: 'POST', path: route, headers: { 'Content-Type': 'image/png', 'Content-Length': '26214401' } }, response: tooLarge });
    let limited: Reply | undefined;
    for (let i = 0; i < 30 && !limited; i++) {
      const res = await send('POST', route, png, { headers: { 'Content-Type': 'image/png' } });
      if (res.status === 429) limited = res;
    }
    expect(limited).toBeDefined();
    cases.push({ name: 'rate_limited', request: { method: 'POST', path: route, headers: { 'Content-Type': 'image/png' }, body: `<${png.length} bytes>` },
      response: { status: limited!.status, body: limited!.body, headers: { 'retry-after': '<seconds>' } } });
    fixtures.set('attachments.json', { cases });
  });

  it('the Dispatcher (#2533)', async () => {
    // The dispatcher_layout_off case was here until the classic layout went (#3983). Its command id stays skipped, so the fixtures after it keep theirs.
    nextCommand++;
    // Off: its id answers nothing, and nothing connects to it.
    const routes: Record<string, unknown> = {
      offChat: await exchange('GET', '/api/v1/mobile/agents/durable_dispatcher/chat'),
      offSettings: await exchange('GET', '/api/v1/mobile/agents/durable_dispatcher/settings'),
    };
    await command('dispatcher_off', { type: 'agent.start', agentId: 'durable_dispatcher' });
    await command('dispatcher_off', { type: 'agent.update', agentId: 'durable_dispatcher', model: 'sonnet' });
    await command('dispatcher_off (connectToDispatcher)', { type: 'agent.update', agentId: 'durable_chat', orchestration: { connectToDispatcher: true } });

    const ws = await connect();
    ws.send.mockClear();
    const on = await command('accepted', { type: 'dispatcher.setEnabled', enabled: true });
    expect(on.body.result).toEqual({ enabled: true, flagOn: true, requestsUnderWay: 0, voiceCallActive: false, agentId: 'durable_dispatcher' });
    await eventually(() => expect(frames(ws).some((f) => f.type === 'snapshot')).toBe(true));
    const changedOn = frames(ws).find((f) => f.type === 'dispatcher:changed');
    const snapshot = frames(ws).find((f) => f.type === 'snapshot').payload;
    expect(snapshot.dispatcher.agent).toMatchObject({ id: 'durable_dispatcher', projectId: '__dispatcher__', isDispatcher: true });
    expect(Object.values(snapshot.agents).flat().some((a: any) => a.id === 'durable_dispatcher')).toBe(false);
    await command('accepted unchanged', { type: 'dispatcher.setEnabled', enabled: true });
    const state = await exchange('GET', '/api/v1/mobile/agents/state');
    fixtures.set('snapshot-dispatcher.json', { direction: 'desktop-to-phone', field: 'dispatcher', value: snapshot.dispatcher,
      agentStateRow: state.response.body.agents.find((a: any) => a.agentId === 'durable_dispatcher') });

    // On: the usual agent routes and commands, with Settings > Dispatcher's rules.
    const settings = await exchange('GET', '/api/v1/mobile/agents/durable_dispatcher/settings');
    expect(settings.response.body).toMatchObject({ isDispatcher: true, orchestration: null, details: { changes: null } });
    fixtures.set('agent-settings-dispatcher.json', settings);
    routes.chat = await exchange('GET', '/api/v1/mobile/agents/durable_dispatcher/chat');
    routes.chatSessions = await exchange('GET', '/api/v1/mobile/agents/durable_dispatcher/chat/sessions');
    routes.git = await exchange('GET', '/api/v1/projects/__dispatcher__/git/info');
    routes.shell = { request: { type: 'pty:spawn-shell', payload: { sessionId: 'shell_dispatch', projectId: '__dispatcher__', agentId: 'durable_dispatcher' } },
      replies: await roundTrip(ws, { type: 'pty:spawn-shell', payload: { sessionId: 'shell_dispatch', projectId: '__dispatcher__', agentId: 'durable_dispatcher' } }) };
    await roundTrip(ws, { type: 'pty:close', payload: { sessionId: 'shell_dispatch' } });

    await command('accepted (Dispatcher)', { type: 'agent.update', agentId: 'durable_dispatcher', model: 'sonnet', idleSleep: 30, freeAgentMode: false });
    await command('accepted orchestrator (Dispatcher, model back to default)', { type: 'agent.update', agentId: 'durable_dispatcher', orchestrator: 'codex-cli' });
    await command('invalid_model (Dispatcher)', { type: 'agent.update', agentId: 'durable_dispatcher', model: 'opus' });
    await command('dispatcher_locked (name)', { type: 'agent.update', agentId: 'durable_dispatcher', name: 'Boss' });
    await command('dispatcher_locked (persona)', { type: 'agent.update', agentId: 'durable_dispatcher', persona: 'qa' });
    await command('dispatcher_locked (orchestration)', { type: 'agent.update', agentId: 'durable_dispatcher', orchestration: { orchestrate: true } });
    await command('accepted (Dispatcher)', { type: 'agent.start', agentId: 'durable_dispatcher', resume: true });
    await command('accepted (Dispatcher)', { type: 'agent.stop', agentId: 'durable_dispatcher' });
    await command('dispatcher_locked', { type: 'agent.create', projectId: '__dispatcher__', name: 'second', color: 'indigo' });
    await command('dispatcher_locked', { type: 'agent.spawn', projectId: '__dispatcher__', prompt: 'x' });
    const chatPolicy = { ...W.durables[APP][0].orchestration };
    await command('accepted cross-project and Dispatcher', { type: 'agent.update', agentId: 'durable_chat', orchestration: { crossProjectHelpers: true, connectToDispatcher: true } });
    W.durables[APP][0].orchestration = chatPolicy;

    ws.send.mockClear();
    await command('accepted off', { type: 'dispatcher.setEnabled', enabled: false });
    // A refresh from before the switch can still be on its way: wait for the one after it.
    await eventually(() => expect(frames(ws).some((f) => f.type === 'snapshot' && f.payload.dispatcher?.enabled === false)).toBe(true));
    const changedOff = frames(ws).find((f) => f.type === 'dispatcher:changed');
    const seq = (f: any) => ({ ...f, seq: 1000 });
    fixtures.set('dispatcher-changed.json', { direction: 'desktop-to-phone', note: 'seq is the replay sequence; a snapshot follows each.', frames: [seq(changedOn), seq(changedOff)] });
    fixtures.set('dispatcher-routes.json', routes);
    W.dispatcher = { enabled: false, running: false };
    W.durables[DISPATCHER_PATH][0] = { ...W.durables[DISPATCHER_PATH][0], model: undefined, orchestrator: 'claude-code' };
  });

  it('broadcasts request-only changes while the Dispatcher chat is sleeping (#3261)', async () => {
    W.dispatcher.enabled = true;
    for (const listener of W.dispatcherListeners) listener(getDispatcherState());
    const ws = await connect();
    const cases: unknown[] = [];
    for (const requestsUnderWay of [0, 2, 1, 0]) {
      ws.send.mockClear();
      W.dispatcherRequestsUnderWay = requestsUnderWay;
      for (const listener of W.dispatcherListeners) listener(getDispatcherState());
      await eventually(() => expect(frames(ws).some((f) =>
        f.type === 'snapshot' && f.payload.dispatcher?.requestsUnderWay === requestsUnderWay,
      )).toBe(true));
      const changes = frames(ws).filter((f) => f.type === 'dispatcher:changed');
      if (cases.length === 0) {
        expect(changes).toEqual([]);
      } else {
        expect(changes).toHaveLength(1);
        expect(changes[0].payload).toEqual({ enabled: true, flagOn: true, agentId: 'durable_dispatcher', requestsUnderWay, voiceCallActive: false });
      }
      const snapshot = frames(ws).filter((f) => f.type === 'snapshot').at(-1).payload.dispatcher;
      const capabilities = (await send('GET', '/api/v1/mobile/capabilities')).body.dispatcher;
      expect(snapshot).toMatchObject({ enabled: true, requestsUnderWay, agent: { status: 'sleeping' } });
      expect(capabilities).toMatchObject({ enabled: true, requestsUnderWay });
      cases.push({
        requestsUnderWay, snapshot, capabilities,
        changes: changes.map((frame) => ({ ...frame, seq: 1000 })),
      });
      ws.send.mockClear();
      for (const listener of W.dispatcherListeners) listener(getDispatcherState());
      expect(frames(ws).filter((f) => f.type === 'dispatcher:changed')).toEqual([]);
    }
    fixtures.set('dispatcher-requests.json', { direction: 'desktop-to-phone', cases });
    W.dispatcher.enabled = false;
    for (const listener of W.dispatcherListeners) listener(getDispatcherState());
  });

  it('Settings > Dispatcher from a phone (#3206)', async () => {
    const route = '/api/v1/mobile/dispatcher/settings';
    const cases: Record<string, unknown> = { off: await exchange('GET', route) };
    await command('dispatcher_off', { type: 'dispatcher.update', behavior: 'light' });
    await command('dispatcher_off', { type: 'dispatcher.setModels', byHand: true });
    await command('dispatcher_off', { type: 'dispatcher.clearChat', expectedState: 'from-an-earlier-read' });
    // Forget everything is offered while it is off, as on the desktop (#4663): only a stale confirmation is refused.
    expect((cases.off as any).response.body.forgetEverything.expectedState).toMatch(/^[0-9a-f]{64}$/);
    await command('stale_state (off, from an earlier read)', { type: 'dispatcher.forgetEverything', expectedState: 'from-an-earlier-read' });
    W.dispatcher.enabled = true;
    const read = await exchange('GET', route);
    expect(read.response.status).toBe(200);
    expect(read.response.body).toMatchObject({ agentId: 'durable_dispatcher', behavior: { value: 'standard', setsModels: true }, models: { byHand: false }, clearChat: { applies: 'next_start' } });
    cases.on = read;
    // The Dispatcher's own agent settings say which raw settings it no longer honors.
    const agentSettings = await exchange('GET', '/api/v1/mobile/agents/durable_dispatcher/settings');
    cases.agentSettingsNotHonored = agentSettings.response.body.notHonored;

    await command('accepted', { type: 'dispatcher.update', behavior: 'thorough', name: 'Robin', color: 'rose', emoji: '🦉', personality: { preset: 'friendly' } });
    await command('accepted personality text (Custom)', { type: 'dispatcher.update', personality: { text: 'Talk like a ship\'s captain.' } });
    await command('invalid_behavior', { type: 'dispatcher.update', behavior: 'turbo' });
    await command('invalid_name', { type: 'dispatcher.update', name: '   ' });
    await command('invalid_color', { type: 'dispatcher.update', color: 'chartreuse' });
    await command('invalid_personality', { type: 'dispatcher.update', personality: { preset: 'pirate' } });
    await command('invalid_command (no settings)', { type: 'dispatcher.update' });
    await command('invalid_command (unknown field)', { type: 'dispatcher.update', model: 'opus' });

    await command('models_refused', { type: 'dispatcher.setModels', role: 'work', model: 'opus' });
    await command('accepted on', { type: 'dispatcher.setModels', byHand: true });
    const pick = await command('accepted pick', { type: 'dispatcher.setModels', role: 'work', model: 'opus', effort: 'high' });
    expect(pick.body.result).toMatchObject({ models: { byHand: true }, behavior: { setsModels: false }, notHonored: [{ setting: 'runtime' }, { setting: 'freeAgentMode' }, { setting: 'access' }] });
    cases.byHand = await exchange('GET', route);
    cases.byHandAgentSettingsNotHonored = (await exchange('GET', '/api/v1/mobile/agents/durable_dispatcher/settings')).response.body.notHonored;
    await command('invalid_models', { type: 'dispatcher.setModels', role: 'boss', model: 'opus' });
    await command('invalid_command (no fields)', { type: 'dispatcher.setModels' });
    await command('accepted off', { type: 'dispatcher.setModels', byHand: false });

    const tokens = (await send('GET', route)).body;
    await command('stale_state (Forget everything\'s confirmation)', { type: 'dispatcher.clearChat', expectedState: tokens.forgetEverything.expectedState });
    await command('accepted', { type: 'dispatcher.clearChat', expectedState: tokens.clearChat.expectedState });
    await command('stale_state (already used)', { type: 'dispatcher.clearChat', expectedState: tokens.clearChat.expectedState });
    await command('invalid_command (no confirmation)', { type: 'dispatcher.clearChat' });
    await command('stale_state (Clear chat\'s confirmation)', { type: 'dispatcher.forgetEverything', expectedState: tokens.clearChat.expectedState });
    await command('accepted', { type: 'dispatcher.forgetEverything', expectedState: tokens.forgetEverything.expectedState });
    await command('stale_state (already used)', { type: 'dispatcher.forgetEverything', expectedState: tokens.forgetEverything.expectedState });
    await command('invalid_command (no confirmation)', { type: 'dispatcher.forgetEverything' });

    // Off again: Forget everything still works with a confirmation read while off, once (#4663).
    // Fixed command ids, so the commands after this test keep theirs.
    W.dispatcher.enabled = false;
    const offRead = await exchange('GET', route);
    expect(offRead.response).toMatchObject({ status: 404, body: { error: 'dispatcher_off', forgetEverything: { expectedState: expect.stringMatching(/^[0-9a-f]{64}$/) } } });
    cases.offWithMemory = offRead;
    const offToken = offRead.response.body.forgetEverything.expectedState;
    // No pinned client certificate (a bearer token): the route gives no confirmation, and the command is refused.
    const bearerRead = await send('GET', route, undefined, { client: null, headers: { Authorization: `Bearer ${bearerToken}` } });
    expect(bearerRead).toMatchObject({ status: 403, body: { error: 'client_certificate_required' } });
    const bearerForget = await send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'cmd_off_forget_bearer', type: 'dispatcher.forgetEverything', expectedState: offToken }, { client: null, headers: { Authorization: `Bearer ${bearerToken}` } });
    expect(bearerForget.status).toBe(403);
    expect(bearerForget.body).toMatchObject({ error: { code: 'client_certificate_required' } });
    // Nothing beyond expectedState: a command can't widen or narrow what is erased.
    await command('invalid_command (anything beyond the confirmation)', { type: 'dispatcher.forgetEverything', expectedState: offToken, paths: ['/'] }, { commandId: 'cmd_off_forget_scope' });
    await command('dispatcher_off (Clear chat while off)', { type: 'dispatcher.clearChat', expectedState: offToken }, { commandId: 'cmd_off_clear' });
    // Every refusal above left the confirmation unused: it still works, once.
    await command('accepted (while off)', { type: 'dispatcher.forgetEverything', expectedState: offToken }, { commandId: 'cmd_off_forget' });
    await command('stale_state (while off, already used)', { type: 'dispatcher.forgetEverything', expectedState: offToken }, { commandId: 'cmd_off_forget_again' });

    fixtures.set('dispatcher-settings.json', cases);
    W.dispatcher = { enabled: false, running: false };
    W.dispatcherSettings = { level: 'standard', models: { byHand: false, chat: null, work: null }, personality: { preset: 'concise', text: 'Be short and direct.' } };
    Object.assign(W.durables[DISPATCHER_PATH][0], { name: 'Dispatcher', color: 'indigo' });
    delete W.durables[DISPATCHER_PATH][0].emoji;
  });

  it('serves a headless run transcript only to a pinned client, for a run the host knows (#4668)', async () => {
    const route = (id: string, query = 'op=info') => `/api/v1/mobile/agents/${encodeURIComponent(id)}/run-transcript?${query}`;
    const ok = await send('GET', route('durable_term'));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ version: 1, op: 'info' });
    expect(await send('GET', route('durable_term', 'op=page&offset=0&limit=5000'))).toMatchObject({ status: 400, body: { error: 'invalid_query' } });
    expect(await send('GET', route('durable_term', 'op=full&path=/etc/hosts'))).toMatchObject({ status: 400, body: { error: 'invalid_query' } });
    expect(await send('GET', route('durable_unknown'))).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });
    expect(await send('GET', route('../durable_term'))).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });
    const bearer = await send('GET', route('durable_term'), undefined, { client: null, headers: { Authorization: `Bearer ${bearerToken}` } });
    expect(bearer.status).toBe(403);
  });

  it('counts the rich reads this host answered, by route, for the two-desktop E2E (#4668)', async () => {
    const reads = () => ({ stat: 0, content: 0, media: 0, link: 0, ...(globalThis as unknown as { __clubhouseMobileRichReads?: Record<string, number> }).__clubhouseMobileRichReads });
    const before = reads();
    expect((await send('GET', '/api/v1/mobile/agents/durable_chat/stat?path=README.md')).status).toBe(200);
    expect(reads()).toEqual({ ...before, stat: before.stat + 1 });
    // A refused read isn't counted.
    expect((await send('GET', '/api/v1/mobile/agents/durable_unknown/stat?path=README.md')).status).toBe(404);
    expect(reads()).toEqual({ ...before, stat: before.stat + 1 });
  });

  it('never serves a run record that is a link, a hard link or not a file, from the real run records folder (#4668)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-records-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'run-outside-'));
    const getPath = vi.spyOn(app, 'getPath').mockReturnValue(root);
    const logs = path.join(root, 'agent-logs');
    const record = path.join(logs, 'durable_term.jsonl');
    const sentinel = path.join(outside, 'sentinel.jsonl');
    const SECRET = 'OUTSIDE_SENTINEL_7f3a';
    fs.mkdirSync(logs);
    fs.writeFileSync(sentinel, `{"type":"result","result":"${SECRET}"}\n`);
    const route = (query: string) => `/api/v1/mobile/agents/durable_term/run-transcript?${query}`;
    const OPS = ['op=full', 'op=info', 'op=page&offset=0&limit=10', 'op=from&cursor=0'];
    const refusedEverywhere = async () => {
      for (const query of OPS) {
        const answer = await send('GET', route(query));
        expect(answer, query).toMatchObject({ status: 404, body: { error: 'run_record_unavailable' } });
        expect(JSON.stringify(answer.body), query).not.toContain(SECRET);
      }
    };
    try {
      // A plain record is served.
      fs.writeFileSync(record, '{"type":"result","result":"own"}\n');
      expect(await send('GET', route('op=full'))).toMatchObject({ status: 200, body: { op: 'full', result: '{"type":"result","result":"own"}\n' } });
      expect(await send('GET', route('op=info'))).toMatchObject({ status: 200, body: { result: { totalEvents: 1 } } });
      // A link to an outside file: refused for every op, and none of its bytes sent.
      // (Symlinks need privileges on Windows runners; the hard link below runs everywhere.)
      fs.rmSync(record);
      if (process.platform !== 'win32') {
        fs.symlinkSync(sentinel, record);
        await refusedEverywhere();
        fs.rmSync(record);
      }
      // A hard link to it, and a folder in its place.
      fs.linkSync(sentinel, record);
      await refusedEverywhere();
      fs.rmSync(record);
      fs.mkdirSync(record);
      await refusedEverywhere();
      // No record at all is no record, as the local readers answer.
      fs.rmdirSync(record);
      expect(await send('GET', route('op=full'))).toMatchObject({ status: 200, body: { op: 'full', result: null } });
    } finally {
      getPath.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('serves the Dispatcher\'s image, which is in no project, only while it is on (#2645)', async () => {
    const route = '/api/v1/icons/agent/durable_dispatcher';
    const saved = W.durables[DISPATCHER_PATH][0];
    W.durables[DISPATCHER_PATH][0] = { ...saved, icon: 'durable_dispatcher.abc.png' };
    W.dispatcher = { enabled: true, running: false };
    expect((await send('GET', route)).status).toBe(200);
    W.dispatcher = { enabled: false, running: false };
    expect((await send('GET', route)).status).toBe(404);
    W.durables[DISPATCHER_PATH][0] = saved;
  });

  it('sender identity: every kind of sender, drawn from the snapshot alone', async () => {
    resetWorld();
    W.dispatcher = { enabled: true, running: false };
    W.durables[DISPATCHER_PATH][0] = { ...W.durables[DISPATCHER_PATH][0], icon: 'durable_dispatcher.abc.png' };
    // A disposed helper keeps its config row; a helper in another project shares a name with one here.
    W.durables[APP].push({ id: 'durable_gone', name: 'old-helper', color: 'rose', parentAgentId: 'durable_chat', disposedAt: '2026-10-09T09:00:00.000Z', createdAt: '2026-10-08T09:00:00.000Z' });
    W.durables['/work/docs'] = [{ id: 'durable_cross', name: 'Docs', color: 'orange', parentAgentId: 'durable_chat', createdAt: '2026-10-08T09:00:00.000Z' }];
    const part = (agentId: string | undefined, name: string, text: string) => ({ sender: { ...(agentId && { agentId }), name }, text });
    const messages: Array<Record<string, unknown> & { messageId: string; text: string; source?: string }> = [
      { messageId: 'top_level', text: '[FROM:brave-otter@App] Ready.', routed: [part('durable_sleepy', 'brave-otter', 'Ready.')] },
      { messageId: 'emoji_over_image', text: '[FROM:planner@App] Go.', routed: [part('durable_chat', 'planner', 'Go.')] },
      { messageId: 'helper', text: '[FROM HELPER:Docs (durable_docs)] Halfway.', routed: [part('durable_docs', 'Docs', 'Halfway.')] },
      { messageId: 'dispatcher_image', text: '[FROM:Dispatcher] Status?', routed: [part('durable_dispatcher', 'Dispatcher', 'Status?')] },
      { messageId: 'cross_project', text: '[FROM HELPER:Docs (durable_cross)] Done there.', routed: [part('durable_cross', 'Docs', 'Done there.')] },
      { messageId: 'quick_agent', text: '[FROM:swift-fox@App] Fixed.', routed: [part('quick_1', 'swift-fox', 'Fixed.')] },
      { messageId: 'disposed_helper', text: '[FROM HELPER:old-helper (durable_gone)] Bye.', routed: [part('durable_gone', 'old-helper', 'Bye.')] },
      { messageId: 'unknown_id_same_name', text: '[FROM:reviewer@Gone] Old id.', routed: [part('durable_deleted', 'reviewer', 'Old id.')] },
      { messageId: 'name_only_unique', text: '[FROM:reviewer@App] By name.', routed: [part(undefined, 'reviewer', 'By name.')] },
      { messageId: 'name_only_ambiguous', text: '[FROM:Docs@App] Which one?', routed: [part(undefined, 'Docs', 'Which one?')] },
      { messageId: 'burst', text: '2 updates, oldest first:\n\n--- 1 of 2 ---\n[FROM HELPER:Docs (durable_docs)] Started.\n\n--- 2 of 2 ---\n[Clubhouse] Docs is asleep.',
        routed: [part('durable_docs', 'Docs', 'Started.'), { fromClubhouse: true, text: 'Docs is asleep.' }] },
      { messageId: 'queue_first', delivery: 'queued', text: '[FROM HELPER:Docs (durable_docs)] One.', routed: [part('durable_docs', 'Docs', 'One.')] },
      { messageId: 'queue_joined', delivery: 'queued', queuedWith: 'queue_first', text: '[FROM:brave-otter@App] Two.', routed: [part('durable_sleepy', 'brave-otter', 'Two.')] },
      { messageId: 'task_result_marker', text: '[TASK:t_1] [FROM:reviewer@App] TASK_RESULT:t_1: Looks good.', routed: [part('durable_basic', 'reviewer', 'TASK_RESULT:t_1: Looks good.')] },
      { messageId: 'clubhouse_notice', text: '[Clubhouse] Docs was disposed.', routed: [{ fromClubhouse: true, text: 'Docs was disposed.' }] },
      { messageId: 'no_sender', text: 'The nightly build finished.', routed: [{ text: 'The nightly build finished.' }] },
      // Older transcripts and deliveries with no routed.
      { messageId: 'parsed_from', text: '[TASK:t_2] [FROM:reviewer@App] An old one.' },
      { messageId: 'parsed_helper', text: '[FROM HELPER:Docs (durable_docs)] An old report.' },
      { messageId: 'parsed_clubhouse', text: '[Clubhouse] An old notice.' },
      { messageId: 'parsed_tap', source: 'shoulder_tap', text: 'Group Project notification — shoulder tap from "brave-otter@App" in "Team"\nLook at this.\n\n---\nRESPONSE INSTRUCTIONS:\nReply on the board.' },
      { messageId: 'parsed_tap_user', source: 'shoulder_tap', text: 'Group Project notification — shoulder tap from "user" in "Team"\nFrom the desktop.\n\n---\nRESPONSE INSTRUCTIONS:\nReply on the board.' },
      { messageId: 'system', source: 'system', text: 'Continued from the terminal.' },
      { messageId: 'group_project', source: 'group_project', text: 'New bulletin posts.' },
      { messageId: 'mission_from_user', source: 'mission', text: 'Fix the login bug.' },
      { messageId: 'from_a_phone', source: 'annex', text: '[FROM:x] Typed by the user.' },
    ];
    const ws = await connect();
    const catalog = frames(ws).find((f) => f.type === 'snapshot').payload;
    const before = eventReplay.getLastSeq();
    ws.send.mockClear();
    const events = messages.map(({ messageId, text, source = 'mcp', ...rest }, i) => envelope(i + 1, 'user_message',
      { messageId, source, delivery: 'prompt', content: [{ type: 'text', text }], ...rest }));
    for (const event of events) publishChatEvent(event);
    const live = frames(ws).filter((f) => f.type === 'chat:event');
    expect(live).toHaveLength(events.length);

    // What the desktop's own code draws, given only the snapshot's rows and the event.
    const rows: any[] = [...Object.values(catalog.agents).flat(), ...Object.values(catalog.quickAgents).flat(), catalog.dispatcher.agent];
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    const expected = events.map((event: any) => {
      const { messageId, source, content, routed } = event.data;
      const display = messageDisplay({ source, text: content[0].text, routed });
      if (display.from === 'you') return { messageId, from: 'you', text: display.text };
      return { messageId, from: 'others', ...(event.data.queuedWith && { queuedWith: event.data.queuedWith }), parts: display.parts.map((sent) => {
        const agent = findSenderAgent(sent.sender, byId);
        const subject = agent ?? sent.sender;
        return { name: sentPartName(sent, source, agent), agentId: agent?.id ?? null, text: sent.text,
          avatar: subject ? agentAvatarSpec(subject, agent && catalog.agentIcons[agent.id]) : null };
      }) };
    });
    const first = (id: string) => expected.find((e) => e.messageId === id)!.parts![0];
    expect(first('top_level')).toMatchObject({ agentId: 'durable_sleepy', avatar: { type: 'initials', initials: 'BO', background: '#f59e0b' } });
    expect(first('emoji_over_image').avatar).toEqual({ type: 'emoji', emoji: '🦊', background: '#6366f120' });
    expect(first('helper').avatar).toEqual({ type: 'initials', initials: 'D', background: '#8b5cf6' });
    expect(first('dispatcher_image').avatar).toEqual({ type: 'image', image: catalog.agentIcons.durable_dispatcher });
    expect(first('cross_project')).toMatchObject({ agentId: 'durable_cross', avatar: { background: '#f97316' } });
    expect(first('quick_agent').avatar).toEqual({ type: 'quick' });
    expect(first('disposed_helper')).toEqual({ name: 'old-helper', agentId: null, text: 'Bye.', avatar: { type: 'initials', initials: 'OH', background: '#6366f1' } });
    expect(first('unknown_id_same_name')).toMatchObject({ agentId: null, avatar: { initials: 'R', background: '#6366f1' } });
    expect(first('name_only_unique')).toMatchObject({ agentId: 'durable_basic', avatar: { background: '#14b8a6' } });
    expect(first('name_only_ambiguous')).toMatchObject({ agentId: null, avatar: { background: '#6366f1' } });
    expect(first('task_result_marker').text).toBe('Looks good.');
    expect(first('clubhouse_notice')).toMatchObject({ name: 'Clubhouse', avatar: null });
    expect(first('no_sender')).toMatchObject({ name: 'Another agent', avatar: null });
    expect(first('parsed_helper').agentId).toBe('durable_docs');
    expect(first('group_project')).toMatchObject({ name: 'Group project', avatar: null });

    // Restored history and replay carry the same parts as the live event.
    const routedOf = (list: any[]) => list.filter((e) => e.type === 'user_message').map((e) => e.data.routed);
    W.transcripts.durable_sleepy = events.map((event) => ({ ...event, agentId: 'durable_sleepy', sessionId: 'sess_old' })) as never;
    const history = await exchange('GET', '/api/v1/mobile/agents/durable_sleepy/chat');
    expect(routedOf(history.response.body.events)).toEqual(routedOf(events));
    const replay = await roundTrip(ws, { type: 'mobile:replay', epoch, since: before }, events.length + 2);
    expect(routedOf(replay.filter((f) => f.type === 'chat:event').map((f) => f.payload.event))).toEqual(routedOf(events));

    fixtures.set('sender-identity.json', {
      direction: 'desktop-to-phone',
      note: 'Resolve each frame\'s sender from `catalog` alone; `expected` is what the desktop draws for that event.',
      catalog: { agents: catalog.agents, quickAgents: catalog.quickAgents, dispatcher: catalog.dispatcher, agentIcons: catalog.agentIcons },
      colors: AGENT_COLORS.map(({ id, hex }) => ({ id, hex, initialsText: initialsTextColor(hex) })),
      initials: ['Dispatcher', 'clever-fox', 'Clubhouse-Orchestrator', 'one-two-three', 'my_agent', 'Two Words', 'double--dash', '7-up', '🦊-fox']
        .map((name) => ({ name, initials: agentInitials(name) })),
      frames: renumberFrames(live, before),
      expected,
      history,
      replay: renumberFrames(replay, before),
    });
    resetWorld();
  });

  it('queued bursts, from the real runtime: delivery sends no user_message (#2414, #2605)', async () => {
    const part = (agentId: string, name: string, text: string) => [{ sender: { agentId, name }, text }];
    // `drained`: this turn_ended sends the next queued message, and the wait includes that send's result.
    type Turn = (type: 'turn_started' | 'turn_ended', drained?: 'delivered' | 'failed', trigger?: 'prompt' | 'system') => Promise<void>;
    const run = async (name: string, caps: ChatCapabilities, script: (turn: Turn, driver: FakeChatDriver, runtime: ChatAgentRuntime) => Promise<void>) => {
      const seen: ChatEvent[] = [];
      const off = onChatEvent((event) => { if (event.agentId === `durable_${name}`) seen.push(event); });
      let n = 0;
      const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', caps);
      const runtime = new ChatAgentRuntime({
        agentId: `durable_${name}`, provider: 'copilot-cli', driverId: driver.id, cwd: APP, level: 'ask', idleTimeoutMs: 0,
        startSession: () => driver.start({ agentId: `durable_${name}`, provider: 'copilot-cli', cwd: APP, binaryPath: '/bin/copilot', level: 'ask' }),
        newId: () => `${name}_${++n}`, now: () => NOW, onEnded: () => {},
      });
      await runtime.start();
      const turn: Turn = async (type, drained, trigger = 'prompt') => {
        const from = seen.length;
        driver.last.emit(type === 'turn_started' ? { type, data: { trigger } } : { type, data: { stopReason: 'end_turn' } });
        await eventually(() => {
          const since = seen.slice(from);
          expect(since.some((e) => e.type === type)).toBe(true);
          if (drained) expect(since.some((e) => e.type === 'queue_state' && e.data.transition.status === drained)).toBe(true);
          // The state changes just after the event, and whether a send queues depends on it.
          if (type === 'turn_started') expect(runtime.getState()).toBe('running');
        });
      };
      await script(turn, driver, runtime);
      off();
      return seen.filter((e) => ['user_message', 'queue_state', 'queue_removed', 'turn_started', 'turn_ended'].includes(e.type));
    };
    const steerless = { ...MINIMAL_CHAT_CAPABILITIES, steer: false, queue: 'client' as const, interrupt: true };

    const burst = await run('burst', steerless, async (turn, _driver, runtime) => {
      await turn('turn_started');
      await runtime.sendMessage('[FROM HELPER:Docs (durable_docs)] One.', { source: 'mcp', routed: part('durable_docs', 'Docs', 'One.') });
      await runtime.sendMessage('[FROM:brave-otter@App] Two.', { source: 'mcp', routed: part('durable_sleepy', 'brave-otter', 'Two.') });
      await runtime.sendMessage('And another thing.', { source: 'annex' });
      await turn('turn_ended', 'delivered');
      await turn('turn_started');
      await turn('turn_ended', 'delivered');
      await turn('turn_started');
      await turn('turn_ended');
    });
    const users = burst.filter((e): e is Extract<ChatEvent, { type: 'user_message' }> => e.type === 'user_message');
    expect(users.map((e) => [e.data.source, e.data.delivery, e.data.queuedWith])).toEqual([['mcp', 'queued', undefined], ['mcp', 'queued', users[0].data.messageId], ['annex', 'queued', undefined]]);
    const lastUser = burst.indexOf(users[2]);
    const statuses = burst.slice(lastUser + 1).filter((e) => e.type === 'queue_state').map((e) => [(e.data as any).transition.status, (e.data as any).transition.messageIds, (e.data as any).queuedMessageIds]);
    expect(statuses).toEqual([
      ['queued', [users[2].data.messageId], [users[0].data.messageId, users[2].data.messageId]],
      ['dispatching', [users[0].data.messageId], [users[2].data.messageId]],
      ['delivered', [users[0].data.messageId], [users[2].data.messageId]],
      ['dispatching', [users[2].data.messageId], []],
      ['delivered', [users[2].data.messageId], []],
    ]);

    const failed = await run('failed', steerless, async (turn, driver, runtime) => {
      await turn('turn_started');
      await runtime.sendMessage('Never sent.', { source: 'annex' });
      // The driver proves, for this very attempt and before any write, that it was never admitted: a definite failure (#5187).
      driver.last.send = async (_content: ContentBlock[], _delivery: MessageDelivery, _beforeInput?: () => void, options?: ChatDriverSendOptions) => {
        throw new ChatNonAdmissionError('driver refused', { stage: 'before_write', code: 'transport_not_writable', attemptId: options?.attemptId });
      };
      await turn('turn_ended', 'failed');
    });
    expect(failed.filter((e) => e.type === 'queue_state').map((e) => (e.data as any).transition.status)).toEqual(['queued', 'dispatching', 'failed']);

    const native = await run('native', { ...steerless, queue: 'native' }, async (turn, _driver, runtime) => {
      await turn('turn_started');
      await runtime.sendMessage('Held by the CLI.', { source: 'annex', delivery: 'queued' });
      await turn('turn_ended');
      await turn('turn_started');
    });
    expect(native.some((e) => e.type === 'queue_state')).toBe(false);
    expect(native.find((e) => e.type === 'user_message')?.data).toMatchObject({ delivery: 'queued' });

    const systemTurn = await run('system', { ...steerless, queue: 'native' }, async (turn, _driver, runtime) => {
      await turn('turn_started');
      await runtime.sendMessage('Held through the compaction.', { source: 'annex', delivery: 'queued' });
      await turn('turn_ended');
      await turn('turn_started', undefined, 'system');
      await turn('turn_ended');
      await turn('turn_started');
    });
    const held = systemTurn.find((e): e is Extract<ChatEvent, { type: 'user_message' }> => e.type === 'user_message')!;
    expect(systemTurn.filter((e) => e.type === 'turn_started').map((e) => (e.data as any).trigger)).toEqual(['prompt', 'system', 'prompt']);
    expect(systemTurn.some((e) => e.type === 'queue_state')).toBe(false);

    fixtures.set('queued-bursts.json', {
      direction: 'desktop-to-phone',
      note: 'Events from the real chat runtime, without the session and state events around them. See docs/mobile-control-v1.md#queued-messages.',
      burst: { events: burst, rowId: users[0].data.messageId, routed: [...users[0].data.routed!, ...users[1].data.routed!] },
      missingJoinTarget: {
        note: 'The burst read from its tail: the join is the first event, so the row takes the queuedWith id.',
        events: burst.slice(burst.indexOf(users[1])), rowId: users[0].data.messageId, routed: users[1].data.routed,
      },
      failed: { events: failed },
      nativeQueue: { note: 'A provider-held queue has no queue_state: turn_started is its only signal.', events: native },
      systemTurn: {
        note: 'A trigger: system turn consumes no row. rowId stays queued through it, and the last turn_started, which is not system, delivers it.',
        events: systemTurn, rowId: held.data.messageId,
      },
    });
  });

  it('helper presets (#2671)', async () => {
    // Quota and serverTime are read from the clock, and the file has to be the same on every run.
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const level = (id: string, label: string, efforts: string[] = ['low', 'medium', 'high']) => ({ id, label, efforts });
    const claude = (source: 'live' | 'fallback' = 'live', models = [level('opus', 'Opus'), level('sonnet', 'Sonnet'), level('haiku', 'Haiku')]) =>
      ({ models, source, via: source === 'live' ? 'handshake' : 'static', fetchedAt: NOW });
    const codex = (models = [level('gpt-6.1-sol', 'Sol'), level('gpt-6.1-terra', 'Terra'), level('gpt-6-luna', 'Luna')]) =>
      ({ models, source: 'live', via: 'handshake', fetchedAt: NOW });
    // Copilot (#3085): a live list where one model reports no effort levels.
    const FIVE = ['low', 'medium', 'high', 'xhigh', 'max'];
    const copilot = () => ({
      models: [level('claude-haiku-5.5', 'Claude Haiku 5.5', FIVE), level('claude-sonnet-5.5', 'Claude Sonnet 5.5', FIVE), level('claude-opus-5.5', 'Claude Opus 5.5', FIVE), level('claude-haiku-4.5', 'Claude Haiku 4.5', [])],
      source: 'live', via: 'handshake', fetchedAt: NOW,
    });
    const lists: Record<string, unknown> = { 'claude-code': claude(), 'codex-cli': codex(), 'copilot-cli': copilot() };
    // What each CLI says about its limits: a healthy plan unless a case says otherwise.
    const inDays = (days: number) => NOW + days * 86_400_000;
    const plan = (usedPercent: number, extra: object = {}) => ({ kind: 'windows', windows: [
      { name: 'week', usedPercent, resetsAt: inDays(3), asOf: NOW, ...extra },
      { name: '5h', usedPercent: 12, resetsAt: inDays(0.1), asOf: NOW },
    ] });
    const quotas: Record<string, () => Promise<unknown>> = { 'claude-code': async () => plan(41), 'codex-cli': async () => plan(41) };
    W.providers = Object.fromEntries(['claude-code', 'codex-cli', 'copilot-cli'].map((id) => [id, {
      id,
      checkAvailability: async () => ({ available: true }),
      listModels: async () => lists[id],
      ...(id !== 'copilot-cli' && { readPlanQuota: () => quotas[id]() }),
    }]));
    const ROUTE = '/api/v1/mobile/helper-routing';
    const FAMILIES = ['reason', 'fallback', 'skipped', 'quota', 'unknown', 'window', 'autoSource', 'autoOff', 'cell', 'generic'];
    const cell = (res: Awaited<ReturnType<typeof exchange>>, provider: string, difficulty: string) => res.response.body.providers[provider].cells[difficulty];

    // A bare read has every label family, so a phone can cache them once per revision.
    const bare = await exchange('GET', ROUTE);
    expect(Object.keys(bare.response.body.labels)).toEqual(FAMILIES);
    expect(cell(bare, 'codex-cli', 'hard')).toMatchObject({ effective: { model: 'gpt-6.1-sol', effort: 'high' }, source: 'builtin', state: 'valid', custom: null });
    // Copilot has a mapping and is an Auto last resort, with no quota source.
    expect(bare.response.body.providers['copilot-cli']).toMatchObject({
      autoEligible: true, autoCandidate: true, quota: { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
    });
    expect(bare.response.body.providers['codex-cli']).toMatchObject({ autoEligible: true, autoCandidate: true });
    expect(cell(bare, 'copilot-cli', 'hard')).toMatchObject({ effective: { model: 'claude-opus-5.5', effort: 'high' }, source: 'builtin', state: 'valid' });
    expect(cell(bare, 'copilot-cli', 'minimum')).toMatchObject({ effective: { model: 'claude-haiku-5.5', effort: 'low' }, follows: 'easy', custom: null });
    const revision = bare.response.body.revision;
    const cases: Record<string, unknown> = { bare };
    cases.project = await exchange('GET', `${ROUTE}?projectId=proj_app`);
    expect(Object.keys((cases.project as typeof bare).response.body.labels)).toEqual(FAMILIES);
    cases.agent = await exchange('GET', `${ROUTE}?agentId=durable_chat`);
    cases.orchestrationOff = await exchange('GET', `${ROUTE}?agentId=durable_sleepy`);
    W.dispatcher.enabled = true;
    cases.dispatcher = await exchange('GET', `${ROUTE}?agentId=durable_dispatcher`);
    expect((cases.dispatcher as typeof bare).response.body.agent).toEqual({ usable: false, reason: 'dispatcher_locked' });
    W.dispatcher.enabled = false;
    cases.agentNotFound = await exchange('GET', `${ROUTE}?agentId=missing`);
    cases.projectNotFound = await exchange('GET', `${ROUTE}?projectId=missing`);

    // A Copilot cell with no effort, on a model whose list reports no levels: valid, and the minimum follows it.
    W.presets = { 'copilot-cli': { easy: { model: 'claude-haiku-4.5', effort: null } } };
    cases.copilotNoEffort = await exchange('GET', ROUTE);
    expect(cell(cases.copilotNoEffort as typeof bare, 'copilot-cli', 'easy')).toMatchObject({ state: 'valid', source: 'custom', effective: { model: 'claude-haiku-4.5', effort: null } });
    expect(cell(cases.copilotNoEffort as typeof bare, 'copilot-cli', 'minimum')).toMatchObject({ state: 'valid', follows: 'easy', effective: { model: 'claude-haiku-4.5', effort: null } });
    expect((cases.copilotNoEffort as typeof bare).response.body.providers['copilot-cli'].choices.models.at(-1)).toEqual({ id: 'claude-haiku-4.5', label: 'Claude Haiku 4.5', efforts: [] });

    // A saved choice no longer offered: the built-in is used, and it says so. Nothing is rewritten.
    W.presets = { 'codex-cli': { hard: { model: 'gone', effort: 'high' } } };
    cases.stalePreset = await exchange('GET', ROUTE);
    expect(cell(cases.stalePreset as typeof bare, 'codex-cli', 'hard')).toMatchObject({ state: 'stale', staleReason: 'model_unavailable', fallback: 'builtin_preset', source: 'builtin', effective: { model: 'gpt-6.1-sol' }, custom: { model: 'gone' } });
    W.presets = { 'codex-cli': { hard: { model: 'gpt-6.1-sol', effort: 'ultra' } } };
    cases.staleEffort = await exchange('GET', ROUTE);
    expect(cell(cases.staleEffort as typeof bare, 'codex-cli', 'hard')).toMatchObject({ state: 'stale', staleReason: 'effort_unavailable', effective: { effort: 'high' } });
    // Nothing valid left: a start is refused with no_valid_mapping.
    W.presets = {};
    lists['codex-cli'] = codex([level('gpt-6.1-terra', 'Terra'), level('gpt-6-luna', 'Luna')]);
    cases.staleNothingValid = await exchange('GET', ROUTE);
    expect(cell(cases.staleNothingValid as typeof bare, 'codex-cli', 'hard')).toMatchObject({ state: 'stale', effective: null });
    lists['codex-cli'] = codex();
    // A list that may be out of date: usable, and it says so.
    lists['claude-code'] = claude('fallback', [level('sonnet', 'Sonnet')]);
    cases.unverified = await exchange('GET', ROUTE);
    expect(cell(cases.unverified as typeof bare, 'claude-code', 'hard')).toMatchObject({ state: 'unverified', fallback: 'model_unverified', effective: { model: 'opus' } });
    lists['claude-code'] = claude();
    fixtures.set('helper-routing.json', cases);

    // Changing them: a write returns fresh values, and a changed event tells open pages.
    const ws = await connect();
    ws.send.mockClear();
    const fresh = (await exchange('GET', ROUTE)).response.body.revision;
    const write = (fields: Record<string, unknown>) => ({ type: 'helperRouting.update', scope: 'app', ...fields });
    const set = await command('accepted set', write({ revision: fresh, cells: [{ provider: 'codex-cli', difficulty: 'easy', model: 'gpt-6.1-terra', effort: 'low' }] }));
    expect(set.status).toBe(200);
    expect(set.body.result.providers['codex-cli'].cells.easy).toMatchObject({ source: 'custom', effective: { model: 'gpt-6.1-terra' } });
    const changed = frames(ws).filter((f) => f.type === 'helper_routing:changed');
    expect(changed.at(-1).payload).toEqual({ revision: set.body.result.revision });
    fixtures.set('helper-routing-changed.json', { direction: 'desktop-to-phone', frames: [{ ...changed.at(-1), seq: 1 }] });
    // Fresh values come back with the refusal, and nothing is written. A client doesn't retry.
    const stale = await command('helper_routing_stale', write({ revision: fresh, cells: [{ provider: 'codex-cli', difficulty: 'easy', model: 'gpt-6-luna', effort: 'low' }] }));
    expect(stale).toMatchObject({ status: 409, body: { error: { code: 'helper_routing_stale' }, revision: set.body.result.revision, settings: { revision: set.body.result.revision } } });
    expect(W.presets['codex-cli'].easy.model).toBe('gpt-6.1-terra');
    const current = set.body.result.revision;
    await command('model_unavailable', write({ revision: current, cells: [{ provider: 'codex-cli', difficulty: 'easy', model: 'gone', effort: 'low' }] }));
    await command('effort_unavailable', write({ revision: current, cells: [{ provider: 'codex-cli', difficulty: 'easy', model: 'gpt-6-luna', effort: 'ultra' }] }));
    await command('invalid_helper_routing (a provider with no mapping)', write({ revision: current, cells: [{ provider: 'other-cli', difficulty: 'easy', model: 'x', effort: null }] }));
    await command('effort_unavailable (Copilot, a model with no levels)', write({ revision: current, cells: [{ provider: 'copilot-cli', difficulty: 'hard', model: 'claude-haiku-4.5', effort: 'low' }] }));
    await command('invalid_helper_routing (project scope)', { type: 'helperRouting.update', scope: 'project', revision: current, reset: {} });
    await command('invalid_command (nothing to do)', write({ revision: current }));
    const cellReset = await command('accepted reset one cell', write({ revision: current, reset: { provider: 'codex-cli', difficulty: 'easy' } }));
    expect(W.presets).toEqual({});
    const again = await command('accepted set several', write({ revision: cellReset.body.result.revision, cells: [
      { provider: 'claude-code', difficulty: 'hard', model: 'sonnet', effort: 'high' }, { provider: 'codex-cli', difficulty: 'medium', model: 'gpt-6-luna', effort: null },
    ] }));
    const providerReset = await command('accepted reset one provider', write({ revision: again.body.result.revision, reset: { provider: 'claude-code' } }));
    await command('accepted reset all', write({ revision: providerReset.body.result.revision, reset: {} }));
    expect(W.presets).toEqual({});
    expect(revision).toMatch(/^r\d+\.\d+$/);

    // What a helper's start decided: codes in the snapshot, words in its settings.
    const docs = W.durables[APP].find((a: { id: string }) => a.id === 'durable_docs')!;
    const decision = (fields: Record<string, unknown>) => ({
      mode: 'preset', balanced: false, decidedAt: new Date(NOW).toISOString(), policyVersion: 1, fallback: 'none', context: { status: 'none' }, ...fields,
    });
    const field = (provider: string | null, model: string | null, effort: string | null, difficulty: string | null) => ({ provider, model, effort, difficulty });
    const routed: Record<string, unknown> = {
      preset: decision({
        requested: field(null, null, null, 'hard'), resolved: field('codex-cli', 'gpt-6.1-sol', 'high', 'hard'),
        source: { provider: 'orchestrator', model: 'builtin_mapping', effort: 'builtin_mapping' }, reason: 'preset_on_cli',
      }),
      explicitOverride: decision({
        mode: 'explicit', requested: field('codex-cli', 'gpt-6.1-sol', 'high', null), resolved: field('codex-cli', 'gpt-6.1-sol', 'high', null),
        source: { provider: 'request', model: 'request', effort: 'request' }, reason: 'explicit_request',
      }),
      personaPin: decision({
        requested: field(null, null, null, 'easy'), resolved: field('claude-code', 'opus', null, 'easy'),
        source: { provider: 'persona', model: 'persona', effort: 'cli_default' }, reason: 'persona_pinned',
      }),
      builtinFallback: decision({
        requested: field(null, null, null, 'hard'), resolved: field('codex-cli', 'gpt-6.1-sol', 'high', 'hard'),
        source: { provider: 'orchestrator', model: 'builtin_mapping', effort: 'builtin_mapping' }, reason: 'preset_on_cli', fallback: 'builtin_preset',
      }),
      contextReset: decision({
        requested: field(null, null, null, 'easy'), resolved: field('claude-code', 'haiku', 'low', 'easy'),
        source: { provider: 'orchestrator', model: 'builtin_mapping', effort: 'builtin_mapping' }, reason: 'preset_on_cli', context: { status: 'reset' },
      }),
      contextNotApplied: decision({
        requested: field(null, null, null, 'easy'), resolved: field('claude-code', 'haiku', 'low', 'easy'),
        source: { provider: 'orchestrator', model: 'builtin_mapping', effort: 'builtin_mapping' }, reason: 'preset_on_cli', context: { status: 'not_applied' },
      }),
    };
    const settings: Record<string, unknown> = {};
    for (const [name, routing] of Object.entries(routed)) {
      docs.routing = routing;
      settings[name] = (await exchange('GET', '/api/v1/mobile/agents/durable_docs/settings')).response.body.routing;
    }
    docs.routing = routed.preset;
    const snapshotWs = await connect();
    const snapshot = frames(snapshotWs).find((f) => f.type === 'snapshot').payload;
    const row = snapshot.agents.proj_app.find((a: { id: string }) => a.id === 'durable_docs').routing;
    expect(row).toEqual({ mode: 'preset', difficulty: 'hard', provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', reason: 'preset_on_cli' });
    expect(snapshot.helperRoutingRevision).toMatch(/^r\d+\.\d+$/);
    delete docs.routing;

    // Each quota state, as a phone reads it. Only the provider's row differs.
    const quotaOf = async (read: () => Promise<unknown>) => {
      _resetProviderQuotaForTesting();
      quotas['codex-cli'] = read;
      const res = await exchange('GET', ROUTE);
      return res.response.body.providers['codex-cli'].quota;
    };
    const quotaCases: Record<string, any> = {
      known: await quotaOf(async () => plan(41)),
      low: await quotaOf(async () => plan(85)),
      nearLimit: await quotaOf(async () => plan(96)),
      exhausted: await quotaOf(async () => plan(96, { limitReached: true })),
      fiveHourLimiting: await quotaOf(async () => ({ kind: 'windows', windows: [
        { name: 'week', usedPercent: 41, resetsAt: inDays(3), asOf: NOW }, { name: '5h', usedPercent: 88, resetsAt: inDays(0.1), asOf: NOW },
      ] })),
      oneWindowUnreadable: await quotaOf(async () => ({ kind: 'windows', windows: [
        { name: 'week', usedPercent: 41, resetsAt: inDays(3), asOf: NOW }, { name: '5h', asOf: NOW },
      ] })),
      noFiveHourWindow: await quotaOf(async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 41, resetsAt: inDays(3), asOf: NOW }] })),
      modelWindow: await quotaOf(async () => ({ kind: 'windows', windows: [
        { name: 'week', usedPercent: 41, resetsAt: inDays(3), asOf: NOW }, { name: 'week:Fable', usedPercent: 99, resetsAt: inDays(3), asOf: NOW },
      ] })),
      unknownNotApplicable: await quotaOf(async () => ({ kind: 'not_applicable' })),
      unknownReadFailed: await quotaOf(async () => { throw new Error('nope'); }),
      unknownNothingReadable: await quotaOf(async () => ({ kind: 'windows', windows: [{ name: 'week', asOf: NOW }] })),
      unknownStale: await quotaOf(async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 41, resetsAt: inDays(3), asOf: NOW - QUOTA_STALE_MS - 1 }] })),
      unknownNotSupported: (await exchange('GET', ROUTE)).response.body.providers['copilot-cli'].quota,
    };
    expect(quotaCases.known).toMatchObject({ state: 'known', source: 'cli_query', limitingWindow: 'weekly', weekly: { usedPercent: 41 }, fiveHour: { usedPercent: 12 } });
    expect(quotaCases.low.state).toBe('low');
    expect(quotaCases.nearLimit.state).toBe('near_limit');
    expect(quotaCases.exhausted.state).toBe('exhausted');
    expect(quotaCases.fiveHourLimiting).toMatchObject({ state: 'low', limitingWindow: 'fiveHour' });
    expect(quotaCases.oneWindowUnreadable).toMatchObject({ state: 'known', unreadableWindows: ['fiveHour'] });
    expect(quotaCases.modelWindow).toMatchObject({ state: 'known', modelWindows: [{ name: 'Fable', usedPercent: 99 }] });
    expect(quotaCases.unknownNotApplicable).toMatchObject({ state: 'unknown', unknownReason: 'not_applicable' });
    expect(quotaCases.unknownReadFailed).toMatchObject({ state: 'unknown', unknownReason: 'read_failed', asOf: null });
    expect(quotaCases.unknownStale).toMatchObject({ state: 'unknown', unknownReason: 'stale', asOf: new Date(NOW - QUOTA_STALE_MS - 1).toISOString() });
    expect(quotaCases.unknownNotSupported).toMatchObject({ state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null });
    // Whole responses, to show the polling rule. Each has one provider with no refreshAfterSeconds (Copilot).
    const nextFetch = (body: { providers: Parameters<typeof quotaRefetchDelaySeconds>[0] }) => quotaRefetchDelaySeconds(body.providers);
    // A read still going: not_read, and soon. A real wait, since the budget is a real timer.
    _resetProviderQuotaForTesting();
    let finishRead!: (r: unknown) => void;
    quotas['claude-code'] = () => new Promise((resolve) => { finishRead = resolve; });
    quotas['codex-cli'] = async () => plan(41);
    const mixedTtls = (await exchange('GET', ROUTE)).response.body;
    expect(mixedTtls.providers['claude-code'].quota).toMatchObject({ state: 'unknown', unknownReason: 'not_read', refreshAfterSeconds: 3 });
    expect(mixedTtls.providers['codex-cli'].quota.refreshAfterSeconds).toBe(300);
    expect(mixedTtls.providers['copilot-cli'].quota).not.toHaveProperty('refreshAfterSeconds');
    expect(nextFetch(mixedTtls)).toBe(5);
    finishRead(plan(41));
    // A cache that has just ended, with its new read still going: the last reading, and 0.
    await vi.waitFor(async () => { expect((await exchange('GET', ROUTE)).response.body.providers['claude-code'].quota.state).toBe('known'); });
    vi.mocked(Date.now).mockReturnValue(NOW + 300_000);
    quotas['claude-code'] = () => new Promise((resolve) => { finishRead = resolve; });
    const zeroTtl = (await exchange('GET', ROUTE)).response.body;
    expect(zeroTtl.providers['claude-code'].quota).toMatchObject({ state: 'known', refreshAfterSeconds: 0 });
    expect(nextFetch(zeroTtl)).toBe(5);
    finishRead(plan(41));
    quotas['claude-code'] = async () => plan(41);
    vi.mocked(Date.now).mockReturnValue(NOW);
    const noTtl = { providers: { 'copilot-cli': zeroTtl.providers['copilot-cli'] } };
    expect(nextFetch(noTtl)).toBeNull();
    _resetProviderQuotaForTesting();
    const { labels: _labels, ...withoutLabels } = mixedTtls;
    const { labels: _labelsZero, ...zeroWithoutLabels } = zeroTtl;
    fixtures.set('helper-routing-quota.json', {
      field: 'providers[provider].quota',
      cases: quotaCases,
      // labels are left out here: helper-routing.json has them.
      fullResponses: {
        mixedTtlsAndNotRead: { response: withoutLabels, nextFetchSeconds: nextFetch(mixedTtls) },
        zeroAndMissingTtl: { response: zeroWithoutLabels, nextFetchSeconds: nextFetch(zeroTtl) },
      },
    });
    // Never a credential, an account id or a plan name in any of it.
    expect(JSON.stringify(quotaCases)).not.toMatch(/accountId|planType|subscription|token|key/i);

    // Burn-rate projections (#5044): none until there are enough readings, and then the ones Settings > Usage shows.
    const readAt = async (at: number, week: number, fiveHour: number) => {
      vi.mocked(Date.now).mockReturnValue(at);
      _resetProviderQuotaForTesting();
      quotas['codex-cli'] = async () => ({ kind: 'windows', windows: [
        { name: 'week', usedPercent: week, resetsAt: inDays(3), asOf: at }, { name: '5h', usedPercent: fiveHour, resetsAt: NOW + 9 * 3_600_000, asOf: at },
      ] });
      return (await exchange('GET', ROUTE)).response.body;
    };
    const hours = (n: number) => NOW + n * 3_600_000;
    const tooFew = await readAt(hours(1), 50, 5);
    await readAt(hours(5), 70, 10);
    await readAt(hours(6.5), 76, 12);
    const projected = await readAt(hours(7), 80, 14);
    // Without them the entry is what an older Clubhouse Go reads, and the field is the only difference.
    const OLD_ENTRY = ['autoCandidate', 'autoEligible', 'available', 'cells', 'choices', 'enabled', 'quota'];
    for (const entry of Object.values<object>(tooFew.providers)) expect(Object.keys(entry).sort()).toEqual(OLD_ENTRY);
    const { projections, ...oldShape } = projected.providers['codex-cli'];
    expect(Object.keys(oldShape).sort()).toEqual(OLD_ENTRY);
    expect(projected.providers['claude-code']).not.toHaveProperty('projections');
    expect(projected.providers['copilot-cli']).not.toHaveProperty('projections');
    expect(projections).toEqual({
      weekly: [
        { lookback: '2h', newestAt: hours(7), outcome: 'runs_out', earlyMs: expect.any(Number) },
        { lookback: '24h', newestAt: hours(7), outcome: 'runs_out', earlyMs: expect.any(Number) },
      ],
      fiveHour: [
        { lookback: '2h', newestAt: hours(7), outcome: 'left', leftPercent: 82 },
        { lookback: '24h', newestAt: hours(7), outcome: 'left', leftPercent: 83 },
      ],
    });
    const usageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routing-projections-'));
    const usage = await readUsageSummary(1, { dir: usageDir, linesRecorded: true });
    fs.rmSync(usageDir, { recursive: true, force: true });
    for (const [id, entry] of Object.entries<{ projections?: unknown }>(projected.providers)) {
      expect(entry.projections).toEqual(usage.providers.find((p) => p.id === id)?.projections);
    }
    fixtures.set('helper-routing-projections.json', {
      field: 'providers[provider].projections',
      note: 'Optional. By window key; a window or provider with nothing to say is left out. Times and percentages are illustrative.',
      serverTime: projected.serverTime,
      codex: { quota: projected.providers['codex-cli'].quota, projections },
    });
    vi.mocked(Date.now).mockReturnValue(NOW);
    _resetProviderQuotaForTesting();
    quotas['codex-cli'] = async () => plan(41);

    fixtures.set('helper-routing-helper.json', { snapshotField: 'routing', snapshotRow: row, snapshotRevisionField: 'helperRoutingRevision', settingsField: 'routing', cases: settings });

    // Auto: on and off at each level, and what a decision looks like.
    W.autoHelpers = false;
    const autoOf = async (route: string) => (await exchange('GET', route)).response.body.auto;
    const autoCases: Record<string, any> = { offByDefault: await autoOf(ROUTE) };
    W.autoHelpers = true;
    autoCases.onAppWide = await autoOf(ROUTE);
    autoCases.projectScope = await autoOf(`${ROUTE}?projectId=proj_app`);
    const projectDefaults = W.projectDefaults;
    W.projectDefaults = { ...projectDefaults, helperAuto: 'off' };
    autoCases.projectOff = await autoOf(`${ROUTE}?projectId=proj_app`);
    W.projectDefaults = projectDefaults;
    autoCases.agentFollowingApp = await autoOf(`${ROUTE}?agentId=durable_chat`);
    autoCases.notOrchestrating = await autoOf(`${ROUTE}?agentId=durable_sleepy`);
    W.dispatcher.enabled = true;
    autoCases.dispatcherLocked = await autoOf(`${ROUTE}?agentId=durable_dispatcher`);
    W.dispatcher.enabled = false;
    expect(autoCases.offByDefault).toMatchObject({ effective: false, source: 'default', reason: 'not_enabled' });
    expect(autoCases.onAppWide).toMatchObject({ effective: true, source: 'app' });
    expect(autoCases.projectOff).toMatchObject({ effective: false, source: 'project', reason: 'project_off', scopes: { project: { value: 'off', choices: ['off', null] } } });
    expect(autoCases.dispatcherLocked).toMatchObject({ effective: false, source: 'dispatcher_locked', reason: 'dispatcher_locked', scopes: { agent: { editable: false } } });
    expect(autoCases.notOrchestrating).toMatchObject({ effective: false, reason: 'orchestration_off' });

    const autoRevision = (await exchange('GET', ROUTE)).response.body.revision;
    const on = await command('accepted auto off app-wide', write({ revision: autoRevision, auto: false }));
    expect(on.body.result.auto).toMatchObject({ effective: false });
    expect(W.autoHelpers).toBe(false);
    const projectWrite = await command('accepted auto off for a project', { type: 'helperRouting.update', scope: 'project', projectId: 'proj_app', revision: on.body.result.revision, auto: 'off' });
    expect(projectWrite.body.result.auto).toMatchObject({ source: 'project', reason: 'project_off' });
    expect(W.projectDefaults).toMatchObject({ helperAuto: 'off' });
    const projectClear = await command('accepted project override removed (null, which never enables)', { type: 'helperRouting.update', scope: 'project', projectId: 'proj_app', revision: projectWrite.body.result.revision, auto: null });
    expect(projectClear.body.result.auto).toMatchObject({ effective: false, source: 'default', reason: 'not_enabled', scopes: { project: { value: null } } });
    await command('invalid_helper_routing (project can\'t turn it on)', { type: 'helperRouting.update', scope: 'project', projectId: 'proj_app', revision: projectClear.body.result.revision, auto: true });
    await command('invalid_helper_routing (app-wide off value)', write({ revision: projectClear.body.result.revision, auto: 'off' }));
    await command('project_not_found', { type: 'helperRouting.update', scope: 'project', projectId: 'missing', revision: projectClear.body.result.revision, auto: 'off' });
    W.autoHelpers = false;

    // The desktop changes a project's defaults while a phone holds the page.
    const held = (await exchange('GET', ROUTE)).response.body.revision;
    const watching = await connect();
    watching.send.mockClear();
    noteRoutingPolicyChanged();
    await _settleHelperRoutingForTesting();
    const moved = frames(watching).filter((f) => f.type === 'helper_routing:changed').at(-1);
    expect(moved.payload.revision).not.toBe(held);
    const staleAfterDesktop = await command('helper_routing_stale (a desktop project change)', write({ revision: held, auto: true }));
    expect(staleAfterDesktop).toMatchObject({ status: 409, body: { status: 'rejected', error: { code: 'helper_routing_stale' }, revision: moved.payload.revision, settings: { revision: moved.payload.revision } } });
    expect(W.autoHelpers).toBe(false);

    // A phone at a project's scope read null, and the desktop set off: its stale null can't clear that, and it gets the project's values.
    const heldProject = (await exchange('GET', `${ROUTE}?projectId=proj_app`)).response.body.revision;
    W.projectDefaults = { ...W.projectDefaults, helperAuto: 'off' };
    noteRoutingPolicyChanged();
    await _settleHelperRoutingForTesting();
    const staleProject = await command('helper_routing_stale (project scope, fresh values for that project)', { type: 'helperRouting.update', scope: 'project', projectId: 'proj_app', revision: heldProject, auto: null });
    expect(staleProject).toMatchObject({ status: 409, body: { error: { code: 'helper_routing_stale' }, settings: { auto: { source: 'project', reason: 'project_off', scopes: { project: { value: 'off' } } } } } });
    expect(W.projectDefaults.helperAuto).toBe('off');
    delete W.projectDefaults.helperAuto;

    // An agent's own setting: true or false sets it, null clears it, so it follows the app again.
    await command('accepted autoHelpers on', { type: 'agent.update', agentId: 'durable_chat', orchestration: { autoHelpers: true } });
    expect(W.durables[APP][0].orchestration.autoHelpers).toBe(true);
    await command('accepted autoHelpers off', { type: 'agent.update', agentId: 'durable_chat', orchestration: { autoHelpers: false } });
    expect(W.durables[APP][0].orchestration.autoHelpers).toBe(false);
    await command('accepted autoHelpers cleared (inherits)', { type: 'agent.update', agentId: 'durable_chat', orchestration: { autoHelpers: null } });
    expect(W.durables[APP][0].orchestration).not.toHaveProperty('autoHelpers');
    await command('invalid_orchestration (autoHelpers)', { type: 'agent.update', agentId: 'durable_chat', orchestration: { autoHelpers: 'yes' } });

    const autoDecision = (fields: Record<string, unknown>) => decision({
      mode: 'auto', balanced: true, requested: field('auto', null, null, 'hard'), resolved: field('codex-cli', 'gpt-6.1-sol', 'high', 'hard'),
      source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' }, reason: 'lower_load', quotaBasis: 'known',
      load: { 'claude-code': 2, 'codex-cli': 0 },
      quota: { 'claude-code': { state: 'known', asOf: new Date(NOW).toISOString(), limitingWindow: 'weekly' }, 'codex-cli': { state: 'known', asOf: new Date(NOW).toISOString(), limitingWindow: 'weekly' } },
      ...fields,
    });
    const autoDecisions: Record<string, unknown> = {
      lowerLoad: autoDecision({}),
      sticky: autoDecision({ reason: 'sticky', load: { 'claude-code': 1, 'codex-cli': 2 } }),
      unknownQuota: autoDecision({ reason: 'default_order', quotaBasis: 'unknown_scored_as_healthy', load: { 'claude-code': 0, 'codex-cli': 0 },
        quota: { 'codex-cli': { state: 'unknown', unknownReason: 'not_applicable', asOf: new Date(NOW).toISOString() } } }),
      skippedOne: autoDecision({ reason: 'only_candidate', fallback: 'candidate_skipped', skipped: { 'claude-code': 'quota_near_limit', 'copilot-cli': 'auto_not_supported' } }),
      betterTier: autoDecision({ reason: 'better_quota_tier', quota: {
        'claude-code': { state: 'low', asOf: new Date(NOW).toISOString(), limitingWindow: 'fiveHour' }, 'codex-cli': { state: 'known', asOf: new Date(NOW).toISOString(), limitingWindow: 'weekly' },
      } }),
      copilotLastResort: autoDecision({
        policyVersion: 3, resolved: field('copilot-cli', 'claude-opus-5.5', 'high', 'hard'),
        reason: 'last_resort_unmeasured', quotaBasis: 'unknown_fallback',
        load: { 'copilot-cli': 0 },
        quota: { 'copilot-cli': { state: 'unknown', unknownReason: 'not_supported', asOf: null } },
        skipped: { 'claude-code': 'quota_near_limit', 'codex-cli': 'cooling_down' },
      }),
      explicitWithWarning: decision({
        mode: 'explicit', requested: field('codex-cli', 'gpt-6.1-sol', 'high', null), resolved: field('codex-cli', 'gpt-6.1-sol', 'high', null),
        source: { provider: 'request', model: 'request', effort: 'request' }, reason: 'explicit_request',
        warning: { code: 'cooling_down', asOf: new Date(NOW).toISOString(), message: 'codex-cli failed to start or hit its limit recently. The helper is started on it anyway, as asked.' },
      }),
      personaPinned: decision({ mode: 'auto', requested: field('auto', null, null, 'hard'), resolved: field('claude-code', 'opus', null, 'hard'),
        source: { provider: 'persona', model: 'persona', effort: 'cli_default' }, reason: 'persona_pinned' }),
    };
    const autoSettings: Record<string, unknown> = {};
    for (const [name, routing] of Object.entries(autoDecisions)) {
      docs.routing = routing;
      autoSettings[name] = (await exchange('GET', '/api/v1/mobile/agents/durable_docs/settings')).response.body.routing;
    }
    docs.routing = autoDecisions.lowerLoad;
    const autoRow = frames(await connect()).find((f) => f.type === 'snapshot').payload.agents.proj_app.find((a: { id: string }) => a.id === 'durable_docs').routing;
    expect(autoRow).toEqual({ mode: 'auto', difficulty: 'hard', provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', reason: 'lower_load' });
    delete docs.routing;
    // A held start that names Auto, and what refusing it looks like: definite, like no_valid_mapping.
    W.helperStart = 'no_candidate';
    const heldAuto = helperStart({ cli: 'auto', difficulty: 'hard' });
    const heldRow = frames(await connect()).find((f) => f.type === 'snapshot').payload.helperRequests.find((r: { requestId: string }) => r.requestId === heldAuto);
    expect(heldRow.requestedRouting).toEqual({ provider: 'auto', model: null, effort: null, difficulty: 'hard' });
    const noProvider = await command('no_candidate', { type: 'helper.approve', requestId: heldAuto });
    expect(noProvider).toMatchObject({ status: 409, body: { status: 'rejected', error: { code: 'no_candidate' } } });
    // A start that names a provider looking unwell: it says so, as of when it was known, and never blocks.
    _resetStartRequestsForTesting({ keepListeners: true });
    const startWarning: HelperStartWarning = { code: 'quota_near_limit', asOf: new Date(NOW - 60_000).toISOString(), message: 'codex-cli is close to its plan limit. The helper is started on it anyway, as asked.' };
    const warnedHeld = helperStart({ cli: 'codex-cli', model: 'gpt-6.1-sol' }, startWarning);
    const warnedRow = frames(await connect()).find((f) => f.type === 'snapshot').payload.helperRequests.find((r: { requestId: string }) => r.requestId === warnedHeld);
    expect(warnedRow.startWarning).toEqual(startWarning);
    W.helperStart = 'warned';
    const warnedApproval = await command('accepted start, with a warning', { type: 'helper.approve', requestId: warnedHeld });
    expect(warnedApproval.body.result.warning).toMatchObject({ code: 'quota_near_limit', asOf: new Date(NOW).toISOString() });
    W.helperStart = 'auto_off';
    await command('auto_off', { type: 'helper.approve', requestId: helperStart({ cli: 'auto', difficulty: 'hard' }) });
    W.helperStart = 'approve';
    fixtures.set('helper-routing-auto.json', { direction: 'desktop-to-phone', field: 'auto', cases: autoCases, heldStart: heldRow, heldStartWithWarning: warnedRow, snapshotRow: autoRow, settingsRouting: autoSettings });

    const copilotRevision = (await exchange('GET', ROUTE)).response.body.revision;
    const copilotOff = await command('accepted Copilot Auto opt-out', write({ revision: copilotRevision, copilotAuto: false }), { commandId: 'cmd_copilot_auto_off' });
    expect(copilotOff.body.result.copilotAuto).toBe(false);
    expect(copilotOff.body.result.auto.effective).toBe(false);
    await command('invalid_helper_routing (Copilot opt-out is app-wide)', {
      type: 'helperRouting.update', scope: 'project', projectId: 'proj_app', revision: copilotOff.body.result.revision, copilotAuto: true,
    }, { commandId: 'cmd_copilot_auto_project' });
    const copilotOn = await command('accepted Copilot Auto opt-in', write({ revision: copilotOff.body.result.revision, copilotAuto: true }), { commandId: 'cmd_copilot_auto_on' });
    expect(copilotOn.body.result.copilotAuto).toBe(true);
    expect(copilotOn.body.result.auto.effective).toBe(false);

    W.providers = {};
    vi.mocked(Date.now).mockRestore();
  });

  it('an opened delivery chip reports expiry after cleanup on desktop and mobile', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-chip-'));
    const getPath = vi.spyOn(app, 'getPath').mockReturnValue(root);
    const desktop = await vi.importActual<typeof import('./agent-runtime/chat-files')>('./agent-runtime/chat-files');
    desktop.setChatFileExpiryCheck(isExpiredMessageFile);
    try {
      const file = await storeMessageFile('retained delivery');
      expect(await desktop.readChatFilePreview('durable_chat', file)).toMatchObject({ text: 'retained delivery' });
      await cleanupMessageFiles(undefined, Date.now() + MESSAGE_FILE_RETENTION_MS + 1000);
      await expect(desktop.readChatFilePreview('durable_chat', file)).rejects.toMatchObject({
        code: 'expired', message: expect.stringContaining('30 days, subject to a 256 MiB delivery storage budget'),
      });
      const mobile = await exchange('GET', '/api/v1/mobile/agents/durable_chat/content?' + new URLSearchParams({ path: file }));
      expect(mobile.response).toEqual({ status: 404, body: { error: 'content_unavailable', code: 'expired' } });
    } finally {
      desktop.setChatFileExpiryCheck(() => false);
      getPath.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('chat stat metadata and shared detection rules (#4318)', async () => {
    fixtures.set('chat-file-detection.json', JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'chat-file-detection.json'), 'utf8')));
    const route = '/api/v1/mobile/agents/durable_chat/stat';
    const found = await exchange('GET', route + '?path=docs%2Fguide.md&path=docs%2Fold.md');
    expect(found.response).toMatchObject({ status: 200, body: { version: 1, paths: [
      { path: 'docs/guide.md', exists: true, kind: 'text' }, { path: 'docs/old.md', exists: false },
    ] } });
    expect(Object.keys(found.response.body.paths[0]).sort()).toEqual(['exists', 'kind', 'path']);
    const contentMissing = await exchange('GET', '/api/v1/mobile/agents/durable_chat/content?path=docs%2Fold.md');
    const contentRefused = await exchange('GET', '/api/v1/mobile/agents/durable_chat/content?path=%2F%2Fserver%2Fsecret');
    expect(contentMissing.response).toEqual({ status: 404, body: { error: 'content_unavailable', code: 'not_found' } });
    expect(contentRefused.response).toEqual({ status: 404, body: { error: 'content_unavailable' } });
    richContent.enabled = false;
    let disabled;
    try {
      disabled = await exchange('GET', route + '?path=docs%2Fguide.md');
      expect(disabled.response).toEqual({ status: 404, body: { error: 'content_unavailable' } });
    } finally { richContent.enabled = true; }
    fixtures.set('chat-stat.json', {
      found,
      refused: await exchange('GET', route + '?path=%2F%2Fserver%2Fsecret'),
      invalid: await exchange('GET', route),
      cap: await exchange('GET', route + '?' + Array.from({ length: 201 }, () => 'path=a.md').join('&')),
      agentNotFound: await exchange('GET', '/api/v1/mobile/agents/missing/stat?path=a.md'),
      contentMissing, contentRefused, disabled,
    });
  });

  it('chat links: a file, a folder and its listing, missing and refused (#3208)', async () => {
    const route = (href: string) => `/api/v1/mobile/agents/durable_chat/link?href=${encodeURIComponent(href)}`;
    const folder = await exchange('GET', route('docs/'));
    expect(folder.response.body).toMatchObject({ type: 'directory', truncated: false });
    expect(folder.response.body.entries.map((e: { name: string }) => e.name)).toEqual(['guide.md', 'images', 'latest.md', 'screenshot.png']);
    expect((await exchange('GET', route('docs'))).response).toEqual(folder.response);
    fixtures.set('chat-links.json', {
      note: 'href is the link as the agent wrote it, encoded once more for the query as encodeURIComponent does: a + is %2B (a bare + would be read as a space), a space %20. Resolved like desktop chat links: relative against the agent\'s worktree, absolute as is, percent-decoded, #heading dropped. A folder with or without its trailing slash answers the same. A listing is sorted by name and capped at capabilities.chatLinks.maxEntries, with truncated: true when cut. Symlinks are not followed.',
      file: await exchange('GET', route('docs/guide.md#setup')),
      image: await exchange('GET', route('docs/screenshot.png')),
      plusInName: await exchange('GET', route('docs/C++ notes.md')),
      directory: folder,
      directoryEncoded: await exchange('GET', route('Release%20Notes/')),
      missing: await exchange('GET', route('docs/old.md')),
      notAllowed: await exchange('GET', route('//fileserver/share/notes.md')),
      invalidQuery: await exchange('GET', '/api/v1/mobile/agents/durable_chat/link?href=a&href=b'),
      agentNotFound: await exchange('GET', `/api/v1/mobile/agents/missing/link?href=${encodeURIComponent('docs/')}`),
    });
  });

  it('reviewed and legacy pairing revocation', async () => {
    const fingerprint = 'mobile-fixture-identity', original = W.peers.get(fingerprint)!;
    try {
      const review = await exchange('GET', '/api/v1/mobile/pairing');
      expect(review.response.status).toBe(200);
      const body = { version: 1, review: review.response.body.review };
      const reviewed = await exchange('DELETE', '/api/v1/mobile/pairing', body);
      expect(reviewed.response).toMatchObject({ status: 200, body: { revoked: true, pairingMode: 'persistent' } });
      // Inert fixture restoration: a fresh request is authenticated again, but
      // the already consumed v1 handle must never authorize another effect.
      W.peers.set(fingerprint, original);
      const replay = await exchange('DELETE', '/api/v1/mobile/pairing', body);
      expect(replay.response).toMatchObject({ status: 409, body: { error: 'pairing_review_required' } });
      const persistent = await exchange('DELETE', '/api/v1/mobile/pairing');
      expect(persistent.response).toMatchObject({ status: 200, body: { revoked: true, pairingMode: 'persistent' } });
      fixtures.set('pairing-revoke.json', { review, reviewed, replay, persistent,
        note: 'Review handles are sensitive, single-use and expire after 60 seconds. A fresh GET is required before an explicit v1 retry. A new legacy bodyless request captures current pairing anew and has no durable replay identity. No extra human confirmation is required.' });
    } finally { W.peers.set(fingerprint, original); }
  });

  it('context choices: each kind, current and pending, resets and the Dispatcher (#2660)', async () => {
    const shared = await import('../../shared/context-window');
    const settingsOf = async (id: string) => (await exchange('GET', `/api/v1/mobile/agents/${id}/settings`));
    const sleepy = W.durables[APP].find((d) => d.id === 'durable_sleepy')!;
    const live = W.durables[APP].find((d) => d.id === 'durable_chat')!;
    sleepy.orchestrator = 'claude-code';
    sleepy.model = 'opus';
    const astra = { slug: 'gpt-6-astra', contextWindow: 272000, maxContextWindow: 872000, effectivePercent: 95 };
    const tiered = { id: 'm', hasLongContext: true, standardTokens: 200000, longTokens: 900000, standardInputPrice: 1, longInputPrice: 2 };
    const cases: Record<string, unknown> = {};
    const kinds: Array<[string, unknown]> = [
      ['working_window', shared.claudeContextWindowOptions('opus')],
      ['context_window', shared.codexContextWindowOptions(astra)],
      ['tier', shared.copilotContextWindowOptions('m', [tiered])],
      ['unsupported', shared.codexContextWindowOptions({ ...astra, maxContextWindow: 272000 })],
      ['pick_model', shared.copilotContextWindowOptions('auto', [tiered])],
      ['unavailable', shared.copilotContextWindowOptions('m', null)],
    ];
    for (const [name, options] of kinds) {
      W.contextOptions = options as Record<string, unknown>;
      const res = await settingsOf('durable_sleepy');
      cases[name] = res.response.body.settings.contextWindow;
    }
    expect(cases.working_window).toMatchObject({ kind: 'working_window', configurable: true, editable: 'sleeping', value: null, applies: ['launch', 'resume'], state: null });
    expect(cases.unsupported).toMatchObject({ kind: null, configurable: false, editable: 'never', state: 'unsupported', choices: [] });

    // A saved choice the catalog can't confirm: still saved, not applied, not in choices.
    sleepy.contextWindow = 'long_context';
    cases.unavailableWithSavedChoice = (await settingsOf('durable_sleepy')).response.body.settings.contextWindow;
    delete sleepy.contextWindow;
    W.contextOptions = null;

    // Current and pending: the running session as reported, and the next start's choice.
    live.contextWindow = '500000';
    const running = (await settingsOf('durable_chat')).response.body;
    const chat = (await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat')).response.body;
    expect(running.settings.contextWindow).toMatchObject({ value: '500000', editable: 'sleeping' });
    expect(running.sleeping).toBe(false);
    expect(chat.chatControls.context).toEqual({ effectiveTokens: 300000, compactAtTokens: 267000, reservedTokens: 33000, note: shared.CLAUDE_WORKING_WINDOW_NOTE });
    const currentAndPending = { pending: running.settings.contextWindow, current: chat.chatControls.context };
    delete live.contextWindow;

    await command('accepted contextWindow', { type: 'agent.update', agentId: 'durable_sleepy', contextWindow: '500000' });
    expect(sleepy.contextWindow).toBe('500000');
    await command('accepted contextWindow null reset', { type: 'agent.update', agentId: 'durable_sleepy', contextWindow: null });
    expect(sleepy).not.toHaveProperty('contextWindow');
    await command('invalid_context_window', { type: 'agent.update', agentId: 'durable_sleepy', contextWindow: '123' });
    await command('agent_running (contextWindow)', { type: 'agent.update', agentId: 'durable_chat', contextWindow: '500000' });

    sleepy.contextWindow = '500000';
    W.contextOptions = shared.claudeContextWindowOptions('claude-haiku-4-5') as unknown as Record<string, unknown>;
    const reset = await command('accepted model change resets contextWindow', { type: 'agent.update', agentId: 'durable_sleepy', model: 'sonnet' });
    expect(reset.body.result.contextWindowReset).toEqual({ previous: '500000', reason: '500000 isn\'t one this model offers.' });
    expect(reset.body.result.settings.contextWindow).toMatchObject({ value: null, notice: '500000 isn\'t one this model offers.' });
    delete sleepy.contextWindowNotice;
    W.contextOptions = null;

    // The Dispatcher: changes at any time, for the next start, and nothing else unlocks.
    const wasOn = W.dispatcher.enabled;
    W.dispatcher.enabled = true;
    const dispatcherAgent = W.durables[DISPATCHER_PATH][0];
    const wasCli = dispatcherAgent.orchestrator; const wasModel = dispatcherAgent.model;
    dispatcherAgent.orchestrator = 'claude-code'; dispatcherAgent.model = 'opus';
    cases.dispatcher = (await settingsOf('durable_dispatcher')).response.body.settings.contextWindow;
    expect(cases.dispatcher).toMatchObject({ editable: 'always', applies: ['launch', 'resume'] });
    await command('accepted contextWindow (Dispatcher)', { type: 'agent.update', agentId: 'durable_dispatcher', contextWindow: '300000' });
    await command('accepted contextWindow null reset (Dispatcher)', { type: 'agent.update', agentId: 'durable_dispatcher', contextWindow: null });
    await command('invalid_context_window (Dispatcher)', { type: 'agent.update', agentId: 'durable_dispatcher', contextWindow: '123' });
    const locked = await command('dispatcher_locked (name, with contextWindow)', { type: 'agent.update', agentId: 'durable_dispatcher', contextWindow: '300000', name: 'Boss' });
    expect(locked.status).toBe(409);
    Object.assign(dispatcherAgent, { orchestrator: wasCli, model: wasModel });
    W.dispatcher.enabled = wasOn;

    fixtures.set('agent-settings-context-window.json', {
      direction: 'desktop-to-phone',
      field: 'settings.contextWindow',
      cases,
      currentAndPending,
      // The existing chat `notice` event, sent when a start doesn't use the saved choice.
      notAppliedNotice: envelope(1, 'notice', { level: 'warn', code: 'context_window_not_applied', message: 'Started without the saved context choice, and cleared it. 500000 isn\'t one this model offers.' }),
    });
  });

  it('icon refs: the snapshot forms, changes, removals and the routes', async () => {
    const saved = W.durables[DISPATCHER_PATH][0];
    W.durables[DISPATCHER_PATH][0] = { ...saved, icon: 'durable_dispatcher.png' };
    W.dispatcher = { enabled: true, running: false };
    const refsSocket = () => connect('mtls', { iconRefs: true });
    const firstSnapshot = async () => frames(await refsSocket()).find((f) => f.type === 'snapshot').payload;
    const SHA = /^[0-9a-f]{64}$/;

    const legacy = await connect('mtls');
    const refs = await refsSocket();
    const snapshot = frames(refs).find((f) => f.type === 'snapshot').payload;
    expect(snapshot.agentIcons).toEqual({});
    expect(snapshot.projectIcons).toEqual({});
    expect(snapshot.iconRefs.agents.durable_chat.version).toMatch(SHA);
    expect(snapshot.iconRefs.projects.proj_app.type).toBe('image/png');
    // The Dispatcher has a ref, though it isn't in the snapshot's own `agents` map.
    expect(snapshot.iconRefs.agents.durable_dispatcher.version).toMatch(SHA);
    expect(Object.values(snapshot.agents).flat().some((a: any) => a.id === 'durable_dispatcher')).toBe(false);
    expect(JSON.stringify(snapshot.iconRefs)).not.toContain('base64');
    const legacySnapshot = frames(legacy).find((f) => f.type === 'snapshot').payload;
    expect(legacySnapshot).not.toHaveProperty('iconRefs');
    fixtures.set('snapshot-icon-refs.json', {
      direction: 'desktop-to-phone', connect: '/ws?iconRefs=1&client=mobile',
      note: 'Send both params on every connection, including reconnects. client=mobile also leaves out the desktop-only fields canvasState, appCanvasState and terminalColors; it grants nothing. agentIcons and projectIcons are empty for an opted-in socket; ignore them. The Dispatcher is in iconRefs.agents, though not in the snapshot\'s agents map. A quick agent never has an entry.',
      value: { agentIcons: snapshot.agentIcons, projectIcons: snapshot.projectIcons, iconRefs: snapshot.iconRefs },
    });

    // A socket of each form, on one refresh.
    legacy.send.mockClear();
    refs.send.mockClear();
    annexServer.broadcastSnapshotRefresh();
    await eventually(() => {
      expect(frames(legacy).some((f) => f.type === 'snapshot')).toBe(true);
      expect(frames(refs).some((f) => f.type === 'snapshot')).toBe(true);
    });
    const mixed = { legacy: frames(legacy).find((f) => f.type === 'snapshot').payload, refs: frames(refs).find((f) => f.type === 'snapshot').payload };
    expect(mixed.legacy).not.toHaveProperty('iconRefs');
    expect(Object.keys(mixed.legacy.agentIcons).length).toBeGreaterThan(0);
    expect(mixed.refs.agentIcons).toEqual({});
    expect(mixed.refs.iconRefs.agents.durable_chat).toBeDefined();

    // The image changes, then goes.
    const chat = W.durables[APP].findIndex((d) => d.id === 'durable_chat');
    const original = W.durables[APP][chat];
    W.durables[APP][chat] = { ...original, icon: 'durable_chat.changed.png' };
    const changed = (await firstSnapshot()).iconRefs;
    expect(changed.agents.durable_chat.version).not.toBe(snapshot.iconRefs.agents.durable_chat.version);
    W.durables[APP][chat] = { ...original, icon: undefined };
    const removed = (await firstSnapshot()).iconRefs;
    expect(removed.agents.durable_chat).toBeUndefined();
    fixtures.set('snapshot-icon-refs-changed.json', {
      direction: 'desktop-to-phone',
      note: 'A present map is complete: replace it. A different version means fetch. No entry in a present map means removal, so drop the cached image.',
      before: snapshot.iconRefs.agents.durable_chat, changed: changed.agents.durable_chat, removed: removed.agents.durable_chat ?? null,
    });

    // The routes, for the same image the snapshot fixture describes.
    W.durables[APP][chat] = original;
    const { version, bytes } = (await firstSnapshot()).iconRefs.agents.durable_chat;
    expect(version).toBe(snapshot.iconRefs.agents.durable_chat.version);
    const served = await (await import('./icon-images')).readIconImage(`|${original.icon}`) as { dataUrl: string };
    const imageBase64 = served.dataUrl.slice(served.dataUrl.indexOf(',') + 1);
    expect(crypto.createHash('sha256').update(Buffer.from(imageBase64, 'base64')).digest('hex')).toBe(version);
    expect(Buffer.from(imageBase64, 'base64').length).toBe(bytes);
    const route = '/api/v1/icons/agent/durable_chat';
    const asFixture = async (path: string, headers?: Record<string, string>) => {
      const res = await send('GET', path, undefined, { headers });
      return { request: { path, ...(headers && { headers }) }, response: { status: res.status, headers: pickIconHeaders(res.headers ?? {}) } };
    };
    const current = await asFixture(`${route}?v=${version}`);
    const notModified = await asFixture(`${route}?v=${version}`, { 'If-None-Match': `"${version}"` });
    const stale = await asFixture(`${route}?v=${'0'.repeat(64)}`, { 'If-None-Match': `"${'0'.repeat(64)}"` });
    const noVersion = await asFixture(route);
    W.durables[APP][chat] = { ...original, icon: undefined };
    const missing = await send('GET', route);
    W.durables[APP][chat] = original;
    // Can't be read just now: not a removal, so no refs at all and a route that says to come back.
    W.iconsUnavailable = true;
    const unknown = await firstSnapshot();
    const unavailable = await send('GET', route);
    W.iconsUnavailable = false;
    expect(unknown).not.toHaveProperty('iconRefs');
    expect(unknown).not.toHaveProperty('snapshotTruncated');
    expect(unavailable.status).toBe(503);
    expect(current.response.status).toBe(200);
    expect(current.response.headers.etag).toBe(`"${version}"`);
    expect(current.response.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(Number(current.response.headers['content-length'])).toBe(bytes);
    expect(notModified.response.status).toBe(304);
    expect(notModified.response.headers.etag).toBe(`"${version}"`);
    expect(stale.response.status).toBe(200);
    expect(stale.response.headers['cache-control']).toBe('private, no-cache');
    expect(noVersion.response.headers['cache-control']).toBe('private, max-age=3600');
    expect(missing.status).toBe(404);
    fixtures.set('icon-route.json', {
      note: 'Check the body: its SHA-256 equals the ETag, its byte count, and its Content-Type and decoded type and size. If the ETag differs from the current snapshot\'s version it is stale: keep what you draw and do not refetch until a new snapshot changes the version.',
      imageBase64, version,
      current, notModified, stale, noVersion,
      missing: { request: { path: route }, response: { status: missing.status, body: missing.body } },
      unavailable: { request: { path: route }, response: { status: unavailable.status, body: unavailable.body } },
    });

    // Refs left out of a frame over its limit, from the real server.
    const projects = W.projects;
    W.projects = projects.map((p, i) => (i === 0 ? { ...p, displayName: 'n'.repeat(9 * 1024 * 1024) } : p));
    const truncated = await firstSnapshot();
    W.projects = projects;
    expect(truncated).not.toHaveProperty('iconRefs');
    expect(truncated.snapshotTruncated.omitted).toContain('iconRefs');
    expect(truncated.agentIcons).toEqual({});

    const entry = { version, type: 'image/png', bytes, width: 1, height: 1 };
    const stored = { agents: { a1: entry, a2: entry }, projects: { p1: entry } };
    fixtures.set('icon-refs-cases.json', {
      note: 'What a client does with each. Stored is what it held before. Unknown keeps what it has. All of these are hand written from the contract, apart from the omitted case, whose shape comes from the real server.',
      stored,
      snapshots: [
        { name: 'complete', iconRefs: stored, expect: 'replace both maps' },
        { name: 'one removed', iconRefs: { agents: { a1: entry }, projects: { p1: entry } }, expect: 'a2 removed: drop its image' },
        { name: 'all removed', iconRefs: { agents: {}, projects: {} }, expect: 'every image removed' },
        { name: 'unmarked absence', expect: 'unknown: keep all' },
        { name: 'marked absence', snapshotTruncated: { version: 1, reason: 'frame_limit', omitted: truncated.snapshotTruncated.omitted, bytes: 9437184 }, agentIcons: {}, projectIcons: {}, expect: 'unknown: keep all, and ignore the empty legacy maps' },
        { name: 'one sub-map missing', iconRefs: { agents: { a1: entry } }, expect: 'agents replaced, projects unknown: keep them' },
        { name: 'null', iconRefs: null, expect: 'unknown: keep all' },
        { name: 'null sub-map', iconRefs: { agents: null, projects: { p1: entry } }, expect: 'agents unknown, projects replaced' },
        { name: 'partial entry', iconRefs: { agents: { a1: { version } }, projects: {} }, expect: 'a1 has no valid ref: draw initials, and do not fetch' },
      ],
      responses: [
        { name: 'current', status: 200, etag: `"${version}"`, contentType: 'image/png', bodyBytes: bytes, expect: 'show' },
        { name: 'not modified', status: 304, etag: `"${version}"`, expect: 'show the cached image' },
        { name: 'stale', status: 200, etag: `"${'0'.repeat(64)}"`, contentType: 'image/png', expect: 'keep what is drawn, no refetch until the version changes' },
        { name: 'in flight, then removed', status: 200, etag: `"${version}"`, contentType: 'image/png', currentVersion: null, expect: 'discard: it has no entry now' },
        { name: 'in flight, then changed', status: 200, etag: `"${version}"`, contentType: 'image/png', currentVersion: '0'.repeat(64), expect: 'discard, and fetch the new version' },
        { name: 'missing', status: 404, expect: 'initials, no retry for this version' },
        { name: 'type mismatch', status: 200, etag: `"${version}"`, contentType: 'image/jpeg', expect: 'bad image: initials' },
        { name: 'byte mismatch', status: 200, etag: `"${version}"`, contentType: 'image/png', bodyBytes: bytes + 1, expect: 'bad image: initials' },
        { name: 'dimension mismatch', status: 200, etag: `"${version}"`, contentType: 'image/png', decodedWidth: 512, decodedHeight: 512, expect: 'bad image: initials' },
        { name: 'hash mismatch', status: 200, etag: `"${version}"`, contentType: 'image/png', bodySha256: '1'.repeat(64), expect: 'bad image: initials' },
      ],
    });

    // Real images through the real code, one of each type a phone can be sent.
    const { readIconImage } = await vi.importActual<typeof import('./icon-images')>('./icon-images');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-icon-samples-'));
    const samples = {
      'image/png': VALID_PNG_BASE64,
      'image/jpeg': '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==',
      'image/gif': 'R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=',
      'image/webp': 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
    };
    const images = [];
    for (const [type, base64] of Object.entries(samples)) {
      const file = path.join(dir, `sample-${images.length}`);
      fs.writeFileSync(file, Buffer.from(base64, 'base64'));
      const image = (await readIconImage(file))!;
      expect(image.type).toBe(type);
      expect(image.version).toMatch(SHA);
      expect(image.version).toBe(crypto.createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex'));
      images.push({ base64, type: image.type, version: image.version, etag: `"${image.version}"`, bytes: image.bytes, width: image.width, height: image.height });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fixtures.set('icon-images.json', { note: 'One real image of each type, as the real code describes it.', images });

    W.durables[DISPATCHER_PATH][0] = saved;
    W.dispatcher = { enabled: false, running: false };
  });

  afterAll(() => {
    if (W.iconDir) fs.rmSync(W.iconDir, { recursive: true, force: true });
  });

  it('frames over the limit: a canvas marker, and the last resort', async () => {
    const ws = await connect();
    ws.send.mockClear();
    annexServer.broadcastCanvasStateToClients('proj_app', { canvasId: 'canvas_1', views: 'v'.repeat(9 * 1024 * 1024) });
    annexServer.broadcastAppCanvasStateToClients({ canvasId: 'canvas_1', views: 'v'.repeat(9 * 1024 * 1024) });
    const [projectMarker, appMarker] = frames(ws).filter((f) => f.type === 'canvas:state');
    expect(projectMarker.payload).not.toHaveProperty('state');
    publishChatEvent({ v: 2, type: 'agent_message', agentId: 'durable_chat', sessionId: 'session_fixture', seq: 98, ts: NOW, data: { messageId: 'amsg_large', text: 't'.repeat(9 * 1024 * 1024) } } as never);
    const omitted = frames(ws).find((f) => f.type === 'frame:omitted');
    expect(omitted.seq).toEqual(expect.any(Number));
    fixtures.set('frames-over-limit.json', {
      direction: 'desktop-to-phone',
      note: 'canvas:state with no state: ignore it, or fetch through snapshotTruncation.canvasPaths. frame:omitted: advance your cursor. It only stands in for agent text, never an approval, question, queue change or status.',
      canvasMarker: projectMarker, appCanvasMarker: appMarker, omitted: { ...omitted, seq: '<the seq the event would have had>' },
    });
  });

  it('large tool output: a preview, live and on replay', async () => {
    const ws = await connect();
    ws.send.mockClear();
    publishChatEvent({ v: 1, type: 'tool_call_update', agentId: 'durable_chat', sessionId: 'session_fixture', seq: 99, ts: NOW, data: {
      toolCallId: 'call_large', status: 'completed', durationMs: 1200, contentMode: 'append',
      content: [{ type: 'terminal', command: 'cat big.log', output: `first line\n${'x'.repeat(40)}\n`.repeat(1).concat(`${'filler line\n'.repeat(200_000)}last line\n`), exitCode: 0 }],
      rawOutput: { stdout: 'y'.repeat(2 * 1024 * 1024) },
    } } as never);
    const frame = frames(ws).find((f) => f.type === 'chat:event');
    expect(frame.payload.event.data).toMatchObject({ toolCallId: 'call_large', status: 'completed', contentMode: 'replace' });
    expect(frame.payload.event.data).not.toHaveProperty('rawOutput');
    // The middle of a filler log, so the file stays readable. It's still the shape on the wire.
    const output = frame.payload.event.data.content[0].output as string;
    const note = output.match(/\[Clubhouse: .*\]/)![0];
    fixtures.set('chat-event-tool-output-preview.json', {
      direction: 'desktop-to-phone',
      note: 'Over 1 MiB. The filler in output and originalBytes are shortened here; the note between the start and end is what a phone draws.',
      frame: { ...frame, seq: 1000, payload: { ...frame.payload, event: { ...frame.payload.event, data: {
        ...frame.payload.event.data,
        truncated: { originalBytes: 4577777 },
        content: [{ ...frame.payload.event.data.content[0], output: `first line\n\n${note.replace(/\d+ bytes/, '4000000 bytes')}\nlast line\n` }],
      } } } },
    });
  });


  it('large permission requests: preview, refused approve, deny', async () => {
    const big = { ...LIVE_TRANSCRIPT.find((e) => e.type === 'permission_request')! };
    const large = { ...big, data: { ...(big as any).data, title: 'Write big.ts', description: 'big.ts', toolName: 'Write', rawInput: { file_path: '/work/app/big.ts', content: 'c'.repeat(300 * 1024) } } };
    registerChatRuntime(chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, [...LIVE_TRANSCRIPT.filter((e) => e !== big), large as never], true) as never);
    const chat = { agentId: 'durable_chat', sessionId: 'sess_live' };

    const snapshot = await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat');
    const [pending] = (snapshot.response.body as { pendingPermissions: any[] }).pendingPermissions;
    expect(pending.data.description.startsWith('Incomplete input:')).toBe(true);
    expect(pending.data.content[0].text.startsWith('Incomplete input:')).toBe(true);

    const approve = await send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'cmd_incomplete_allow', type: 'chat.permission', ...chat, requestId: 'perm_1', optionId: 'allow' });
    expect(approve.status).toBe(409);
    expect(approve.body).toMatchObject({ status: 'rejected', error: { code: 'incomplete_representation' } });
    const deny = await send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'cmd_incomplete_deny', type: 'chat.permission', ...chat, requestId: 'perm_1', optionId: PERMISSION_OPTIONS.find((o) => o.kind.startsWith('reject'))!.optionId });
    expect(deny.status).toBe(200);

    const preview = pending.data.content[0].text as string;
    const ws = await connect();
    ws.send.mockClear();
    publishChatEvent(envelope(101, 'tool_call', { toolCallId: 'call_write', kind: 'edit', title: 'Write big.ts', status: 'pending', toolName: 'Write',
      locations: [{ path: '/work/app/big.ts', line: 1 }],
      rawInput: { file_path: '/work/app/big.ts', content: 'c'.repeat(300 * 1024) } }) as never);
    const toolCall = frames(ws).find((f) => f.type === 'chat:event');
    expect(toolCall.payload.event.data.rawInput).toEqual({ file_path: '/work/app/big.ts' });
    expect(toolCall.payload.event.data.locations).toEqual([{ path: '/work/app/big.ts', line: 1 }]);
    expect(toolCall.payload.event.data.content[0].text).toMatch(/this is a preview/);
    fixtures.set('chat-event-tool-call-preview.json', {
      direction: 'desktop-to-phone',
      note: 'A tool_call over 256 KiB keeps its id, title, kind, status and locations. rawInput has only small plain fields. 147 ignores truncated, so content leads with a note, which it shows when the card is opened. originalBytes is pinned here.',
      frame: { ...toolCall, seq: 1000, payload: { ...toolCall.payload, event: { ...toolCall.payload.event, data: { ...toolCall.payload.event.data, truncated: { originalBytes: 307400 } } } } },
    });

    fixtures.set('chat-permission-incomplete.json', {
      note: 'Over 256 KiB. The middle of the preview is shortened here. The warning leads description and content; approve is refused and deny works.',
      pendingPermission: { ...pending, data: { ...pending.data, truncated: { originalBytes: 307543 }, content: [{ type: 'text', text: `${preview.slice(0, preview.indexOf('\n\n'))}\n\n{\n  "file_path": "/work/app/big.ts",\n  "content": "ccc…"\n}` }] } },
      approve: { request: { type: 'chat.permission', requestId: 'perm_1', optionId: 'allow' }, response: { status: approve.status, body: { ...approve.body, epoch: '<epoch>', commandId: '<commandId>' } } },
      deny: { status: deny.status, body: { ...deny.body, epoch: '<epoch>', commandId: '<commandId>' } },
    });
    registerChatRuntime(chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, LIVE_TRANSCRIPT, true) as never);
  });


  it('refuses approve through a real command when the options have changed since the phone was sent them', async () => {
    const chat = { agentId: 'durable_chat', sessionId: 'sess_live' };
    const runtime = chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, LIVE_TRANSCRIPT, true);
    const allow = PERMISSION_OPTIONS.find((o) => o.kind.startsWith('allow'))!;
    const deny = PERMISSION_OPTIONS.find((o) => o.kind.startsWith('reject'))!;
    registerChatRuntime({
      ...runtime,
      getPendingPermissionOptions: (id: string) => (id === 'perm_1' ? [...PERMISSION_OPTIONS, { optionId: 'added', kind: 'allow_always', label: 'Allow everything' }] : undefined),
    } as never);

    const approve = await send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'cmd_changed_allow', type: 'chat.permission', ...chat, requestId: 'perm_1', optionId: allow.optionId });
    expect(approve.status).toBe(409);
    expect(approve.body).toMatchObject({ status: 'rejected', error: { code: 'incomplete_representation' } });

    const denied = await send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'cmd_changed_deny', type: 'chat.permission', ...chat, requestId: 'perm_1', optionId: deny.optionId });
    expect(denied.status).toBe(200);
    registerChatRuntime(runtime as never);
  });


  it('does not offer a deny a request does not have', async () => {
    const chat = { agentId: 'durable_chat', sessionId: 'sess_live' };
    const big = LIVE_TRANSCRIPT.find((e) => e.type === 'permission_request')! as any;
    const allowOnly = PERMISSION_OPTIONS.filter((o) => o.kind.startsWith('allow'));
    const large = { ...big, data: { ...big.data, requestId: 'perm_1', options: allowOnly, rawInput: { content: 'c'.repeat(300 * 1024) } } };
    const runtime = chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, [...LIVE_TRANSCRIPT.filter((e) => e !== big), large as never], true);
    registerChatRuntime({ ...runtime, getPendingPermissionOptions: () => allowOnly } as never);

    const snapshot = await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat');
    const [pending] = (snapshot.response.body as { pendingPermissions: any[] }).pendingPermissions;
    expect(pending.data.description).not.toMatch(/deny/i);
    const approve = await send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: 'cmd_no_deny_allow', type: 'chat.permission', ...chat, requestId: 'perm_1', optionId: allowOnly[0].optionId });
    expect(approve.status).toBe(409);
    expect(approve.body.error.message).toBe('This request is too large to review here. Review it on the desktop.');
    registerChatRuntime(chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, LIVE_TRANSCRIPT, true) as never);
  });


  it('the whole of an event: fetch a large permission request, then approve it with reviewedDigest (#2731)', async () => {
    const big = LIVE_TRANSCRIPT.find((e) => e.type === 'permission_request')! as any;
    const large = { ...big, data: { ...big.data, title: 'Write big.ts', description: 'big.ts', toolName: 'Write', rawInput: { file_path: '/work/app/big.ts', content: 'c'.repeat(300 * 1024) } } };
    registerChatRuntime(chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, [...LIVE_TRANSCRIPT.filter((e) => e !== big), large], true) as never);
    const chat = { agentId: 'durable_chat', sessionId: 'sess_live' };
    const approve = (commandId: string, reviewedDigest?: string) => send('POST', '/api/v1/mobile/commands',
      { version: 1, epoch, commandId, type: 'chat.permission', ...chat, requestId: 'perm_1', optionId: 'allow', ...(reviewedDigest && { reviewedDigest }) });
    const path = `/api/v1/mobile/agents/durable_chat/chat/events/${big.seq}?sessionId=sess_live`;
    try {
      const before = await approve('cmd_full_before');
      expect(before.status).toBe(409);
      expect(before.body.error.code).toBe('incomplete_representation');

      const full = await exchange('GET', path);
      expect(full.response.status).toBe(200);
      const body = full.response.body as { digest: string; event: any };
      expect(body.event.data.rawInput).toEqual(large.data.rawInput);
      expect(body.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

      const wrong = await approve('cmd_full_wrong', `sha256:${'0'.repeat(64)}`);
      expect(wrong.status).toBe(409);
      const after = await approve('cmd_full_after', body.digest);
      expect(after.status).toBe(200);
      expect(after.body).toMatchObject({ status: 'completed', result: { answered: true, requestId: 'perm_1' } });

      const missingSession = await exchange('GET', `/api/v1/mobile/agents/durable_chat/chat/events/${big.seq}`);
      expect(missingSession.response).toMatchObject({ status: 400, body: { error: 'invalid_query' } });
      const missingEvent = await exchange('GET', '/api/v1/mobile/agents/durable_chat/chat/events/9999?sessionId=sess_live');
      expect(missingEvent.response).toMatchObject({ status: 404, body: { error: 'event_not_found' } });
      const missingAgent = await exchange('GET', '/api/v1/mobile/agents/missing/chat/events/1?sessionId=sess_live');
      expect(missingAgent.response).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });

      const receipt = (reply: Reply) => ({ status: reply.status, body: { ...reply.body, epoch: '<epoch>', commandId: '<commandId>' } });
      fixtures.set('chat-full-event.json', {
        note: 'capabilities.fullEvents. Fetch an event that came with truncated, whole, over pinned mTLS. rawInput.content is shortened here; digest is of the original. For a permission_request, send that digest back as reviewedDigest. It counts only for the device that fetched it, since the desktop started and since pairing, while the request and its options are unchanged. Not shown: 413 event_too_large {bytes, maximumBytes} over 32 MiB, and 403 client_certificate_required or authorization_revoked.',
        fetch: { request: full.request, response: { status: full.response.status, body: { ...body, event: { ...body.event, data: { ...body.event.data, rawInput: { ...body.event.data.rawInput, content: 'ccc…' } } } } } },
        approveBeforeFetch: { request: { type: 'chat.permission', requestId: 'perm_1', optionId: 'allow' }, response: receipt(before) },
        approveWithOtherDigest: { request: { type: 'chat.permission', requestId: 'perm_1', optionId: 'allow', reviewedDigest: `sha256:${'0'.repeat(64)}` }, response: receipt(wrong) },
        approveWithDigest: { request: { type: 'chat.permission', requestId: 'perm_1', optionId: 'allow', reviewedDigest: body.digest }, response: receipt(after) },
        errors: { missingSessionId: missingSession, eventNotFound: missingEvent, agentNotFound: missingAgent },
      });
    } finally {
      registerChatRuntime(chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, LIVE_TRANSCRIPT, true) as never);
    }
  });


  it('chat pages: bounded on bytes, and pending all or nothing', async () => {
    const chat = (agentEvents: ChatEvent[]) => registerChatRuntime(chatRuntime('durable_chat', 'sess_live', CHAT_CAPS, agentEvents, true) as never);
    const route = '/api/v1/mobile/agents/durable_chat/chat';
    const options = [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }, { optionId: 'deny', kind: 'reject_once', label: 'Deny' }];
    const permission = (i: number, input = 300 * 1024) => envelope(100 + i, 'permission_request', { requestId: `perm_big_${i}`, title: `Write file ${i}`, toolName: 'Write', options, rawInput: { file_path: `/work/${i}`, content: 'c'.repeat(input) } });
    const shorten = (body: any) => ({ ...body, chatControls: '<omitted>', capabilities: '<omitted>', slashCommands: '<omitted>', events: `<${body.events.length} events>`, epoch: '<epoch>', pendingPermissions: body.pendingPermissions.slice(0, 2) });

    // The tail runs out of room before it runs out of events.
    const large = Array.from({ length: 30 }, (_, i) => envelope(200 + i, 'notice', { level: 'info', message: 'n'.repeat(512 * 1024) }));
    chat(large);
    const byBytes = await send('GET', route);
    expect(byBytes.status).toBe(200);
    expect(byBytes.body.truncated).toBe(true);
    expect(byBytes.body.events.length).toBeLessThan(30);
    expect(byBytes.body.nextBeforeSeq).toBe(byBytes.body.events[0].seq);
    expect(Buffer.byteLength(JSON.stringify(byBytes.body))).toBeLessThanOrEqual(8 * 1024 * 1024);

    // Too many to preview: every row minimal, none missing.
    chat(Array.from({ length: 300 }, (_, i) => permission(i, 8 * 1024)));
    const minimal = await send('GET', route);
    expect(minimal.status).toBe(200);
    expect(minimal.body.pendingPermissions).toHaveLength(300);
    const [row] = minimal.body.pendingPermissions;
    expect(row.data.description.startsWith('Incomplete input:')).toBe(true);
    expect(row.data.options.map((o: { kind: string }) => o.kind)).toEqual(['reject_once']);
    expect(row.data).not.toHaveProperty('rawInput');
    expect(row.data).not.toHaveProperty('content');
    // The tail's copy is the same row.
    expect(minimal.body.events.find((e: any) => e.data.requestId === row.data.requestId).data).toEqual(row.data);

    // A question that can't fit: never shortened, so no page.
    const hugeQuestion = envelope(300, 'question', { requestId: 'q_big', questions: [{ id: 'which', prompt: 'q'.repeat(9 * 1024 * 1024), header: 'Big', options: [] }] });
    chat([hugeQuestion]);
    const noPage = await send('GET', route);
    expect(noPage.status).toBe(503);
    expect(noPage.body.error).toBe('pending_overflow');

    // The same question, now answered: history, so the gap is marked, with no text and nothing to answer.
    chat([hugeQuestion, envelope(301, 'question_resolved', { requestId: 'q_big', answers: {} })]);
    const omitted = await send('GET', route);
    expect(omitted.status).toBe(200);
    expect(omitted.body.pendingQuestions).toEqual([]);
    expect(omitted.body.nextBeforeSeq).toBe(301);
    const older = await send('GET', `${route}?beforeSeq=301`);
    expect(older.status).toBe(200);
    const stub = older.body.events.find((e: any) => e.seq === 300);
    expect(stub).toMatchObject({ type: 'notice', data: { code: 'event_omitted', omitted: { type: 'question' } } });

    // An old queued row the tail would never reach, while its id is still in the queue.
    chat([envelope(4, 'user_message', { messageId: 'msg_q', delivery: 'queued', content: [{ type: 'text', text: 'Then run the tests.' }] }), ...large]);
    const withQueued = await send('GET', route);
    expect(withQueued.body.queuedMessageIds).toContain('msg_q');
    expect(withQueued.body.events[0].data.messageId).toBe('msg_q');
    expect(withQueued.body.events[0].seq).toBe(4);
    expect(withQueued.body.nextBeforeSeq).toBe(withQueued.body.events[1].seq);

    // A queued row with little room beside a question: shortened, and still itself. With none, no page.
    const criticalRow = envelope(4, 'user_message', { messageId: 'msg_q', source: 'user', delivery: 'queued', content: Array.from({ length: 10 }, () => ({ type: 'text', text: 't'.repeat(300 * 1024) })) });
    const beside = (bytes: number) => envelope(9, 'question', { requestId: 'q_beside', questions: [{ id: 'which', prompt: 'q'.repeat(bytes), header: 'Big', options: [] }] });
    chat([criticalRow, beside(Math.floor(7.5 * 1024 * 1024))]);
    const shortened = await send('GET', route);
    expect(shortened.status).toBe(200);
    expect(shortened.body.pendingQuestions[0].data.questions[0].prompt).toHaveLength(Math.floor(7.5 * 1024 * 1024));
    expect(shortened.body.queuedMessageIds).toContain('msg_q');
    const [rowShown] = shortened.body.events;
    expect(rowShown).toMatchObject({ seq: 4, type: 'user_message', data: { messageId: 'msg_q', source: 'user', delivery: 'queued', truncated: { originalBytes: expect.any(Number) } } });
    expect(rowShown.data.content).toHaveLength(10);
    expect(Buffer.byteLength(JSON.stringify(shortened.body))).toBeLessThanOrEqual(8 * 1024 * 1024);
    chat([criticalRow, beside(8 * 1024 * 1024 - 8 * 1024)]);
    expect((await send('GET', route)).status).toBe(503);

    // An answered question stays answered beside an active one taking most of the page: a phone folds the resolution.
    const sevenPointEight = Math.floor(7.8 * 1024 * 1024);
    const askedLongAgo = envelope(3, 'question', { requestId: 'q_old', questions: [{ id: 'which', prompt: 'Which branch?', header: 'Branch', options: [] }] });
    const answered = envelope(40, 'question_resolved', { requestId: 'q_old', answers: { which: 'a'.repeat(400 * 1024) } });
    const askedNow = envelope(41, 'question', { requestId: 'q_now', questions: [{ id: 'which', prompt: 'q'.repeat(sevenPointEight), header: 'Big', options: [] }] });
    chat([askedLongAgo, answered, askedNow]);
    const stillAnswered = await send('GET', route);
    expect(stillAnswered.status).toBe(200);
    expect(stillAnswered.body.pendingQuestions.map((e: any) => e.data.requestId)).toEqual(['q_now']);
    const resolution = stillAnswered.body.events.find((e: any) => e.seq === 40);
    expect(resolution).toMatchObject({ type: 'question_resolved', data: { requestId: 'q_old', answers: {} } });
    expect(stillAnswered.body.events.some((e: any) => e.type === 'notice')).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(stillAnswered.body))).toBeLessThanOrEqual(8 * 1024 * 1024);

    // Others that change state, the same way: a smaller form of the same type, or no page.
    chat([envelope(40, 'permission_resolved', { requestId: 'perm_old', decision: 'deny', by: 'user', optionId: 'o'.repeat(400 * 1024) }), askedNow]);
    const permissionDone = (await send('GET', route)).body.events.find((e: any) => e.seq === 40);
    expect(permissionDone).toMatchObject({ type: 'permission_resolved', data: { requestId: 'perm_old', decision: 'deny', by: 'user' } });
    chat([envelope(40, 'user_message', { messageId: 'msg_old', source: 'user', delivery: 'prompt', content: [{ type: 'text', text: 'm'.repeat(400 * 1024) }] }), askedNow]);
    const deliveredShort = (await send('GET', route)).body.events.find((e: any) => e.seq === 40);
    expect(deliveredShort).toMatchObject({ type: 'user_message', data: { messageId: 'msg_old', delivery: 'prompt' } });
    const manyIds = Array.from({ length: 30_000 }, (_, i) => `message_${i}`);
    chat([envelope(40, 'queue_state', { queuedMessageIds: manyIds, transition: { messageIds: manyIds, status: 'queued' } }), askedNow]);
    expect((await send('GET', route)).status).toBe(503);
    chat([envelope(40, 'plan', { entries: Array.from({ length: 30_000 }, (_, i) => ({ content: `entry ${i}`, status: 'pending' })) }), askedNow]);
    expect((await send('GET', route)).status).toBe(503);

    chat(LIVE_TRANSCRIPT);
    fixtures.set('chat-pages.json', {
      note: 'Bodies are shortened to what shows the rule. A 503 leaves a phone read-only until a refresh works.',
      byBytes: { status: byBytes.status, body: { ...shorten(byBytes.body), nextBeforeSeq: '<the oldest seq shown>' } },
      minimal: { status: minimal.status, body: { ...shorten(minimal.body), pendingPermissions: [{ ...row, data: { ...row.data, truncated: { originalBytes: 307400 } } }], pendingPermissionCount: minimal.body.pendingPermissions.length } },
      overflow: { status: noPage.status, body: noPage.body },
      queuedRowShortened: { note: 'Beside a question that leaves little room. Only its text is shortened: its ids, source, delivery, every block and part stay. Too little room for this, and the answer is a 503.', status: shortened.status, event: { ...rowShown, data: { ...rowShown.data, content: rowShown.data.content.slice(0, 1).map((b: any) => ({ type: b.type, text: `${b.text.slice(0, 40)}<shortened here>` })), contentBlocks: rowShown.data.content.length } } },
      smallestForms: { note: 'Fold these as usual. Empty answers with truncated still means answered. A queue_state or anything without a form here makes the page a 503.', questionResolved: resolution, permissionResolved: { ...permissionDone }, userMessage: deliveredShort },
      omittedQuestion: { note: 'A question in history too large for any page. Not pending, so nothing to answer.', event: stub },
      queuedRow: { note: 'A row named by queuedMessageIds, in front of a tail that does not reach it. nextBeforeSeq does not count it.', firstEvents: withQueued.body.events.slice(0, 2).map((e: any) => ({ seq: e.seq, type: e.type, ...(e.type === 'user_message' && { data: e.data }) })), nextBeforeSeq: '<the seq of the second event>', queuedMessageIds: withQueued.body.queuedMessageIds },
    });
  });

  describe('a Dispatcher that is off', () => {
    // Clubhouse MCP is never why it is off (D69): it always runs.
    const OFF_STATES = {
      switchedOff: { enabled: false, running: false },
    };
    let serial = 0;
    /** Apart from `command`, so the fixtures before this keep their ids. */
    const offCommand = (fields: Record<string, unknown>) => send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId: `cmd_off_${++serial}`, ...fields });
    const enter = (state: typeof OFF_STATES[keyof typeof OFF_STATES]) => {
      W.dispatcher = { ...state };
      if (state.running) W.running.add('durable_dispatcher');
      else W.running.delete('durable_dispatcher');
    };

    /** The three payloads, as a phone gets them. */
    async function payloads(ws: FakeWs) {
      ws.send.mockClear();
      for (const listener of W.dispatcherListeners) listener(getDispatcherState());
      await eventually(() => {
        expect(frames(ws).some((f) => f.type === 'dispatcher:changed')).toBe(true);
        expect(frames(ws).some((f) => f.type === 'snapshot')).toBe(true);
      });
      return {
        capabilities: (await send('GET', '/api/v1/mobile/capabilities')).body.dispatcher,
        changed: frames(ws).filter((f) => f.type === 'dispatcher:changed').at(-1).payload,
        snapshot: frames(ws).filter((f) => f.type === 'snapshot').at(-1).payload.dispatcher,
      };
    }

    it('says the same in all three payloads, in every state', async () => {
      const ws = await connect();
      const states: Record<string, unknown> = {};
      const expected = {
        switchedOff: { offReason: 'switched_off', running: false, status: 'sleeping', detail: 'Turned off', commandsWhileOff: ['dispatcher.setEnabled'] },
      };
      for (const [name, state] of Object.entries(OFF_STATES)) {
        // Off the state it left, so the event has something to report.
        enter({ enabled: true, running: false });
        for (const listener of W.dispatcherListeners) listener(getDispatcherState());
        enter(state);
        const { capabilities, changed, snapshot } = await payloads(ws);
        for (const payload of [capabilities, changed, snapshot]) {
          expect(payload, name).toMatchObject({ ...expected[name as keyof typeof expected], enabled: false });
          expect(payload.agent, name).toMatchObject({ id: 'durable_dispatcher', isDispatcher: true });
          expect(payload.commandsWhileOff, name).toEqual(snapshot.commandsWhileOff);
          expect(payload.agent, name).toEqual(snapshot.agent);
        }
        // Nobody is told it's on, and a phone that knows none of this drops it.
        expect(changed.agentId, name).toBeNull();
        states[name] = { capabilities, 'dispatcher:changed': changed, snapshot };
      }
      fixtures.set('dispatcher-off-states.json', { direction: 'desktop-to-phone', note: 'The fields added while the Dispatcher is off, the same in all three payloads.', states });
    });

    it('accepts exactly what it advertises, and holds the payload limits', async () => {
      const session = { agentId: 'durable_dispatcher', sessionId: 'sess_dispatch' };
      const runtime = chatRuntime('durable_dispatcher', 'sess_dispatch', CHAT_CAPS, LIVE_TRANSCRIPT, true);
      const COMMANDS: Record<string, Record<string, unknown>> = {
        'agent.start': { type: 'agent.start', agentId: 'durable_dispatcher' },
        'agent.update': { type: 'agent.update', agentId: 'durable_dispatcher', model: 'sonnet' },
        'agent.stop': { type: 'agent.stop', agentId: 'durable_dispatcher' },
        'chat.send': { type: 'chat.send', ...session, text: 'hello' },
        'chat.interrupt': { type: 'chat.interrupt', ...session },
        'chat.permission': { type: 'chat.permission', ...session, requestId: 'perm_1', optionId: PERMISSION_OPTIONS[0].optionId },
        'chat.question': { type: 'chat.question', ...session, requestId: 'q_1', answers: { which: 'main' } },
        'chat.queue.remove': { type: 'chat.queue.remove', ...session, messageIds: ['msg_q'] },
        'chat.setModel': { type: 'chat.setModel', ...session, model: 'sonnet' },
        'chat.setLevel': { type: 'chat.setLevel', ...session, level: 'auto' },
      };
      const cases: Array<Record<string, unknown>> = [];
      const record = (state: string, name: string, request: Record<string, unknown>, response: { status: number; body: any }) => {
        const { commandId: _commandId, epoch: _epoch, version: _version, ...rest } = request;
        cases.push({ state, name, request: rest, response: { status: response.status, ...(response.body.error ? { error: response.body.error } : { status_: response.body.status }) } });
      };
      for (const [name, state] of Object.entries(OFF_STATES)) {
        enter(state);
        registerChatRuntime(runtime as never);
        const advertised: string[] = (await send('GET', '/api/v1/mobile/capabilities')).body.dispatcher.commandsWhileOff;
        const refusal = 'dispatcher_off';
        const accepted: string[] = [];
        for (const [type, fields] of Object.entries(COMMANDS)) {
          enter(state);
          const res = await offCommand(fields);
          record(name, type, fields, res);
          if (res.body.error?.code === refusal) expect(res.status, `${name} ${type}`).toBe(409);
          else accepted.push(type);
        }
        expect(accepted.sort(), name).toEqual(advertised.filter((c) => c !== 'dispatcher.setEnabled').sort());
        expect(advertised, name).toContain('dispatcher.setEnabled');
        unregisterChatRuntime('durable_dispatcher');

        // Off always works, in every state, and is how a phone stops it for good.
        enter(state);
        const off = await offCommand({ type: 'dispatcher.setEnabled', enabled: false });
        record(name, 'dispatcher.setEnabled false', { type: 'dispatcher.setEnabled', enabled: false }, off);
        expect(off.status, name).toBe(200);
      }

      // Reads: switched off they answer as they always have.
      const routes = ['/api/v1/mobile/agents/durable_dispatcher/chat', '/api/v1/mobile/agents/durable_dispatcher/chat/sessions'];
      for (const [name, state, status] of [['switchedOff', OFF_STATES.switchedOff, 404]] as const) {
        enter(state);
        for (const route of routes) {
          const res = await send('GET', route);
          expect(res.status, `${name} ${route}`).toBe(status);
          cases.push({ state: name, name: 'read', request: { method: 'GET', path: route }, response: { status: res.status } });
          if (status === 200 && route.endsWith('/chat')) expect(res.body.canStart, name).toBe(false);
        }
      }

      fixtures.set('dispatcher-off-routes.json', { note: 'What each state accepts for the Dispatcher\'s id. An accepted command can still answer with its own rules.', cases });
      W.running.delete('durable_dispatcher');
      W.dispatcher = { enabled: false, running: false };
    });
  });

  it('guided provider flow keeps stop, save and start separate', async () => {
    resetWorld();
    const stopped = await command('guided: settled sleep', { type: 'agent.stop', agentId: 'durable_term', waitForStopped: true });
    expect(stopped.body.result).toMatchObject({ stopped: true, state: 'sleeping' });
    const unavailable = await command('guided: unavailable provider', { type: 'agent.providerPreview', agentId: 'durable_term', provider: 'codex-cli' });
    expect(unavailable.body.result).toMatchObject({ canSave: false, blocked: 'orchestrator_unavailable' });
    W.guidedAvailable = true;
    const preview = await command('guided: preview', { type: 'agent.providerPreview', agentId: 'durable_term', provider: 'codex-cli' });
    expect(preview.body.result).toMatchObject({ canSave: true, contextTransferred: false, nextStart: 'new_session' });
    const changed = await command('guided: explicit save', { type: 'agent.providerChange', agentId: 'durable_term', provider: 'codex-cli', expectedState: preview.body.result.expectedState });
    expect(changed.body.result).toMatchObject({ status: 'changed', state: 'sleeping', savedProvider: 'codex-cli' });
    expect(W.running.has('durable_term')).toBe(false);
    const stale = await command('guided: stale preview', { type: 'agent.providerChange', agentId: 'durable_term', provider: 'codex-cli', expectedState: preview.body.result.expectedState });
    expect(stale.body.error.code).toBe('stale_state');
    const wrongResume = await command('guided: no cross-provider resume', { type: 'agent.start', agentId: 'durable_term', resume: true, expectedProvider: 'codex-cli', expectedSessionId: 'claude-native' });
    expect(wrongResume.body.error.code).toBe('resume_unverified');
    const start = await command('guided: explicit fresh start', { type: 'agent.start', agentId: 'durable_term', resume: false, expectedProvider: 'codex-cli' });
    expect(start.status).toBe(200);
    W.guidedAvailable = false;
  });

  it('guided stop and save refuse failed exit or session capture', async () => {
    resetWorld();
    W.stopFails = true;
    try {
      const stopped = await command('guided: stop failed', { type: 'agent.stop', agentId: 'durable_term', waitForStopped: true });
      expect(stopped.status).not.toBe(200);
      expect(stopped.body.result).toBeUndefined();
      expect(W.running.has('durable_term')).toBe(true);
    } finally { W.stopFails = false; }
    noteSessionCaptureFailure('durable_term');
    try {
      const stopped = await command('guided: capture failed', { type: 'agent.stop', agentId: 'durable_term', waitForStopped: true });
      expect(stopped.body.error.code).toBe('session_capture_failed');
      expect(stopped.body.result).toBeUndefined();
      W.guidedAvailable = true;
      const p = await command('guided: capture blocks save', { type: 'agent.providerPreview', agentId: 'durable_term', provider: 'codex-cli' });
      expect(p.body.result).toMatchObject({ canSave: false, blocked: 'session_capture_failed' });
      const changed = await command('guided: capture refuses save', { type: 'agent.providerChange', agentId: 'durable_term', provider: 'codex-cli', expectedState: p.body.result.expectedState });
      expect(changed.body.error.code).toBe('session_capture_failed');
    } finally { clearSessionCaptures(); W.guidedAvailable = false; }
  });

  it('machine-qualified agent addresses (#3063)', async () => {
    const ws = await connect();
    const [snapshot] = frames(ws);
    expect(snapshot.payload.machine).toEqual({ fingerprint: NET.self.fingerprint, name: 'Studio Mac' });
    // A command for an agent on another machine is refused, naming the machine to send it to.
    const other = Array(16).fill('bb').join(':');
    // Its own commandId: the numbered ones before it can differ by platform.
    const refused = await command('common:agent on another machine', { type: 'agent.stop', agentId: `durable_chat@${other}` }, { commandId: 'cmd_other_machine' });
    expect(refused.body).toMatchObject({ status: 'rejected', error: { code: 'wrong_machine' }, machine: other });
    fixtures.set('agent-address.json', { snapshotField: { machine: snapshot.payload.machine }, wrongMachine: refused });
  });

  it('Annex Network: listing machines, joining through the phone, and new members (#3062)', async () => {
    // Paired one-to-one: only this desktop, and nothing can be vouched for.
    const oneToOne = await exchange('GET', '/api/v1/mobile/network');
    expect(oneToOne.response.body.joined).toBe(false);
    const record = (m: Record<string, unknown>) => { const { online: _o, self: _s, ...rest } = m; return rest; };
    const refusedNotMember = await exchange('POST', '/api/v1/mobile/network/members', { members: [record(NET.network.members[1])] });
    expect(refusedNotMember.response.body.error).toBe('not_a_member');

    // The same phone pairs again, asking to join.
    const pin = annexServer.getStatus().pin;
    const publicKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const pair = await send('POST', '/pair', { pin, publicKey, alias: 'Mason’s iPhone', icon: 'iphone', color: 'emerald', pairingMode: 'persistent', network: 1 });
    expect(pair.body.network).toBe(1);
    expect(W.peers.get('mobile-fixture-identity')).toMatchObject({ role: 'member', kind: 'phone' });
    fixtures.set('network-pairing.json', {
      request: { method: 'POST', path: '/pair', body: { pin: '123456', publicKey: '<base64 Ed25519 SPKI DER>', alias: 'Mason’s iPhone', icon: 'iphone', color: 'emerald', pairingMode: 'persistent', network: 1 } },
      response: { status: pair.status, body: { ...pair.body, token: '<ignored>', tlsCertificateFingerprint: Array(32).fill('AB').join(':') } },
    });

    // Listing machines.
    const listed = await exchange('GET', '/api/v1/mobile/network');
    expect(listed.response.body).toMatchObject({ version: 1, joined: true });
    expect(listed.response.body.members.find((m: { self?: boolean }) => m.self)).toMatchObject({ fingerprint: NET.self.fingerprint, online: true, client: clientInfoContract.json.capabilities.client });
    fixtures.set('network-list.json', { member: listed, oneToOne });

    // Joining a new computer through the phone: members are sent exactly as they were listed.
    const accepted = await exchange('POST', '/api/v1/mobile/network/members', { members: listed.response.body.members });
    expect(accepted.response.body).toEqual(NET.vouched);
    const invalid = await exchange('POST', '/api/v1/mobile/network/members', { members: [{ ...record(NET.network.members[1]), command: 'agent:spawn' }] });
    expect(invalid.response.body.error).toBe('invalid_members');
    fixtures.set('network-members.json', { accepted, invalid, notAMember: refusedNotMember });

    // A change reaches a member phone on its WebSocket, with the new view.
    const ws = await connect();
    ws.send.mockClear();
    NET.onChange!();
    await eventually(() => expect(frames(ws).some((f) => f.type === 'network:changed')).toBe(true));
    const changed = frames(ws).find((f) => f.type === 'network:changed');
    expect(changed.payload).toEqual(listed.response.body);
    fixtures.set('network-changed.json', { direction: 'desktop-to-phone', frame: changed });
  });

  it('shared project links include accepted and manual groups, exclude Keep separate, and replace on events', async () => {
    const store = LINK_REPLICA.store!;
    const other = NET.network.members[1].fingerprint;
    const remote = `remote||${other}||proj_app`;
    const ws = await connect();
    expect(frames(ws).find((f) => f.type === 'snapshot').payload.projectLinks).toEqual([]);
    ws.send.mockClear();
    // Accept a suggestion. The matching git remote alone supplied no link above.
    await store.apply({ type: 'link', a: 'proj_app', b: remote });
    await eventually(() => expect(frames(ws).some((f) => f.type === 'project-links:changed')).toBe(true));
    const linked = frames(ws).find((f) => f.type === 'project-links:changed');
    expect(linked.payload.projectLinks).toHaveLength(1);
    const group = linked.payload.projectLinks[0];
    expect(group.id).toMatch(/^[0-9a-f]{64}$/);
    expect(group.projects).toEqual(expect.arrayContaining([
      { machine: NET.self.fingerprint, projectId: 'proj_app' }, { machine: other, projectId: 'proj_app' },
    ]));
    // A new connection to this member sees the same complete shared set.
    const snapshot = frames(await connect()).find((f) => f.type === 'snapshot');
    expect(snapshot.payload.projectLinks).toEqual(linked.payload.projectLinks);
    ws.send.mockClear();
    await store.apply({ type: 'keepSeparate', a: 'proj_app', b: remote });
    await eventually(() => expect(frames(ws).some((f) => f.type === 'project-links:changed' && f.payload.projectLinks.length === 0)).toBe(true));
    const separate = frames(ws).find((f) => f.type === 'project-links:changed');
    expect(separate.payload.projectLinks).toEqual([]);
    ws.send.mockClear();
    // Manual links do not need matching remotes and use the very same group contract.
    await store.apply({ type: 'link', a: 'proj_app', b: `remote||${other}||manual_docs` });
    const manual = frames(ws).find((f) => f.type === 'project-links:changed');
    expect(manual.payload.projectLinks[0].projects.some((p: { projectId: string }) => p.projectId === 'manual_docs')).toBe(true);
    ws.send.mockClear();
    await store.apply({ type: 'unlink', a: 'proj_app' });
    const unlinked = frames(ws).find((f) => f.type === 'project-links:changed');
    expect(unlinked.payload.projectLinks).toEqual([]);
    const replay = await roundTrip(ws, { type: 'mobile:replay', epoch, since: linked.seq - 1 }, 6);
    expect(replay.filter((f) => f.type === 'project-links:changed').map((f) => f.payload)).toEqual([
      linked.payload, separate.payload, manual.payload, unlinked.payload,
    ]);
    fixtures.set('project-links.json', {
      direction: 'desktop-to-phone', snapshotField: 'projectLinks',
      snapshot: { projectLinks: snapshot.payload.projectLinks }, linked, keptSeparate: separate, manual, unlinked,
      replay: renumberFrames(replay, linked.seq - 1),
    });
  });


  it('Pin and Mark inactive of a linked project apply to every copy (linkedProjectState)', async () => {
    const links = LINK_REPLICA.store!, linked = LINKED_REPLICA.store!;
    const other = NET.network.members[1].fingerprint, self = NET.self.fingerprint;
    const copy = { machine: other, projectId: 'proj_docs_copy' };
    const service = startLinkedProjectStateService();
    try {
      await links.apply({ type: 'link', a: 'proj_docs', b: `remote||${other}||proj_docs_copy` });
      await service.settled();
      const ws = await connect();
      const snapshot = frames(ws).find((f) => f.type === 'snapshot');
      expect(snapshot.payload.projectState.proj_docs.linked).toBe(true);
      expect(snapshot.payload.projectState.proj_app).not.toHaveProperty('linked');
      // The phone's Pin on one copy is written for every copy, with one clock.
      ws.send.mockClear();
      const pinned = await command('linked: applies to every copy', { type: 'project.setPinned', projectId: 'proj_docs', pinned: true }, { commandId: 'cmd_linked_1' });
      expect(pinned.body.result).toMatchObject({ projectId: 'proj_docs', pinned: true, linked: true });
      await service.settled();
      const written = linked.records().filter((r) => r.field === 'pinned' && r.value);
      expect(written.map((r) => r.project)).toEqual(expect.arrayContaining([{ machine: self, projectId: 'proj_docs' }, copy]));
      expect(new Set(written.map((r) => r.at)).size).toBe(1);
      await eventually(() => expect(frames(ws).some((f) => f.type === 'snapshot')).toBe(true));
      const afterPin = frames(ws).filter((f) => f.type === 'snapshot').at(-1);
      // An unpin made on the other computer arrives and changes the group here; phones get a fresh snapshot.
      ws.send.mockClear();
      await linked.merge([{ project: copy, field: 'pinned', value: false, at: NOW + 1000, by: other }], other);
      await service.settled();
      await eventually(() => expect(frames(ws).some((f) => f.type === 'snapshot' && f.payload.projectState.proj_docs.pinned === false)).toBe(true));
      const fromPeer = frames(ws).filter((f) => f.type === 'snapshot').at(-1);
      expect(fromPeer.payload.theme).toEqual(snapshot.payload.theme);
      // As snapshot.json: the host platform recorded as a Mac's, so the file is the same on every runner.
      fromPeer.payload.ptyHost = annexPtyHost('darwin', undefined);
      // Pinned again from the other computer: Mark inactive here is refused for the group.
      await linked.merge([{ project: copy, field: 'pinned', value: true, at: NOW + 2000, by: other }], other);
      await service.settled();
      const refused = await command('linked: project_pinned (pinned on another copy)', { type: 'project.setInactive', projectId: 'proj_docs', inactive: true }, { commandId: 'cmd_linked_2' });
      expect(refused.status).toBe(409);
      fixtures.set('linked-project-state.json', {
        direction: 'desktop-to-phone',
        capability: { linkedProjectState: { version: 1 } },
        note: 'proj_docs is linked with a copy on another computer (see project-links.json). Its pinned and inactive are the group\'s; a phone command on any copy applies to every copy. Changes arriving from another computer reach the phone as a fresh top-level snapshot frame (changedOnAnotherComputer.frame), the same message as snapshot.json, not a sequenced event.',
        snapshot: { projectState: snapshot.payload.projectState },
        pinned: { request: pinned, snapshot: { projectState: afterPin.payload.projectState } },
        // The whole frame a phone receives when the group changes on another computer: the ordinary snapshot.
        changedOnAnotherComputer: { frame: fromPeer },
      });
    } finally {
      service.stop();
      await links.apply({ type: 'unlink', a: 'proj_docs' });
    }
  });

  it('the Dispatcher\'s chat reaches a phone as its group chat, and other agents\' whole (#3043)', async () => {
    resetWorld();
    W.dispatcher = { enabled: true, running: false };
    // One conversation, as the Dispatcher's and as an ordinary agent's.
    const script = (agentId: string, sessionId: string): ChatEvent[] => {
      let seq = 0;
      const e = (type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
        ({ v: 2, agentId, sessionId, seq: ++seq, ts: ts(seq), type, data, ...extra }) as ChatEvent;
      return [
        e('session_started', { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/work', resumed: false, capabilities: CHAT_CAPS }),
        e('turn_started', { trigger: 'prompt' }, { turnId: 'turn_1' }),
        e('user_message', { messageId: 'msg_you', source: 'annex', delivery: 'prompt', content: [{ type: 'text', text: 'Tell me when checkout is fixed.' }] }, { turnId: 'turn_1' }),
        e('agent_thought', { messageId: 'th_1', text: 'Who owns checkout?' }, { turnId: 'turn_1' }),
        e('tool_call', { toolCallId: 'tool_1', kind: 'other', title: 'list_agents', status: 'in_progress', toolName: 'mcp__clubhouse__list_agents' }, { turnId: 'turn_1' }),
        e('tool_call_update', { toolCallId: 'tool_1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '[{"id":"durable_sleepy"}]' } }] }, { turnId: 'turn_1' }),
        e('agent_message', { messageId: 'sub_1', text: 'Looked it up.', subagentId: 'sa_1' }, { turnId: 'turn_1' }),
        e('agent_message_chunk', { messageId: 'amsg_1', text: 'On it (task_id=t_1abcdef).' }, { turnId: 'turn_1' }),
        e('agent_message', { messageId: 'amsg_1', text: 'On it (task_id=t_1abcdef).' }, { turnId: 'turn_1' }),
        e('turn_ended', { stopReason: 'end_turn', durationMs: 900 }, { turnId: 'turn_1' }),
        e('user_message', { messageId: 'msg_news', source: 'mcp', delivery: 'prompt',
          content: [{ type: 'text', text: '2 updates, oldest first:\n\n--- 1 of 2 ---\n[FROM:brave-otter@App] Checkout is fixed (task_id=t_2abcdef).\n\n--- 2 of 2 ---\n[Clubhouse] brave-otter is asleep.' }],
          routed: [{ sender: { agentId: 'durable_sleepy', name: 'brave-otter' }, text: 'Checkout is fixed (task_id=t_2abcdef).' }, { fromClubhouse: true, text: 'brave-otter is asleep.' }] }),
        e('user_message', { messageId: 'msg_notice', source: 'system', delivery: 'prompt', content: [{ type: 'text', text: 'Continued from the terminal.' }] }),
      ];
    };
    const dispatcherEvents = script('durable_dispatcher', 'sess_dispatch');
    const agentEvents = script('durable_sleepy', 'sess_old');
    W.transcripts.durable_dispatcher = dispatcherEvents as never;
    W.transcripts.durable_sleepy = agentEvents as never;
    const dispatcherHistory = await exchange('GET', '/api/v1/mobile/agents/durable_dispatcher/chat');
    const agentHistory = await exchange('GET', '/api/v1/mobile/agents/durable_sleepy/chat');

    const ws = await connect();
    const before = eventReplay.getLastSeq();
    ws.send.mockClear();
    for (const event of [...dispatcherEvents, ...agentEvents]) publishChatEvent(event);
    const live = frames(ws).filter((f) => f.type === 'chat:event');
    const liveOf = (agentId: string) => live.filter((f) => f.payload.agentId === agentId).map((f) => f.payload.event);

    // The ordinary agent: every event, as it is.
    expect(agentHistory.response.body.events).toEqual(agentEvents);
    expect(liveOf('durable_sleepy')).toEqual(agentEvents);
    // The Dispatcher: no tool calls, thoughts or subagent work, no Clubhouse updates, no task ids; turns still end.
    const shown = [
      { seq: 1, type: 'session_started' }, { seq: 2, type: 'turn_started' }, { seq: 3, type: 'user_message', text: 'Tell me when checkout is fixed.' },
      { seq: 8, type: 'agent_message_chunk' }, { seq: 9, type: 'agent_message', text: 'On it.' }, { seq: 10, type: 'turn_ended' },
      { seq: 11, type: 'user_message', routed: [{ sender: { agentId: 'durable_sleepy', name: 'brave-otter' }, text: 'Checkout is fixed.' }] },
    ];
    const read = (event: any) => ({ seq: event.seq, type: event.type,
      ...(event.type === 'agent_message' && { text: event.data.text }),
      ...(event.type === 'user_message' && (event.data.routed ? { routed: event.data.routed } : { text: event.data.content[0].text })) });
    expect(dispatcherHistory.response.body.events.map(read)).toEqual(shown);
    expect(liveOf('durable_dispatcher').map(read)).toEqual(shown);
    // The cursor still counts every event.
    expect(dispatcherHistory.response.body.lastSeq).toBe(dispatcherEvents.length);
    // An event the group chat doesn't show isn't there to fetch whole either.
    expect((await send('GET', '/api/v1/mobile/agents/durable_dispatcher/chat/events/5?sessionId=sess_dispatch')).status).toBe(404);

    fixtures.set('dispatcher-group-chat.json', {
      direction: 'desktop-to-phone',
      note: 'The same conversation as the Dispatcher\'s (`dispatcher`) and as an ordinary agent\'s (`agent`): the Dispatcher\'s comes as its group chat shows it, the agent\'s whole.',
      dispatcher: { history: dispatcherHistory, frames: renumberFrames(live.filter((f) => f.payload.agentId === 'durable_dispatcher'), before) },
      agent: { history: agentHistory, frames: renumberFrames(live.filter((f) => f.payload.agentId === 'durable_sleepy'), before) },
    });
    resetWorld();
  });

  it('Clubhouse permission requests: snapshot, events and grant.answer (#3205)', async () => {
    resetWorld();
    // Desktop Needs you shows the Dispatcher's requests while it is on (or still running).
    W.dispatcher.enabled = true;
    const ws = await connect();
    ws.send.mockClear();
    const call = grantCall();
    const ask = grantAsk();
    const opened = () => frames(ws).filter((f) => f.type === 'grant_request:opened');
    const resolved = () => frames(ws).filter((f) => f.type === 'grant_request:resolved');
    await eventually(() => expect(opened()).toHaveLength(2));
    const listed = frames(await connect()).find((f) => f.type === 'snapshot').payload.grantRequests;
    expect(listed.map((r: { requestId: string }) => r.requestId)).toEqual([call, ask]);
    // Apart from CLI permission requests and helper requests.
    expect(listed.every((r: { requestId: string }) => r.requestId.startsWith('grant_'))).toBe(true);
    fixtures.set('snapshot-grant-requests.json', { direction: 'desktop-to-phone', field: 'grantRequests', value: listed });
    const seq = (f: any) => ({ ...f, seq: 1000 });
    const events: unknown[] = [seq(opened()[0])];

    ws.send.mockClear();
    await command('accepted allow_once', { type: 'grant.answer', requestId: call, answer: 'allow_once' });
    // One call, once: nothing is saved.
    expect(W.grantSaves).toEqual([]);
    await eventually(() => expect(resolved()).toHaveLength(1));
    events.push(seq(resolved()[0]));
    await command('accepted allow_lasting', { type: 'grant.answer', requestId: ask, answer: 'allow_lasting' });
    expect(W.grantSaves).toEqual([[APP, 'durable_chat', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' }]]);
    await command('accepted decline', { type: 'grant.answer', requestId: grantCall(), answer: 'decline' });
    await command('grant_answer_not_offered (allow_lasting on a call)', { type: 'grant.answer', requestId: grantCall(), answer: 'allow_lasting' });
    await command('grant_answer_not_offered (allow_once on a grant)', { type: 'grant.answer', requestId: grantAsk(), answer: 'allow_once' });
    await command('grant_request_not_found (already answered)', { type: 'grant.answer', requestId: ask, answer: 'allow_lasting' });
    W.grantSaveFails = true;
    const failing = grantAsk();
    await command('grant_answer_failed (the request still waits)', { type: 'grant.answer', requestId: failing, answer: 'allow_lasting' });
    W.grantSaveFails = false;
    _resetGrantRequestsForTesting({ keepListeners: true });

    // A paired device can review management of itself through the same human answer path.
    const aboutMe = grantCall(NOW - 30_000, 'mobile-fixture-identity');
    // Both the refresh and reconnect include it.
    await eventually(() => {
      const all = frames(ws);
      const openedAt = all.findIndex((f) => f.type === 'grant_request:opened' && f.payload.requestId === aboutMe);
      expect(openedAt).toBeGreaterThanOrEqual(0);
      const refreshed = all.slice(openedAt).filter((f) => f.type === 'snapshot').at(-1);
      expect(refreshed?.payload.grantRequests).toContainEqual(expect.objectContaining({ requestId: aboutMe }));
    });
    const phoneSnapshot = frames(await connect()).find((f) => f.type === 'snapshot').payload;
    expect(phoneSnapshot).not.toHaveProperty('pendingGrantRequests');
    const mine = phoneSnapshot.grantRequests;
    expect(mine).toContainEqual(expect.objectContaining({ requestId: aboutMe }));
    await command('accepted decline (names this device)', { type: 'grant.answer', requestId: aboutMe, answer: 'decline' });
    W.dispatcher.enabled = false;
    await command('grant_request_not_found (the Dispatcher is off, as Needs you hides it)', { type: 'grant.answer', requestId: aboutMe, answer: 'decline' });
    expect(frames(await connect()).find((f) => f.type === 'snapshot').payload.grantRequests).toEqual([]);
    W.dispatcher.enabled = true;
    _resetGrantRequestsForTesting({ keepListeners: true });

    ws.send.mockClear();
    // Expires as it is answered.
    const expiring = grantCall(NOW - GRANT_REQUEST_TTL_MS);
    await command('grant_request_not_found (expired)', { type: 'grant.answer', requestId: expiring, answer: 'allow_once' });
    await eventually(() => expect(resolved().some((f) => f.payload.outcome === 'expired')).toBe(true));
    events.push(seq(resolved().find((f) => f.payload.outcome === 'expired')));
    ws.send.mockClear();
    grantAsk();
    dropGrantRequestsFor('durable_chat');
    await eventually(() => expect(resolved().some((f) => f.payload.outcome === 'withdrawn')).toBe(true));
    events.push(seq(resolved().find((f) => f.payload.outcome === 'withdrawn')));
    fixtures.set('grant-request-events.json', { direction: 'desktop-to-phone',
      note: 'seq is the replay sequence; a snapshot follows each, with the row. opened never carries the arguments. outcome: answered (from any device), expired, or withdrawn (its agent was deleted).', frames: events });
    W.dispatcher.enabled = false;
  });

  it('does not schedule a raced follow-up when progress arrives during slow snapshot reads', async () => {
    resetWorld();
    _resetAppUpdateForTesting({ keepListeners: true });
    W.updateUnsupported = null;
    const ws = await connect();
    const publish = (downloadProgress: number) => {
      W.updateStatus = { ...W.updateStatus, state: 'downloading', availableVersion: '1.1.0', downloadProgress, error: null };
      for (const listener of W.updateListeners) listener();
    };
    ws.send.mockClear();
    publish(0);
    await eventually(() => expect(frames(ws).some((f) => f.type === 'snapshot')).toBe(true));
    ws.send.mockClear();
    let finishRead!: (value: typeof W.projects) => void;
    const read = vi.spyOn(projectStore, 'list').mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      annexServer.broadcastSnapshotRefresh();
      annexServer._testing.flushSnapshotRefresh();
      expect(read).toHaveBeenCalledTimes(1);
      publish(25);
      const currentSeq = eventReplay.getLastSeq();
      finishRead(W.projects);
      await vi.waitFor(() => expect(frames(ws).filter((f) => f.type === 'snapshot')).toHaveLength(1));
      const snapshot = frames(ws).find((f) => f.type === 'snapshot');
      expect(snapshot.payload.appUpdate).toMatchObject({ state: 'downloading', downloadProgress: 25 });
      expect(snapshot.payload.lastSeq).toBe(currentSeq);
      await vi.advanceTimersByTimeAsync(300);
      expect(read).toHaveBeenCalledTimes(1);
      expect(frames(ws).filter((f) => f.type === 'snapshot')).toHaveLength(1);
    } finally {
      read.mockRestore();
      vi.useRealTimers();
      W.updateStatus = { ...W.updateStatus, state: 'idle', availableVersion: null, downloadProgress: 0 };
      W.updateUnsupported = 'This is a development build. Update it from the desktop.';
      _resetAppUpdateForTesting({ keepListeners: true });
      for (const listener of W.updateListeners) listener();
      await eventually(() => expect(frames(ws).filter((f) => f.type === 'snapshot').at(-1)?.payload.appUpdate.state).toBe('unsupported'));
    }
  });

  it('bounds update progress events, avoids progress snapshots and replays current status', async () => {
    resetWorld();
    _resetAppUpdateForTesting({ keepListeners: true });
    W.updateUnsupported = null;
    const ws = await connect();
    ws.send.mockClear();
    const publish = (patch: Partial<import('../../shared/types').UpdateStatus>) => {
      W.updateStatus = { ...W.updateStatus, ...patch };
      for (const listener of W.updateListeners) listener();
    };
    publish({ state: 'downloading', availableVersion: '1.1.0', downloadProgress: 0, error: null });
    await eventually(() => expect(frames(ws).some((f) => f.type === 'snapshot')).toBe(true));
    expect(frames(ws).find((f) => f.type === 'app_update:changed').payload).toMatchObject({ state: 'downloading', downloadProgress: 0 });
    ws.send.mockClear();
    const before = eventReplay.getLastSeq();
    // Deliberately more granular than the updater, so Annex also guards its own boundary.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (let i = 0; i <= 10_000; i++) publish({ downloadProgress: i / 100 });
      await vi.advanceTimersByTimeAsync(50);
    } finally {
      vi.useRealTimers();
    }
    const progress = frames(ws).filter((f) => f.type === 'app_update:changed');
    expect(progress).toHaveLength(100);
    expect(progress.map((f) => f.payload.downloadProgress)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(frames(ws).filter((f) => f.type === 'snapshot')).toEqual([]);
    // A retry resets to zero, then must deliver a percentage seen in the first attempt.
    publish({ downloadProgress: 0 });
    publish({ downloadProgress: 50 });
    publish({ downloadProgress: 50 });
    expect(frames(ws).filter((f) => f.type === 'app_update:changed').slice(-2).map((f) => f.payload.downloadProgress)).toEqual([0, 50]);
    expect(frames(ws).filter((f) => f.type === 'snapshot')).toEqual([]);
    publish({ downloadProgress: 100 });
    // Even with unchanged progress, a failure/reason and then readiness must arrive.
    publish({ state: 'error', error: 'private download detail', errorCategory: 'download' });
    publish({ state: 'ready', error: null });
    await eventually(() => expect(frames(ws).some((f) => f.type === 'snapshot')).toBe(true));
    const changes = frames(ws).filter((f) => f.type === 'app_update:changed');
    expect(changes.at(-2).payload.reason).toBe('The update could not be downloaded.');
    expect(changes.at(-1).payload).toMatchObject({ state: 'ready', downloadProgress: 100, reason: null });
    expect(changes.every((f, i) => i === 0 || f.seq > changes[i - 1].seq)).toBe(true);
    publish({ state: 'idle', availableVersion: null, downloadProgress: 0, error: null });
    const reset = frames(ws).filter((f) => f.type === 'app_update:changed').at(-1);
    expect(reset.payload).toMatchObject({ state: 'none', availableVersion: null, downloadProgress: 0, reason: null });
    changes.push(reset);
    const reconnected = await connect();
    expect(frames(reconnected).find((f) => f.type === 'snapshot').payload.appUpdate).toEqual(reset.payload);
    const replay = await roundTrip(reconnected, { type: 'mobile:replay', epoch, since: before });
    expect(replay.filter((f) => f.type === 'app_update:changed')).toEqual(changes.map((f) => ({ ...f, replayed: true })));
    W.updateStatus = { ...W.updateStatus, state: 'idle', availableVersion: null, downloadProgress: 0, error: null };
    W.updateUnsupported = 'This is a development build. Update it from the desktop.';
    _resetAppUpdateForTesting({ keepListeners: true });
    for (const listener of W.updateListeners) listener();
    await eventually(() => expect(frames(ws).filter((f) => f.type === 'snapshot').at(-1)?.payload.appUpdate.state).toBe('unsupported'));
  });

  it('Clubhouse updates: status, explicit human approval, cancellation and install failure', async () => {
    resetWorld();
    _resetAppUpdateForTesting({ keepListeners: true });
    const privateDiagnostic = 'Failed /Users/private-update-user/Library/update.zip C:\\Users\\private-update-user\\update.zip https://updates.example.invalid/private-updater-token';
    W.updateApply.mockRejectedValue(new AppUpdateError('prepare', { cause: new Error(privateDiagnostic) }));
    const ws = await connect();
    ws.send.mockClear();
    const statuses: unknown[] = [];
    const status = async () => {
      const snapshot = frames(await connect()).find((f) => f.type === 'snapshot').payload;
      statuses.push(snapshot.appUpdate);
      return snapshot;
    };
    const publish = () => { for (const listener of W.updateListeners) listener(); };
    await status();
    await command('update_unsupported (development build)', { type: 'app.update.request' });
    W.updateUnsupported = null;
    publish();
    await status();
    await command('update_not_ready (Dispatcher off still requires a downloaded update)', { type: 'app.update.request' });
    W.dispatcher.enabled = true;
    W.updateStatus = { ...W.updateStatus, state: 'error', availableVersion: '1.1.0', error: privateDiagnostic, errorCategory: 'download' };
    publish();
    expect((await status()).appUpdate.reason).toBe('The update could not be downloaded.');
    const notReady = await command('update_not_ready (nothing downloaded)', { type: 'app.update.request' });
    W.updateStatus = { ...W.updateStatus, state: 'checking', availableVersion: '1.1.0', error: null };
    publish(); await status();
    W.updateStatus = { ...W.updateStatus, state: 'downloading', downloadProgress: 42.5 };
    publish(); await status();
    W.updateStatus = { ...W.updateStatus, state: 'ready', downloadProgress: 100 };
    W.dispatcher.enabled = false;
    const off = await command('accepted app-owned request with Dispatcher off', { type: 'app.update.request' });
    expect(off.body.status).toBe('completed');
    await command('accepted app-owned cancel with Dispatcher off', { type: 'app.update.cancel', requestId: off.body.result.requestId });
    W.dispatcher.enabled = true;
    W.updateWorking = [{ agentId: 'durable_chat', projectPath: APP, orchestrator: 'claude-code', runtime: 'chat', isWorking: true, lastActivity: null, resumeStrategy: 'auto' }];
    publish(); await status();
    const working = W.updateWorking;
    W.updateWorking = Array.from({ length: 600 }, (_, i) => ({ ...working[0], agentId: `durable_working_${String(i).padStart(3, '0')}` }));
    await command('update_approval_capacity (too many working agents to review in one approval)', { type: 'app.update.request' });
    W.updateWorking = working;
    const asked = await command('accepted request (only asks the person)', { type: 'app.update.request' });
    const id = asked.body.result.requestId;
    const pending = await status();
    const updateRow = pending.grantRequests.find((r: { requestId: string }) => r.requestId === id);
    expect(updateRow).toMatchObject({ projectId: '__app__', agent: { agentId: '__app__', name: 'Clubhouse' }, update: { version: '1.1.0' } });
    fixtures.set('snapshot-app-update-approval.json', { direction: 'desktop-to-phone', appUpdate: pending.appUpdate, grantRequest: updateRow,
      note: 'App-owned approvals appear without a project or Dispatcher. The human chooses Restart now or Restart when idle; a generic Allow does not authorize installation.' });
    await command('update_request_active (one request at a time)', { type: 'app.update.request' });
    const missingMode = await command('grant_answer_failed (an app update needs a restart choice)', { type: 'grant.answer', requestId: id, answer: 'allow_once' });
    expect(missingMode.body.error).toMatchObject({ code: 'grant_answer_failed', message: 'Choose Restart now or Restart when idle to approve this update.' });
    // Local and remote generic Allow both require a human restart choice.
    expect(await withSettingsSurface('ui', undefined, () => answerGrantRequest(id, true))).toMatchObject({ ok: false, error: expect.stringContaining('Choose Restart now') });
    expect(await withSettingsSurface('ui', undefined, () => answerGrantRequest(id, true, 'when_idle'))).toEqual({ ok: true });
    await status();
    await command('accepted cancel (nothing interrupted)', { type: 'app.update.cancel', requestId: id });
    await status();
    await command('update_request_not_found', { type: 'app.update.cancel', requestId: 'missing' });
    W.updateWorking = [];
    const next = await command('accepted new request after cancellation', { type: 'app.update.request' });
    expect(await withSettingsSurface('ui', undefined, () => answerGrantRequest(next.body.result.requestId, true, 'now'))).toEqual({ ok: true });
    await command('update_restart_started', { type: 'app.update.cancel', requestId: next.body.result.requestId });
    await status();
    await eventually(() => expect(W.updateApply).toHaveBeenCalledTimes(1));
    await eventually(() => expect(frames(ws).some((frame) => frame.type === 'app_update:changed' && frame.payload.request?.error === 'The installer could not be prepared.')).toBe(true));
    await status();
    for (const payload of [statuses, frames(ws).filter((frame) => frame.type === 'app_update:changed'), pending.grantRequests, asked.body, notReady.body, next.body]) {
      expect(JSON.stringify(payload)).not.toContain('private-update-user');
      expect(JSON.stringify(payload)).not.toContain('private-updater-token');
    }
    fixtures.set('app-update-statuses.json', { direction: 'desktop-to-phone', field: 'appUpdate', values: statuses });
    fixtures.set('app-update-events.json', { direction: 'desktop-to-phone',
      note: 'The payload replaces snapshot.appUpdate. seq is the normal replay sequence; shown here as 1000. Applying is faked and fails without restarting.',
      frames: frames(ws).filter((f) => f.type === 'app_update:changed').map((f) => ({ ...f, seq: 1000 })) });
    W.updateStatus = { ...W.updateStatus, state: 'idle', availableVersion: null, downloadProgress: 0 };
    W.updateUnsupported = 'This is a development build. Update it from the desktop.';
    _resetAppUpdateForTesting({ keepListeners: true });
    W.dispatcher.enabled = false;
  });

  it('mobile update checks use the desktop check without a Dispatcher and replay their receipts', async () => {
    resetWorld();
    _resetAppUpdateForTesting({ keepListeners: true });
    W.dispatcher.enabled = false;
    const ws = await connect();
    ws.send.mockClear();
    for (const reason of ['This is a development build. Update it from the desktop.', 'Updates are disabled for this build.', 'This installation needs a manual update from the desktop.']) {
      W.updateUnsupported = reason;
      const refused = await command(`update_unsupported (${reason})`, { type: 'app.update.check' });
      expect(refused.body.error.code).toBe('update_unsupported');
    }
    W.updateUnsupported = null;
    W.updateStatus = { ...W.updateStatus, state: 'checking', error: null };
    const busy = await command('update_check_running', { type: 'app.update.check' });
    expect(busy.body.error.code).toBe('update_check_running');
    const publish = (state: import('../../shared/types').UpdateStatus['state'], availableVersion: string | null, downloadProgress: number) => {
      W.updateStatus = { ...W.updateStatus, state, availableVersion, downloadProgress, error: null };
      for (const listener of W.updateListeners) listener();
    };
    publish('idle', null, 0);
    W.updateCheck.mockImplementationOnce(async () => {
      publish('checking', null, 0);
      publish('checking', '1.1.0', 0);
      publish('downloading', '1.1.0', 0);
      publish('downloading', '1.1.0', 50);
      publish('ready', '1.1.0', 100);
    });
    const checked = await command('accepted check (Dispatcher off)', { type: 'app.update.check' }, { commandId: 'cmd_update_check' });
    expect(checked.body.result).toMatchObject({ state: 'ready', request: null });
    expect(W.updateCheck).toHaveBeenCalledExactlyOnceWith(true);
    const replayed = await command('same commandId returns original receipt', { type: 'app.update.check' }, { commandId: 'cmd_update_check' });
    expect(replayed).toEqual(checked);
    const conflict = await command('same id with different content is command_conflict', { type: 'app.update.cancel', requestId: 'missing' }, { commandId: 'cmd_update_check' });
    expect(conflict.body.error.code).toBe('command_conflict');
    await command('accepted check while ready (no second download)', { type: 'app.update.check' });
    publish('downloading', '1.1.0', 50);
    const downloading = await command('accepted check while downloading (no second download)', { type: 'app.update.check' });
    expect(downloading.body.result.state).toBe('downloading');
    expect(W.updateCheck).toHaveBeenCalledTimes(1);
    // The contract permits coalescing unchanged status; keep the sequence's visible changes.
    const changes = frames(ws).filter((f) => f.type === 'app_update:changed');
    const events = changes.filter((f, i) => i === 0 || JSON.stringify(f.payload) !== JSON.stringify(changes[i - 1].payload)).slice(0, 5);
    expect(events.map((f) => f.payload.state)).toEqual(['none', 'available', 'downloading', 'downloading', 'ready']);
    expect(events.every((f, i) => i === 0 || f.seq > events[i - 1].seq)).toBe(true);
    fixtures.set('app-update-check-events.json', { direction: 'desktop-to-phone', note: 'Mocked desktop check to ready; payload replaces snapshot.appUpdate. seq is normalized to consecutive visible changes. No installation or restart.', frames: events.map((f, i) => ({ ...f, seq: 1000 + i })) });
    expect(frames(await connect()).find((f) => f.type === 'snapshot').payload.appUpdate).toEqual(downloading.body.result);
    W.updateStatus = { ...W.updateStatus, state: 'idle', availableVersion: null, downloadProgress: 0 };
    W.updateUnsupported = 'This is a development build. Update it from the desktop.';
    W.updateCheck.mockReset();
  });

  it.each(['connect_agents', 'disconnect_agents', 'set_connection_tools'])('phones list, receive events and answer %s without a digest (#3654)', async (toolName) => {
    resetWorld();
    const ws = await connect();
    ws.send.mockClear();
    const args = { from: 'durable_chat', to: 'durable_sleepy' };
    const recorded = recordGrantRequest(callKey('durable_chat', toolName, args), {
      kind: 'call', agentId: 'durable_chat', agentName: 'planner', projectPath: APP,
      actions: ['connection.manage'], toolName, where: 'agents', argumentsText: JSON.stringify(args),
    }, NOW);
    if (!recorded.ok) throw new Error('grant request not recorded');
    const requestId = recorded.request.requestId;
    await eventually(() => expect(frames(ws)).toContainEqual(expect.objectContaining({
      type: 'grant_request:opened', payload: expect.objectContaining({ requestId }),
    })));
    const listed = frames(await connect()).find((f) => f.type === 'snapshot').payload.grantRequests;
    expect(listed).toContainEqual(expect.objectContaining({ requestId, toolName, actions: ['connection.manage'], answers: ['allow_once', 'decline'] }));
    // A real authenticated phone request, intentionally without reviewedDigest.
    const answer = await send('POST', '/api/v1/mobile/commands', {
      version: 1, epoch, commandId: `cmd_phone_connection_${toolName}`, type: 'grant.answer', requestId, answer: 'allow_once',
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ status: 'completed', result: { requestId, answer: 'allow_once' } });
    await eventually(() => expect(frames(ws)).toContainEqual(expect.objectContaining({
      type: 'grant_request:resolved', payload: expect.objectContaining({ requestIds: [requestId], outcome: 'answered' }),
    })));
    expect(frames(await connect()).find((f) => f.type === 'snapshot').payload.grantRequests).toEqual([]);
    resetWorld();
  });

  it('provider control v2 uses explicit intent, saved wake preconditions and immutable creation receipts', async () => {
    resetWorld(); W.guidedAvailable = true; W.providerV2Calls = 0; W.providerV2Identity = null; W.providerV2Mode = 'created'; W.providerV2Efforts = ['low', 'high'];
    W.running.delete('durable_term');
    const config = Object.values(W.durables).flat().find((a: any) => a.id === 'durable_term')!;
    delete config.orchestrator; config.model = 'fixture-current-model'; config.effort = 'high';
    const inheritedPreview = await command('v2: inherited saved choice', { type: 'agent.providerPreview', agentId: config.id, provider: 'claude-code', contractVersion: 2 }, { commandId: 'provider-v2-inherited-preview' });
    expect(inheritedPreview.body.result.contract.saved).toMatchObject({ providerOverride: null, model: { value: 'fixture-current-model', source: 'agent' } });
    const inheritedAlready = await command('v2: inherited already selected', { type: 'agent.providerChange', agentId: config.id, provider: 'claude-code', contractVersion: 2, expectedState: inheritedPreview.body.result.expectedState }, { commandId: 'provider-v2-inherited-already' });
    expect(inheritedAlready.body.result.contract.saved.providerOverride).toBeNull();
    expect(inheritedAlready.body.result.nextWake).toMatchObject({ state: 'blocked', code: 'provider_start_unsupported' });
    const freshUnsupportedPreview = await command('v2: fresh unsupported-start observation', { type: 'agent.providerPreview', agentId: config.id, provider: 'claude-code', contractVersion: 2 }, { commandId: 'provider-v2-unsupported-start-preview' });
    const unsupportedStart = await command('v2: unsupported start lane', { type: 'agent.start', agentId: config.id, contractVersion: 2, expectedProvider: 'claude-code', expectedState: freshUnsupportedPreview.body.result.expectedState, expectedNextWake: inheritedAlready.body.result.contract.saved }, { commandId: 'provider-v2-unsupported-start' });
    expect(unsupportedStart.body.error.code).toBe('provider_start_unsupported');
    const beforeClaudeAlias = structuredClone(config);
    const claudeAliasRequest = { type: 'agent.providerPreview', agentId: config.id, provider: 'claude-code', contractVersion: 2, model: { kind: 'selected', id: 'fixture-current-model[1m]' }, effort: 'high' };
    const claudeAliasPreview = await command('v2: existing Claude suffix policy preview', claudeAliasRequest, { commandId: 'provider-v2-claude-authorized-alias-preview' });
    expect(claudeAliasPreview.body.result.blocked).toBeNull();
    const claudeAliasApply = await command('v2: existing Claude policy persists unchanged alias', { ...claudeAliasRequest, type: 'agent.providerChange', expectedState: claudeAliasPreview.body.result.expectedState }, { commandId: 'provider-v2-claude-authorized-alias-apply' });
    expect(claudeAliasApply.body.result.contract.saved.model.value).toBe('fixture-current-model[1m]'); expect(config.model).toBe('fixture-current-model[1m]');
    expect(claudeAliasApply.body.result.nextWake.state).toBe('blocked'); // This unmanaged lane cannot use Start v2.
    for (const key of Object.keys(config)) delete config[key]; Object.assign(config, beforeClaudeAlias);
    config.orchestrator = 'claude-code'; config.managed = { version: 1, blocks: [], skills: [], mcps: [] }; config.runtimeMode = 'terminal';
    const preview = await command('v2: preview', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2 }, { commandId: 'provider-v2-preview' });
    expect(preview.body.result).toMatchObject({ canSave: true, contract: { version: 2, target: { agentId: config.id }, result: { persisted: false, started: false } } });
    const applied = await command('v2: apply', { type: 'agent.providerChange', agentId: config.id, provider: 'codex-cli', contractVersion: 2, expectedState: preview.body.result.expectedState }, { commandId: 'provider-v2-apply' });
    expect(applied.body.result).toMatchObject({ status: 'changed', nextWake: { state: 'ready' }, contract: { saved: { provider: 'codex-cli' }, result: { persisted: true, started: false } } });
    const alreadyPreview = await command('v2: already preview', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2 }, { commandId: 'provider-v2-preview-current' });
    const already = await command('v2: already selected', { type: 'agent.providerChange', agentId: config.id, provider: 'codex-cli', contractVersion: 2, expectedState: alreadyPreview.body.result.expectedState }, { commandId: 'provider-v2-already' });
    expect(already.body.result).toMatchObject({ status: 'already_selected', contract: { result: { persisted: true, started: false } } });
    const windowsBefore = structuredClone(config); const windowsFlushes = W.providerV2Flushes; const windowsWrites = W.providerV2Writes; const windowsSpawns = W.providerV2Calls;
    W.providerPlatform = 'win32';
    const windowsCapabilities = await send('GET', '/api/v1/mobile/capabilities');
    if (windowsCapabilities.body.routes) windowsCapabilities.body.routes.port = 7432; // Match the existing capability fixture's OS-port normalization.
    expect(windowsCapabilities.body.providerControl.version).toBe(1);
    expect(windowsCapabilities.body.providerControlV2.managedPlatform).toMatchObject({ current: 'win32', supported: false });
    const windowsHistoricalApplyReplay = await command('v2: historical supported-host Apply replay is not new authority', { type: 'agent.providerChange', agentId: config.id, provider: 'codex-cli', contractVersion: 2, expectedState: preview.body.result.expectedState }, { commandId: 'provider-v2-apply' });
    expect(windowsHistoricalApplyReplay).toEqual(applied);
    const windowsPreview = await command('v2: Windows managed preview refused', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2 }, { commandId: 'provider-v2-windows-preview' });
    const windowsApply = await command('v2: Windows Apply refuses a valid previous supported-host token', { type: 'agent.providerChange', agentId: config.id, provider: 'codex-cli', contractVersion: 2, expectedState: alreadyPreview.body.result.expectedState }, { commandId: 'provider-v2-windows-apply' });
    const windowsStart = await command('v2: Windows Start refuses a previous supported-host token', { type: 'agent.start', agentId: config.id, contractVersion: 2, expectedProvider: 'codex-cli', expectedState: applied.body.result.nextWake.expectedState, expectedNextWake: applied.body.result.contract.saved, resume: false }, { commandId: 'provider-v2-windows-start' });
    for (const receipt of [windowsPreview, windowsApply, windowsStart]) {
      expect(receipt.status).toBe(409); expect(receipt.body).toMatchObject({ status: 'rejected', error: { code: 'managed_platform_unsupported' }, managedPlatform: { current: 'win32', supported: false } });
      expect(receipt.body).not.toHaveProperty('result'); expect(receipt.body).not.toHaveProperty('transition'); expect(receipt.body).not.toHaveProperty('contract');
    }
    expect(config).toEqual(windowsBefore); expect(W.providerV2Flushes).toBe(windowsFlushes); expect(W.providerV2Writes).toBe(windowsWrites); expect(W.providerV2Calls).toBe(windowsSpawns);
    const windowsForgedPlatform = await command('v2: caller cannot forge host platform support', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2, platform: 'darwin' }, { commandId: 'provider-v2-windows-forged-platform' });
    expect(windowsForgedPlatform.body.error.code).toBe('invalid_command');
    const windowsV1Preview = await command('v2: independent v1 preview remains available on Windows', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli' }, { commandId: 'provider-v2-windows-independent-v1' });
    expect(windowsV1Preview.body.result).not.toHaveProperty('contract'); expect(config).toEqual(windowsBefore);
    delete config.managed; delete config.providerTransition;
    const windowsUnmanagedChoice = { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2, model: { kind: 'selected', id: 'fixture-current-model' }, effort: 'high' };
    const windowsUnmanagedPreview = await command('v2: independent Windows unmanaged model preview', windowsUnmanagedChoice, { commandId: 'provider-v2-windows-unmanaged-preview' });
    const windowsUnmanagedApply = await command('v2: independent Windows unmanaged same-provider Apply', { ...windowsUnmanagedChoice, type: 'agent.providerChange', expectedState: windowsUnmanagedPreview.body.result.expectedState }, { commandId: 'provider-v2-windows-unmanaged-apply' });
    expect(windowsUnmanagedApply.body.result).toMatchObject({ status: 'changed', contract: { result: { persisted: true, started: false } }, nextWake: { state: 'blocked', code: 'provider_start_unsupported' } });
    expect(config.model).toBe('fixture-current-model'); expect(config.effort).toBe('high');
    for (const key of Object.keys(config)) delete config[key]; Object.assign(config, windowsBefore);
    W.providerPlatform = 'darwin';
    const windowsRefusals = { note: 'Synthetic Windows platform adapter; zero backend flush/write/spawn counters. Historical supported-host token/capability is not authority. Independent v1/unmanaged controls are separate authorizations, never automatic downgrade/retry.', independentV1Preview: windowsV1Preview, unmanaged: { preview: windowsUnmanagedPreview, apply: windowsUnmanagedApply }, capabilities: { status: windowsCapabilities.status, body: windowsCapabilities.body }, historicalApplyReplay: windowsHistoricalApplyReplay, preview: windowsPreview, apply: windowsApply, start: windowsStart, forgedPlatform: windowsForgedPlatform };
    const selectedRequest = { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2, model: { kind: 'selected', id: 'fixture-current-model' }, effort: 'high' };
    const configBeforeCodexSuffix = structuredClone(config);
    const codexSuffixPreview = await command('v2: unreported Codex suffix is not authorized', { ...selectedRequest, model: { kind: 'selected', id: 'fixture-current-model[1m]' } }, { commandId: 'provider-v2-codex-unreported-suffix' });
    expect(codexSuffixPreview.body.result.blocked).toBe('model_not_offered'); expect(config).toEqual(configBeforeCodexSuffix);
    const codexSuffixApply = await command('v2: unreported Codex suffix apply refused', { ...selectedRequest, type: 'agent.providerChange', model: { kind: 'selected', id: 'fixture-current-model[1m]' }, expectedState: codexSuffixPreview.body.result.expectedState }, { commandId: 'provider-v2-codex-unreported-suffix-apply' });
    expect(codexSuffixApply.body.error.code).toBe('model_not_offered'); expect(config).toEqual(configBeforeCodexSuffix); expect(W.providerV2Calls).toBe(0);
    const selectedPreview = await command('v2: selected model preview', selectedRequest, { commandId: 'provider-v2-selected-preview' });
    const selectedApply = await command('v2: selected model apply', { ...selectedRequest, type: 'agent.providerChange', expectedState: selectedPreview.body.result.expectedState }, { commandId: 'provider-v2-selected-apply' });
    expect(selectedApply.body.result.contract.saved.model).toEqual({ value: 'fixture-current-model', source: 'agent' });
    const fields = { type: 'agent.start', agentId: config.id, contractVersion: 2, resume: false, expectedProvider: 'codex-cli', expectedState: selectedApply.body.result.nextWake.expectedState, expectedNextWake: selectedApply.body.result.contract.saved };
    W.providerV2Efforts = ['low'];
    const catalogStale = await command('v2: catalog drift', fields, { commandId: 'provider-v2-catalog-stale' });
    expect(catalogStale.body.error.code).toBe('stale_state'); expect(W.providerV2Calls).toBe(0); W.providerV2Efforts = ['low', 'high'];
    config.model = 'changed-after-apply';
    const stale = await command('v2: stale wake', fields, { commandId: 'provider-v2-stale-start' });
    expect(stale.body.error.code).toBe('stale_state'); expect(W.providerV2Calls).toBe(0); config.model = 'fixture-current-model';
    W.providerV2BeforeSpawn = () => { W.providerV2Efforts = ['low', 'high', 'extra']; };
    const startAdmissionDrift = await command('v2: original-token drift at spawn admission', fields, { commandId: 'provider-v2-original-token-drift' });
    console.log('provider-v2 original witness control', JSON.stringify({ status: startAdmissionDrift.status, error: startAdmissionDrift.body.error?.code ?? null, createdIdentity: W.providerV2Identity, targetRunning: W.running.has(config.id) }));
    expect(startAdmissionDrift.body.error?.code).toBe('stale_state');
    expect(W.providerV2Identity).toBeNull(); expect(W.running.has(config.id)).toBe(false);
    W.providerV2BeforeSpawn = undefined; W.providerV2Efforts = ['low', 'high']; W.providerV2Calls = 0;
    const started = await command('v2: observed creation', fields, { commandId: 'provider-v2-start' });
    expect(started.body.result.contract).toMatchObject({ result: { status: 'start_acknowledged', configuration: 'verified_at_start', configPersistedByStart: false }, start: { creation: 'observed', providerSelection: 'codex-cli', evidence: 'pty_created' }, running: { model: null, effort: null } });
    const replay = await command('v2: lost-response replay', fields, { commandId: 'provider-v2-start' });
    expect(replay).toEqual(started); expect(W.providerV2Calls).toBe(1);
    const running = await command('v2: already running', fields, { commandId: 'provider-v2-already-running' });
    expect(running.body.error.code).toBe('agent_already_running'); expect(W.providerV2Calls).toBe(1);
    W.running.delete(config.id); W.providerV2Mode = 'post_fail';
    const failed = await command('v2: post-create failure', fields, { commandId: 'provider-v2-post-failure' });
    expect(failed.body.contract).toMatchObject({ result: { status: 'failed_after_creation' }, start: { creation: 'observed' } });
    expect(await command('v2: failed replay', fields, { commandId: 'provider-v2-post-failure' })).toEqual(failed); expect(W.providerV2Calls).toBe(2);
    W.running.delete(config.id); W.providerV2Mode = 'pre_fail';
    const refused = await command('v2: no runtime created', fields, { commandId: 'provider-v2-pre-failure' });
    expect(refused.body.contract).toMatchObject({ result: { status: 'refused_before_creation' }, start: { creation: 'not_observed', providerSelection: null }, running: { state: 'not_running' } });
    W.providerV2Mode = 'exit';
    const exited = await command('v2: immediate exit', fields, { commandId: 'provider-v2-immediate-exit' });
    expect(exited.body.result.contract).toMatchObject({ start: { creation: 'observed' }, running: { state: 'not_running' } });
    const defaultRequest = { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2, model: { kind: 'provider_default' }, effort: null };
    const defaultPreview = await command('v2: explicit provider default', defaultRequest, { commandId: 'provider-v2-default-preview' });
    const defaultApply = await command('v2: apply explicit default', { ...defaultRequest, type: 'agent.providerChange', expectedState: defaultPreview.body.result.expectedState }, { commandId: 'provider-v2-default-apply' });
    expect(defaultApply.body.result.contract.saved).toMatchObject({ model: { value: null, source: 'provider_default' }, effort: { value: null, source: 'provider_default' } });
    const sameCommandChangedPayload = await command('v2: changed payload under same id', { ...defaultRequest, type: 'agent.providerChange', effort: 'low', expectedState: defaultPreview.body.result.expectedState }, { commandId: 'provider-v2-default-apply' });
    expect(sameCommandChangedPayload.body.error.code).toBe('command_conflict');
    const epochLost = await command('v2: prior host epoch', fields, { commandId: 'provider-v2-epoch-loss', epoch: 'previous-provider-host-epoch' });
    expect(epochLost.body.error.code).toBe('epoch_mismatch');
    const savedDefaultsPreview = await command('v2: same nullable saved defaults', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2 }, { commandId: 'provider-v2-default-generation-preview' });
    W.projectDefaults = { testCommand: 'changed-default-generation' };
    const staleApplyDefaults = await command('v2: stale apply default generation', { type: 'agent.providerChange', agentId: config.id, provider: 'codex-cli', contractVersion: 2, expectedState: savedDefaultsPreview.body.result.expectedState }, { commandId: 'provider-v2-stale-default-apply' });
    expect(staleApplyDefaults.body.error.code).toBe('stale_state'); W.projectDefaults = {};
    const unsupported: Record<string, unknown> = {};
    config.runtimeMode = 'chat';
    unsupported.chat = await command('v2: unsupported chat', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2 }, { commandId: 'provider-v2-chat' });
    expect((unsupported.chat as any).body.result.blocked).toBe('incompatible_runtime'); config.runtimeMode = 'terminal';
    config.managed.skills = ['fixture-skill'];
    unsupported.skills = await command('v2: unsupported skills', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2 }, { commandId: 'provider-v2-skills' });
    expect((unsupported.skills as any).body.result.blocked).toBe('managed_delivery_unsupported'); config.managed.skills = [];
    W.providerV2Wrapper = { binary: 'fixture-wrapper', separator: '--', orchestratorMap: { 'codex-cli': { subcommand: 'codex' } } };
    unsupported.wrapper = await command('v2: unsupported wrapper', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2 }, { commandId: 'provider-v2-wrapper' });
    expect((unsupported.wrapper as any).body.result.blocked).toBe('managed_delivery_unsupported'); W.providerV2Wrapper = undefined;
    config.contextWindow = 'fixture-current-context';
    const contextReview = await command('v2: model change requires context review', selectedRequest, { commandId: 'provider-v2-context-review' });
    expect(contextReview.body.result.blocked).toBe('context_choice_requires_review'); delete config.contextWindow;
    const catalogEvidence: Record<string, unknown> = {};
    for (const state of ['fallback', 'unavailable', 'expired'] as const) {
      W.providerV2Catalog = state;
      const sample = await command(`v2: ${state} catalog selection refused`, selectedRequest, { commandId: `provider-v2-catalog-${state}` });
      expect(sample.body.result.blocked).toBe(`model_catalog_${state === 'expired' ? 'stale' : state}`);
      catalogEvidence[state] = sample;
    }
    W.providerV2Catalog = 'current';
    const malformedV2 = await command('v2: malformed tagged selection', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2, model: 'default' }, { commandId: 'provider-v2-malformed' });
    const unsupportedVersion = await command('v2: unsupported contract version', { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 3 }, { commandId: 'provider-v2-unsupported-version' });
    expect(malformedV2.body.error.code).toBe('invalid_command'); expect(unsupportedVersion.body.error.code).toBe('unsupported_version');
    const deniedPreview = await command('v2: pre-denial preview', selectedRequest, { commandId: 'provider-v2-pre-denial' });
    const pairedBeforeDenial = W.peers.get('mobile-fixture-identity');
    W.providerV2BeforeEffect = () => W.peers.delete('mobile-fixture-identity');
    const authorityDenied = await command('v2: authority revoked at commit', { ...selectedRequest, type: 'agent.providerChange', expectedState: deniedPreview.body.result.expectedState }, { commandId: 'provider-v2-authority-denied' });
    W.providerV2BeforeEffect = undefined; W.peers.set('mobile-fixture-identity', pairedBeforeDenial);
    expect(authorityDenied.body.error.code).toBe('authorization_revoked');
    const blockedSavePreview = await command('v2: save before blocked wake', selectedRequest, { commandId: 'provider-v2-blocked-save-preview' });
    W.providerV2AfterCommit = () => { W.providerV2Efforts = ['low']; };
    const persistedSaveBlocked = await command('v2: persisted save blocked next wake', { ...selectedRequest, type: 'agent.providerChange', expectedState: blockedSavePreview.body.result.expectedState }, { commandId: 'provider-v2-blocked-save' });
    W.providerV2AfterCommit = undefined; W.providerV2Efforts = ['low', 'high'];
    expect(persistedSaveBlocked.body.result).toMatchObject({ contract: { result: { persisted: true, started: false } }, nextWake: { state: 'blocked' } });
    const unverifiedSavePreview = await command('v2: save before unverified wake', defaultRequest, { commandId: 'provider-v2-unverified-save-preview' });
    W.providerV2AfterCommit = () => { W.providerV2SettingsUnreadable = true; };
    const persistedSaveUnverified = await command('v2: persisted save unverified next wake', { ...defaultRequest, type: 'agent.providerChange', expectedState: unverifiedSavePreview.body.result.expectedState }, { commandId: 'provider-v2-unverified-save' });
    W.providerV2AfterCommit = undefined; W.providerV2SettingsUnreadable = false;
    expect(persistedSaveUnverified.body.result).toMatchObject({ contract: { result: { persisted: true, started: false } }, nextWake: { state: 'blocked', code: 'next_wake_unverified' } });
    const savedReadPreview = await command('v2: save before postcommit saved read failure', selectedRequest, { commandId: 'provider-v2-read-failure-preview' });
    W.providerV2AfterCommit = () => { W.providerV2SavedReadFailed = true; };
    const postcommitSavedReadFailure = await command('v2: acknowledged save with postcommit read failure', { ...selectedRequest, type: 'agent.providerChange', expectedState: savedReadPreview.body.result.expectedState }, { commandId: 'provider-v2-read-failure' });
    W.providerV2AfterCommit = undefined; W.providerV2SavedReadFailed = false;
    expect(postcommitSavedReadFailure.body.result).toMatchObject({ status: 'changed', contract: { saved: { model: { value: 'fixture-current-model', source: 'agent' } }, result: { persisted: true, started: false } }, nextWake: { state: 'blocked', code: 'next_wake_unverified' } });
    expect(postcommitSavedReadFailure.body.result.nextWake).not.toHaveProperty('expectedState');
    const observerFailurePreview = await command('v2: save before postcommit observer failure', defaultRequest, { commandId: 'provider-v2-observer-failure-preview' });
    W.providerV2AfterCommit = () => { throw new Error('Fixture postcommit observer failed'); };
    const postcommitObserverFailure = await command('v2: acknowledged save with postcommit observer failure', { ...defaultRequest, type: 'agent.providerChange', expectedState: observerFailurePreview.body.result.expectedState }, { commandId: 'provider-v2-observer-failure' });
    W.providerV2AfterCommit = undefined;
    expect(postcommitObserverFailure.body.result).toMatchObject({ contract: { result: { persisted: true, started: false } }, nextWake: { state: 'blocked', code: 'next_wake_unverified' } });
    const conflictPreview = await command('v2: save before acknowledged provider conflict', selectedRequest, { commandId: 'provider-v2-ack-conflict-preview' });
    W.providerV2BeforeAck = () => { config.orchestrator = 'claude-code'; };
    const acknowledgedProviderConflict = await command('v2: acknowledged saved provider differs from request', { ...selectedRequest, type: 'agent.providerChange', expectedState: conflictPreview.body.result.expectedState }, { commandId: 'provider-v2-ack-conflict' });
    W.providerV2BeforeAck = undefined; config.orchestrator = 'codex-cli';
    expect(acknowledgedProviderConflict.body.transition).toMatchObject({ status: 'committed_state_conflict', persisted: true, requestedSelectionSaved: false, savedProvider: 'claude-code', saved: { provider: 'claude-code', providerOverride: 'claude-code' }, nextWake: 'fresh_read_and_review_required' });
    expect(acknowledgedProviderConflict.body).not.toHaveProperty('result');
    const inheritedConflictPreview = await command('v2: save before removed provider override', defaultRequest, { commandId: 'provider-v2-ack-inherited-preview' });
    W.providerV2BeforeAck = () => { delete config.orchestrator; };
    const acknowledgedInheritedUnknown = await command('v2: acknowledged inherited provider unverified', { ...defaultRequest, type: 'agent.providerChange', expectedState: inheritedConflictPreview.body.result.expectedState }, { commandId: 'provider-v2-ack-inherited' });
    W.providerV2BeforeAck = undefined; config.orchestrator = 'codex-cli';
    expect(acknowledgedInheritedUnknown.body.transition).toMatchObject({ status: 'committed_state_conflict', persisted: true, requestedSelectionSaved: false, savedProvider: null, saved: null, savedOverrides: { provider: null }, nextWake: 'fresh_read_and_review_required' });
    const beforeIntentControls = structuredClone(config);
    const callsBeforeIntentControls = W.providerV2Calls;
    const restoreIntentConfig = () => { for (const key of Object.keys(config)) delete config[key]; Object.assign(config, structuredClone(beforeIntentControls)); };
    const acknowledgedIntentConflicts: Record<string, unknown> = {};
    for (const control of [
      { name: 'model_value', original: { model: 'fixture-current-model', effort: 'low' }, selection: selectedRequest, ack: { model: 'fixture-current-other-model' }, conflict: 'model' },
      { name: 'model_source', original: { model: 'fixture-current-model', effort: 'low' }, selection: selectedRequest, ack: { model: undefined }, conflict: 'model' },
      { name: 'effort_value', original: { model: 'fixture-current-model', effort: 'high' }, selection: selectedRequest, ack: { effort: 'low' }, conflict: 'effort' },
      { name: 'effort_source', original: { model: 'fixture-current-model', effort: 'high' }, selection: selectedRequest, ack: { effort: undefined }, conflict: 'effort' },
      { name: 'model_default_clear', original: {}, selection: defaultRequest, ack: { model: 'fixture-current-other-model' }, conflict: 'model' },
      { name: 'effort_default_clear', original: {}, selection: defaultRequest, ack: { effort: 'high' }, conflict: 'effort' },
      { name: 'context_reset', original: { orchestrator: 'claude-code' }, selection: defaultRequest, ack: { contextWindow: 'external-context' }, conflict: 'contextWindow' },
      { name: 'routing_reset', original: { orchestrator: 'claude-code' }, selection: defaultRequest, ack: { routing: { reason: 'external' } }, conflict: 'routing' },
      { name: 'resume_reset', original: { orchestrator: 'claude-code' }, selection: defaultRequest, ack: { lastSessionId: 'external-native' }, conflict: 'resumePointer' },
      { name: 'history_retention', original: { sessionHistory: [{ sessionId: 'retained-native', orchestrator: 'codex-cli' }] }, selection: selectedRequest, ack: { sessionHistory: [] }, conflict: 'history' },
      { name: 'marker_retention', original: {}, selection: selectedRequest, ack: { providerTransition: undefined }, conflict: 'managedTransition' },
    ]) {
      restoreIntentConfig(); Object.assign(config, control.original);
      const preview = await command(`v2: preview reviewed ${control.name}`, control.selection, { commandId: `provider-v2-intent-${control.name}-preview` });
      expect(preview.body.result.blocked).toBeNull();
      W.providerV2BeforeAck = () => { for (const [key, value] of Object.entries(control.ack)) { if (value === undefined) delete config[key]; else config[key] = value; } };
      const apply = await command(`v2: acknowledged lost ${control.name}`, { ...control.selection, type: 'agent.providerChange', expectedState: preview.body.result.expectedState }, { commandId: `provider-v2-intent-${control.name}-apply` });
      W.providerV2BeforeAck = undefined;
      if (control.name === 'model_value') console.log('provider-v2 reviewed intent control', JSON.stringify({ status: apply.status, nextWake: apply.body.result?.nextWake?.state ?? null, savedModel: apply.body.result?.contract?.saved?.model?.value ?? apply.body.transition?.saved?.model?.value ?? null, requestedModel: selectedRequest.model.id }));
      expect(apply.status).toBe(409);
      if (['context_reset', 'routing_reset', 'resume_reset', 'history_retention', 'marker_retention'].includes(control.name)) expect(apply.body.transition.saved).toEqual(apply.body.transition.proposed);
      else expect(apply.body.transition.saved).not.toEqual(apply.body.transition.proposed);
      expect(apply.body.transition).toMatchObject({ status: 'committed_state_conflict', persisted: true, requestedSelectionSaved: false, conflicts: expect.arrayContaining([control.conflict]), nextWake: 'fresh_read_and_review_required' });
      expect(apply.body).not.toHaveProperty('result');
      expect(apply.body.transition).not.toHaveProperty('expectedState');
      expect(W.running.has(config.id)).toBe(false); expect(W.providerV2Calls).toBe(callsBeforeIntentControls);
      acknowledgedIntentConflicts[control.name] = { preview, apply };
    }
    restoreIntentConfig();
    const beforeLegacyDefault = structuredClone(config);
    config.model = 'default'; config.effort = 'high'; config.routing = { reason: 'legacy-default' };
    const untouchedLegacyDefault = structuredClone(config);
    const omittedLegacyRequest = { type: 'agent.providerPreview', agentId: config.id, provider: 'codex-cli', contractVersion: 2 };
    const omittedLegacyPreview = await command('v2: omitted legacy stored default', omittedLegacyRequest, { commandId: 'provider-v2-legacy-default-omitted-preview' });
    const omittedLegacyAlready = await command('v2: no-op keeps raw legacy default and effort', { ...omittedLegacyRequest, type: 'agent.providerChange', expectedState: omittedLegacyPreview.body.result.expectedState }, { commandId: 'provider-v2-legacy-default-omitted-apply' });
    expect(omittedLegacyAlready.body.result.status).toBe('already_selected'); expect(config).toEqual(untouchedLegacyDefault);
    const legacyDefaultRequest = { ...omittedLegacyRequest, model: { kind: 'provider_default' } };
    const legacyClearPreview = await command('v2: explicit legacy stored default clear preview', legacyDefaultRequest, { commandId: 'provider-v2-legacy-default-clear-preview' });
    expect(legacyClearPreview.body.result.settingsReset).toEqual(expect.arrayContaining(['model', 'effort', 'routing']));
    const legacyClearApply = await command('v2: explicit legacy stored default clear apply', { ...legacyDefaultRequest, type: 'agent.providerChange', expectedState: legacyClearPreview.body.result.expectedState }, { commandId: 'provider-v2-legacy-default-clear-apply' });
    expect(legacyClearApply.body.result.contract.saved).toEqual(legacyClearPreview.body.result.contract.proposed);
    expect(config.effort).toBeUndefined(); expect(config.routing).toBeUndefined(); expect(config.model).toBeUndefined();
    config.model = 'default'; config.effort = 'high'; config.routing = { reason: 'legacy-default' };
    const retainedLegacyRequest = { ...legacyDefaultRequest, effort: 'high' };
    const retainedLegacyPreview = await command('v2: explicit effort after legacy model clear preview', retainedLegacyRequest, { commandId: 'provider-v2-legacy-default-effort-preview' });
    const retainedLegacyApply = await command('v2: explicit effort after legacy model clear apply', { ...retainedLegacyRequest, type: 'agent.providerChange', expectedState: retainedLegacyPreview.body.result.expectedState }, { commandId: 'provider-v2-legacy-default-effort-apply' });
    expect(retainedLegacyApply.body.result.contract.saved).toEqual(retainedLegacyPreview.body.result.contract.proposed); expect(config.effort).toBe('high'); expect(config.model).toBeUndefined();
    config.model = 'default'; W.providerV2Efforts = ['high'];
    const unsupportedLegacyEffort = await command('v2: legacy alias does not admit unsupported new effort', { ...omittedLegacyRequest, effort: 'low' }, { commandId: 'provider-v2-legacy-default-unsupported-effort' });
    expect(unsupportedLegacyEffort.body.result.blocked).toBe('effort_not_offered'); W.providerV2Efforts = ['low', 'high'];
    const invalidSelectedDefault = await command('v2: selected legacy sentinel invalid on wire', { ...omittedLegacyRequest, model: { kind: 'selected', id: 'default' } }, { commandId: 'provider-v2-legacy-default-invalid-selection' });
    expect(invalidSelectedDefault.body.error.code).toBe('invalid_command');
    config.model = 'not-in-current-catalog'; delete config.effort;
    const unsupportedStoredConcrete = await command('v2: preserved concrete selection still needs current catalog', omittedLegacyRequest, { commandId: 'provider-v2-legacy-concrete-unsupported' });
    expect(unsupportedStoredConcrete.body.result.blocked).toBe('model_not_offered');
    const legacyDefaultStored = { omittedPreview: omittedLegacyPreview, omittedAlready: omittedLegacyAlready, clearPreview: legacyClearPreview, clearApply: legacyClearApply, retainedEffortPreview: retainedLegacyPreview, retainedEffortApply: retainedLegacyApply, unsupportedEffort: unsupportedLegacyEffort, invalidSelectedDefault, unsupportedStoredConcrete };
    for (const key of Object.keys(config)) delete config[key]; Object.assign(config, beforeLegacyDefault);
    const rejectedSavePreview = await command('v2: fresh preview before rejected save', selectedRequest, { commandId: 'provider-v2-retained-preview' });
    W.providerV2CommitError = true; W.providerV2RetainPreparation = true;
    const retainedPreparation = await command('v2: rejected apply with retained preparation', { ...selectedRequest, type: 'agent.providerChange', expectedState: rejectedSavePreview.body.result.expectedState }, { commandId: 'provider-v2-retained-preparation' });
    expect(retainedPreparation.body.transition).toMatchObject({ persisted: false, savedUnchanged: true, nativePreparation: 'may_remain', nextWake: 'fresh_read_and_review_required' });
    W.providerV2CommitError = false; W.providerV2RetainPreparation = false;
    const uncertainSavePreview = await command('v2: fresh preview before uncertain save', selectedRequest, { commandId: 'provider-v2-uncertain-preview' });
    W.providerV2CommitError = true; W.providerV2RetainPreparation = true; W.providerV2BeforeEffect = () => { W.providerV2PrimaryReadable = false; };
    const unverifiedPersistence = await command('v2: uncertain apply persistence', { ...selectedRequest, type: 'agent.providerChange', expectedState: uncertainSavePreview.body.result.expectedState }, { commandId: 'provider-v2-uncertain-persistence' });
    expect(unverifiedPersistence.body.transition).toMatchObject({ persisted: null, savedUnchanged: null, historyRetained: null, nativePreparation: 'may_remain', nextWake: 'fresh_read_and_review_required' });
    W.providerV2CommitError = false; W.providerV2RetainPreparation = false; W.providerV2BeforeEffect = undefined; W.providerV2PrimaryReadable = true;
    delete config.managed; delete config.providerTransition;
    const legacyPreview = await command('v2: complete v1 preview on new host', { type: 'agent.providerPreview', agentId: config.id, provider: 'claude-code' }, { commandId: 'legacy-on-v2-preview' });
    const legacyApply = await command('v2: complete v1 apply on new host', { type: 'agent.providerChange', agentId: config.id, provider: 'claude-code', expectedState: legacyPreview.body.result.expectedState }, { commandId: 'legacy-on-v2-apply' });
    const legacyStart = await command('v2: complete v1 start on new host', { type: 'agent.start', agentId: config.id, expectedProvider: 'claude-code', resume: false }, { commandId: 'legacy-on-v2-start' });
    expect(legacyApply.body.result.status).toBe('changed'); expect(legacyApply.body.result).not.toHaveProperty('contract'); expect(legacyStart.body.result).not.toHaveProperty('contract');
    // Execute the actual supplied-base validator/service, rather than the new host's version check.
    // Synthetic authenticated transport; no old host binary or installed client is exercised.
    const oldService = new V1HostCommandService(() => NOW);
    const oldCapabilities = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, '..', 'provider-control-v1-capabilities.json'), 'utf8'));
    expect(oldCapabilities.response.body).not.toHaveProperty('providerControlV2');
    expect(oldCapabilities.response.body).not.toHaveProperty('providerStartV2');
    let oldHandlerCalls = 0;
    const oldRequest = async (request: Record<string, unknown>, commandId: string) => {
      const envelope = { version: 1, commandId, epoch: oldService.epoch, ...request };
      const response = await oldService.execute('fixture-authenticated-peer', envelope, async () => { oldHandlerCalls++; return {}; });
      expect(response.statusCode).toBe(400); expect(response.body.error?.code).toBe('invalid_command');
      return { request: { ...envelope, epoch: 'supplied-base-host-epoch' }, response: { status: response.statusCode, body: { ...response.body, epoch: 'supplied-base-host-epoch' } } };
    };
    const oldHost = { sourceBase: 'cab7f509564c395df1c0fd7869bd04812c91cb97', evidence: 'Frozen actual v1 validator/service and capabilities; synthetic transport, no installed binary',
      capabilities: { ...oldCapabilities, response: { ...oldCapabilities.response, body: { ...oldCapabilities.response.body, epoch: 'supplied-base-host-epoch' } } },
      expectedClientState: 'v2_unsupported_do_not_send_or_downgrade',
      explicitV2Apply: await oldRequest({ ...selectedRequest, type: 'agent.providerChange', expectedState: 'not-authorized-on-old-host' }, 'old-host-v2-apply'),
      explicitV2Start: await oldRequest({ type: 'agent.start', agentId: config.id, contractVersion: 2, expectedProvider: 'codex-cli', expectedState: 'not-authorized-on-old-host', expectedNextWake: selectedApply.body.result.contract.saved }, 'old-host-v2-start'), handlerCalls: oldHandlerCalls };
    expect(oldHandlerCalls).toBe(0);
    fixtures.set('provider-control-v2.json', { note: 'Synthetic managed transaction/PTY leaves. Complete opt-in request/receipts. Tokens/epochs are normalized opaque examples; native filesystem and PTY boundary proof are separate unit suites.',
      oldHost, contextReview, catalogEvidence,
      preview, windowsRefusals, claudeAlias: { preview: claudeAliasPreview, apply: claudeAliasApply }, codexSuffixPreview, codexSuffixApply, savedDefaultsPreview, staleApplyDefaults, unsupported, malformedV2, unsupportedVersion, authorityDenied, retainedPreparation, unverifiedPersistence, persistedSaveBlocked, persistedSaveUnverified, postcommitSavedReadFailure, postcommitObserverFailure, acknowledgedProviderConflict, acknowledgedInheritedUnknown, acknowledgedIntentConflicts, legacyDefaultStored, sameCommandChangedPayload, epochLost, legacyOnNewHost: { preview: legacyPreview, apply: legacyApply, start: legacyStart }, inheritedPreview, inheritedAlready, unsupportedStart, applied, selectedPreview, selectedApply, defaultPreview, defaultApply, alreadySelected: already, catalogStale, stale, startAdmissionDrift, started, lostResponseReplay: replay, alreadyRunning: running, failedAfterCreation: failed, refusedBeforeCreation: refused, immediateExit: exited });
    delete config.managed; delete config.providerTransition; W.guidedAvailable = false; W.providerV2Identity = null;
  });

  it('records native restart commands with host-confirmed receipts', async () => {
    resetWorld();
    const managed = await command('accepted', { type: 'agent.restart', agentId: 'durable_term', whenTurnEnds: true }, { commandId: 'restart-managed-contract' });
    expect(managed.body).toMatchObject({ status: 'completed', result: { resumed: true } });
    const dispatcher = await command('accepted', { type: 'dispatcher.restart', scope: 'work' }, { commandId: 'restart-dispatcher-contract' });
    expect(dispatcher.body).toMatchObject({ status: 'completed', result: { work: 'next_start' } });
  });

  it('records handoff offer/respond/cancel DTOs without claiming native transfer or phone runtime acceptance', async () => {
    const actor = { agentId: 'durable_sleepy' }, id = '17551191-93a4-4c8b-82d2-22629701d891';
    const offer = { type: 'handoff.offer', ...actor, to: 'receiver', task: 'Continue the task', brief: 'Goal, remaining work and verification.', mode: 'worktree' };
    expect((await command('synthetic service leaf: offered', offer)).body.status).toBe('completed');
    const asked = await command('synthetic service leaf: Ask remains pending', { ...offer, to: 'needs_human' });
    expect(asked.body).toMatchObject({ status: 'completed', result: { isError: true } });
    expect(JSON.parse(asked.body.result.content[0].text).code).toBe('ask_first');
    await command('reject actor override', { ...offer, from: 'another-actor' });
    await command('synthetic service leaf: accept', { type: 'handoff.respond', ...actor, id, accept: true });
    await command('synthetic service leaf: decline', { type: 'handoff.respond', ...actor, id, accept: false, reason: 'Keep the task here.' });
    await command('reject target on decline', { type: 'handoff.respond', ...actor, id, accept: false, target_agent: 'new_helper' });
    const cancelled = await command('synthetic service leaf: cancellation queued, not receiver-confirmed', { type: 'handoff.cancel', ...actor, id });
    expect(JSON.parse(cancelled.body.result.content[0].text).cancellation_pending).toBe(true);
  });

  it('records phone handoff reads, command availability, and original pairing refusals', async () => {
    const id = '17551191-93a4-4c8b-82d2-22629701d891', agentId = 'durable_sleepy';
    const incomingId = '27551191-93a4-4c8b-82d2-22629701d891';
    const address = { agentId, machine: Array(16).fill('ab').join(':') }, counterpart = { agentId: 'receiver', machine: Array(16).fill('cd').join(':') };
    handoffReads.list.mockImplementation(async (_agent, _project, _query, current) => {
      current(); return { revision: 'a'.repeat(64), handoffs: [{ id, direction: 'outgoing', from: address, to: counterpart, counterpart,
        task: { title: 'Continue task', brief: 'Remaining work and checks.' }, mode: 'worktree', state: 'offered', cancellation_pending: true, blockers: [], transfer: { fileCount: 2, totalBytes: 50 },
        createdAt: NOW - 60_000, updatedAt: NOW }, { id: incomingId, direction: 'incoming', from: counterpart, to: address, counterpart,
        task: { title: 'Review incoming task', brief: 'Continue from the saved offer.' }, mode: 'branch', state: 'offered', cancellation_pending: false, blockers: [],
        createdAt: NOW - 120_000, updatedAt: NOW - 120_000 }], review: { limits: { totalBytes: 1073741824, perFileBytes: 268435456, maxFiles: 10000 }, secretExceptions: { count: 1, reviewOnDesktop: true } } };
    });
    handoffReads.targets.mockImplementation(async (_agent, _query, current) => {
      current(); return { revision: 'b'.repeat(64), offers: [{ value: 'receiver', label: 'Receiver', available: true, requiresApproval: true },
        { value: 'unconnected', label: 'Unconnected', available: false, requiresApproval: false, reason: 'connection_required' }],
      response: { id: incomingId, agents: [{ value: agentId, label: 'Sleepy', available: true, requiresApproval: false }], projects: [] } };
    });
    const paths = [`/api/v1/mobile/agents/${agentId}/handoffs`, `/api/v1/mobile/agents/${agentId}/handoff-targets?id=${incomingId}`];
    const exchange = async (path: string, opts = {}) => ({ request: { method: 'GET', path }, response: await send('GET', path, undefined, opts)
      .then(({ status, body, headers }) => ({ status, body, headers: { 'cache-control': headers?.['cache-control'] } })) });
    const list = await exchange(paths[0]), targets = await exchange(paths[1]);
    expect(list.response.status).toBe(200); expect(targets.response.status).toBe(200);
    expect(list.response.headers['cache-control']).toBe('no-store');
    const originalRich = richContent.enabled;
    richContent.enabled = false;
    try {
      expect((await send('GET', paths[0])).status).toBe(200);
      const caps = (await send('GET', '/api/v1/mobile/capabilities')).body;
      expect(caps.handoffs.enabled).toBe(true); expect(caps.commands).toEqual(expect.arrayContaining(caps.handoffs.commands));
    } finally { richContent.enabled = originalRich; }
    const missing = await exchange('/api/v1/mobile/agents/no_such_agent/handoffs'); expect(missing.response.status).toBe(404);
    const unauthenticated = await exchange(paths[0], { client: null }); expect(unauthenticated.response.status).toBe(403);
    const fingerprint = 'mobile-fixture-identity', original = W.peers.get(fingerprint)!;
    let revoked: Awaited<ReturnType<typeof exchange>>;
    try {
      handoffReads.list.mockImplementationOnce(async (_agent, _project, _query, current) => {
        W.peers.set(fingerprint, { ...original, pairedAt: 'renewed-equal-pin' }); current(); return { private: 'never-published' };
      });
      revoked = await exchange(paths[0]); expect(revoked.response).toMatchObject({ status: 403, body: { error: 'authorization_revoked' } });
    } finally { W.peers.set(fingerprint, original); }
    fixtures.set('handoffs-v1.json', { note: 'Real pinned-mTLS handlers; synthetic handoff read leaf. Native projections, participant filtering and advisory grants have separate unit tests. Poll from a fresh list when its revision changes. No live phone/runtime evidence.', list, targets, missing, unauthenticated, revoked });
  });

  it('records the real phone role view, acknowledgement, GET outcome, stale revision and revoked authority', async () => {
    roleLeaf.mode = 'off'; roleLeaf.generation = 0;
    const path = '/api/v1/group-projects/phone_roles/roles';
    const exchange = async (method: string, route: string, body?: object) => ({ request: { method, path: route, ...(body && { body }) }, response: await send(method, route, body)
      .then(({ status, body, headers }) => ({ status, body, headers: { 'cache-control': headers?.['cache-control'] } })) });
    const view = await exchange('GET', path); expect(view.response.status).toBe(200);
    const change = { version: 1, operation: '43221191-93a4-4c8b-82d2-22629701d891', groupProjectId: 'phone_roles', agentId: 'durable_sleepy',
      role: 'lead', mode: 'ask', revision: view.response.body.revision };
    const acknowledgement = await exchange('POST', path, change);
    expect(acknowledgement.response).toMatchObject({ status: 202, body: { state: 'submitted' } });
    expect(acknowledgement.response.body).not.toHaveProperty('applied');
    const outcome = await exchange('GET', `${path}/operations/${change.operation}`);
    expect(outcome.response.body).toMatchObject({ state: 'settled', applied: true, observed: { lead: 'ask' } });
    roleLeaf.generation++;
    const staleChange = { ...change, operation: '53221191-93a4-4c8b-82d2-22629701d891', mode: 'allow' };
    const staleAcknowledgement = await exchange('POST', path, staleChange);
    const staleOutcome = await exchange('GET', `${path}/operations/${staleChange.operation}`);
    expect(staleAcknowledgement.response.status).toBe(202);
    expect(staleOutcome.response.body).toMatchObject({ applied: false, error: 'group_roles_stale' });
    expect(roleLeaf.mode).toBe('ask');
    const fingerprint = 'mobile-fixture-identity', original = W.peers.get(fingerprint)!;
    let revoked: Awaited<ReturnType<typeof exchange>>;
    try {
      roleLeaf.beforeCapture = () => W.peers.set(fingerprint, { ...original, pairedAt: 'role-pairing-retired' });
      revoked = await exchange('GET', path);
      expect(revoked.response).toMatchObject({ status: 403, body: { error: 'group_roles_authorization_revoked' } });
    } finally { roleLeaf.beforeCapture = undefined; W.peers.set(fingerprint, original); }
    // Opaque HMAC revisions are random per host lifetime; retain their shape and reuse relationship.
    const normalizeRevision = (value: unknown): unknown => typeof value === 'string' ? value === change.revision ? 'a'.repeat(64) : value
      : Array.isArray(value) ? value.map(normalizeRevision) : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeRevision(v)])) : value;
    fixtures.set('group-roles-v1.json', normalizeRevision({ note: 'Real pinned-mTLS role handlers and role protocol; only native capture/apply leaves are synthetic. Ask remains Ask. POST acknowledgement never implies success; stale revision is reported by the original operation GET. Random view revision normalized consistently.',
      view, acknowledgement, outcome, staleAcknowledgement, staleOutcome, revoked }));
  });

  it('declares and records phone paired-computer controls through their existing human protocols', async () => {
    const agentId = 'durable_sleepy', base = `/api/v1/projects/proj_app/agents/${agentId}`;
    const cases: Record<string, unknown> = {};
    const wire = async (method: string, route: string, body?: object) => ({ request: { method, path: route, ...(body && { body }) },
      response: await send(method, route, body).then(({ status, body }) => ({ status, body })) });
    const reviewed = async (name: string, route: string, operations: string, change: object) => {
      const view = await wire('GET', route); expect(view.response.status).toBe(200);
      const body = { revision: view.response.body.revision, ...change };
      const stale = await wire('POST', `${route}/reviews`, { ...body, revision: 'f'.repeat(64) });
      expect(stale.response.status).toBe(409);
      const invalid = await wire('POST', `${route}/reviews`, { ...body, host: 'unselected' }); expect(invalid.response.status).toBe(400);
      const review = await wire('POST', `${route}/reviews`, body); expect(review.response.status).toBe(200);
      const { operation, admission } = review.response.body;
      const submit = await wire('POST', operations, { operation, admission }); expect(submit.response.status).toBe(202);
      let outcome = await wire('GET', `${operations}/${operation}`);
      await eventually(async () => { outcome = await wire('GET', `${operations}/${operation}`); expect(outcome.response.body.state).toBe('settled'); });
      expect(outcome.response.body.applied).toBe(true);
      cases[name] = { view, stale, invalid, review, submit, outcome };
    };
    await reviewed('permissionRules', `${base}/permission-rules`, '/api/v1/agent-permissions/operations', { content: '{"allow":["Bash(git status)"],"deny":[]}' });
    await reviewed('managedSetup', `${base}/managed-setup`, '/api/v1/managed-setup/operations', { setup: controlsSetup });
    await reviewed('newBlock', `${base}/managed-blocks/new`, '/api/v1/managed-parts/operations', { action: 'create', draft: controlsDraft });
    await reviewed('existingBlock', `${base}/managed-blocks/parts/block_example`, '/api/v1/managed-parts/operations', { action: 'update', draft: controlsDraft });
    await reviewed('newTemplate', '/api/v1/app/managed-templates/new', '/api/v1/managed-templates/operations', { action: 'create', draft: controlsTemplate });
    await reviewed('existingTemplate', '/api/v1/app/managed-templates/templates/template_example', '/api/v1/managed-templates/operations', { action: 'save', draft: controlsTemplate });

    const skillPath = `${base}/managed-skills/new`, skillView = await wire('GET', skillPath); expect(skillView.response.status).toBe(200);
    const bytes = Buffer.from(JSON.stringify(controlsSkill)), digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const begin = await wire('POST', `${skillPath}/stages`, { revision: skillView.response.body.revision, bytes: bytes.length, digest }); expect(begin.response.status).toBe(200);
    const stagePath = `${skillPath}/stages/${begin.response.body.session}`;
    const append = await wire('POST', `${stagePath}/chunks`, { offset: 0, data: bytes.toString('base64') }); expect(append.response.status).toBe(200);
    const seal = await wire('POST', `${stagePath}/seal`, {}); expect(seal.response.status).toBe(200);
    const status = await wire('GET', stagePath); expect(status.response.body.state).toBe('sealed');
    const skillReview = await wire('POST', `${skillPath}/reviews`, { revision: skillView.response.body.revision, action: 'create', stage: { session: begin.response.body.session, digest } }); expect(skillReview.response.status).toBe(200);
    const { operation: skillOperation, admission: skillAdmission } = skillReview.response.body;
    const skillSubmit = await wire('POST', '/api/v1/managed-skills/operations', { operation: skillOperation, admission: skillAdmission }); expect(skillSubmit.response.status).toBe(202);
    let skillOutcome = await wire('GET', `/api/v1/managed-skills/operations/${skillOperation}`);
    await eventually(async () => { skillOutcome = await wire('GET', `/api/v1/managed-skills/operations/${skillOperation}`); expect(skillOutcome.response.body.state).toBe('settled'); });
    expect(skillOutcome.response.body.applied).toBe(true);
    const existingSkillPath = `${base}/managed-skills/parts/skill_example`, existingSkill = await wire('GET', existingSkillPath); expect(existingSkill.response.status).toBe(200);
    const readStage = `${existingSkillPath}/stages/${existingSkill.response.body.payload.session}`;
    const chunk = await wire('GET', `${readStage}/chunks?offset=0`); expect(chunk.response.status).toBe(200);
    const discard = await wire('POST', `${readStage}/discard`, {}); expect(discard.response.status).toBe(200);
    cases.managedSkills = { view: skillView, begin, append, seal, status, review: skillReview, submit: skillSubmit, outcome: skillOutcome, existingSkill, chunk, discard };

    const helperPath = `${base}/helper-template`, helperView = await wire('GET', helperPath); expect(helperView.response.status).toBe(200);
    const helperChange = { revision: helperView.response.body.revision, expected: null, value: 'chosen' };
    const helperReview = await wire('POST', `${helperPath}/reviews`, helperChange); expect(helperReview.response.status).toBe(200);
    const helperSubmit = await wire('POST', '/api/v1/agent-helper-template/operations', helperReview.response.body); expect(helperSubmit.response.status).toBe(202);
    let helperOutcome = await wire('GET', `/api/v1/agent-helper-template/operations/${helperReview.response.body.operation}`);
    await eventually(async () => { helperOutcome = await wire('GET', `/api/v1/agent-helper-template/operations/${helperReview.response.body.operation}`); expect(helperOutcome.response.body.state).toBe('settled'); });
    expect(helperOutcome.response.body.applied).toBe(true);
    const helperStale = await wire('POST', `${helperPath}/reviews`, { ...helperChange, revision: 'f'.repeat(64) }); expect(helperStale.response.status).toBe(409);
    cases.helperTemplate = { view: helperView, review: helperReview, submit: helperSubmit, outcome: helperOutcome, stale: helperStale };

    const helperSettingsView = await wire('GET', '/api/v1/helper-settings'); expect(helperSettingsView.response.status).toBe(200);
    const helperAdmission = await wire('GET', '/api/v1/helper-settings/admission'); expect(helperAdmission.response.status).toBe(200);
    const helperSettingsSubmit = await wire('POST', '/api/v1/helper-settings/operations', { ...helperAdmission.response.body, change: { key: 'globalHelperCap', expected: 4, value: 5 } }); expect(helperSettingsSubmit.response.status).toBe(200);
    const helperSettingsOutcome = await wire('GET', `/api/v1/helper-settings/operations/${helperAdmission.response.body.operation}`); expect(helperSettingsOutcome.response.body.state).toBe('completed');
    cases.helperSettings = { view: helperSettingsView, admission: helperAdmission, submit: helperSettingsSubmit, outcome: helperSettingsOutcome };
    cases.managedLibrary = await wire('GET', '/api/v1/app/managed-library?kind=block'); expect((cases.managedLibrary as Awaited<ReturnType<typeof wire>>).response.status).toBe(200);
    cases.launchCatalog = await wire('GET', `${base}/launch-catalog`); expect((cases.launchCatalog as Awaited<ReturnType<typeof wire>>).response.status).toBe(200);
    const runtimeView = await wire('GET', `/api/v1/agents/${agentId}/runtime`); expect(runtimeView.response.status).toBe(200);
    const runtimeSave = await wire('POST', `/api/v1/agents/${agentId}/runtime`, { mode: 'chat', expectedRuntime: 'terminal' }); expect(runtimeSave.response.status).toBe(200);
    const runtimeStale = await wire('POST', `/api/v1/agents/${agentId}/runtime`, { mode: 'terminal', expectedRuntime: 'terminal' }); expect(runtimeStale.response).toMatchObject({ status: 409, body: { error: { code: 'stale_state' } } });
    cases.runtime = { view: runtimeView, save: runtimeSave, stale: runtimeStale };
    cases.sessionList = await wire('GET', `/api/v1/agents/${agentId}/sessions?projectId=proj_app`); expect((cases.sessionList as Awaited<ReturnType<typeof wire>>).response.status).toBe(200);
    cases.resume = await wire('POST', `/api/v1/agents/${agentId}/sessions/history-session/resume`, { message: 'Continue this selected session.' }); expect((cases.resume as Awaited<ReturnType<typeof wire>>).response.status).toBe(200);
    const details = await wire('GET', `/api/v1/agents/${agentId}/details`); expect(details.response.status).toBe(200); expect(isRemoteAgentDetails(details.response.body, agentId)).toBe(true);
    cases.details = details;
    const fingerprint = 'mobile-fixture-identity', original = W.peers.get(fingerprint)!;
    try {
      W.peers.set(fingerprint, { ...original, kind: 'desktop' });
      const desktop = await wire('GET', `/api/v1/agents/${agentId}/details`); expect(desktop.response.body).toEqual(details.response.body);
      W.peers.set(fingerprint, original);
      detailsLeaf.beforeRead = () => W.peers.set(fingerprint, { ...original, pairedAt: 'details-retired' });
      cases.detailsRevoked = await wire('GET', `/api/v1/agents/${agentId}/details`);
      expect((cases.detailsRevoked as Awaited<ReturnType<typeof wire>>).response).toMatchObject({ status: 403, body: { error: 'settings_read_refused' } });
    } finally { detailsLeaf.beforeRead = undefined; W.peers.set(fingerprint, original); }
    const caps = (await send('GET', '/api/v1/mobile/capabilities')).body;
    for (const [key, declaration] of Object.entries(MOBILE_PAIRED_CONTROLS)) expect(caps[key]).toEqual(declaration);
    expect(caps.projectFiles.operations.some((op: string) => op.startsWith('save'))).toBe(false);
    cases.largeSaves = { declaration: caps.largeSaves, phoneFileOperations: caps.projectFiles.operations, note: 'Large-save operations are undeclared for phones; this fixture makes no staged-save request.' };
    const opaque = new Map<string, string>();
    const normalize = (value: unknown, key?: string): unknown => {
      if (key === 'expiresInMs') {
        // Real monotonic stage clocks elapse across HTTP requests; fixtures use an illustrative full TTL.
        expect(Number.isSafeInteger(value)).toBe(true); expect(value).toBeGreaterThan(0); expect(value).toBeLessThanOrEqual(300_000);
        return 300_000;
      }
      if ((key === 'revision' || key === 'admission') && typeof value === 'string') {
        if (!opaque.has(value)) opaque.set(value, (opaque.size + 1).toString(16).padStart(64, '0'));
        return opaque.get(value);
      }
      if (Array.isArray(value)) return value.map(v => normalize(v));
      return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, k)])) : value;
    };
    fixtures.set('paired-computer-controls-v1.json', normalize({ note: 'Real pinned-mTLS handlers, host-operation engines, helper protocols and skill staging; native source/apply/session/runtime/Details leaves are synthetic. Opaque revisions/admissions normalized consistently; skill-stage expiresInMs is fixed at an illustrative 300000 (clients use the actual response expiry). No live device or native save proof. Human review/Save remains required; read or admission is not a write.', declarations: MOBILE_PAIRED_CONTROLS, cases }));
  });

  it('records artifact presentation dismiss command cases', async () => {
    resetWorld();
    recordArtifactPresentation({
      agentId: 'durable_chat',
      projectId: 'proj_app',
      presentationId: 'pres_fixture_1',
      artifactId: 'art_fixture_1',
      ownerAgentId: 'durable_chat',
      ownerProjectId: 'proj_app',
      version: 1,
      title: 'Release plan',
      presentedAt: NOW,
    });
    await command(
      'accepted',
      { type: 'agent.artifactPresentation.dismiss', agentId: 'durable_chat', presentationId: 'pres_fixture_1' },
      { commandId: 'artifact-presentation-dismiss-accepted' },
    );
    await command(
      'accepted already dismissed',
      { type: 'agent.artifactPresentation.dismiss', agentId: 'durable_chat', presentationId: 'pres_fixture_1' },
      { commandId: 'artifact-presentation-dismiss-idempotent' },
    );
    await command(
      'agent_not_found',
      { type: 'agent.artifactPresentation.dismiss', agentId: 'missing', presentationId: 'pres_fixture_1' },
      { commandId: 'artifact-presentation-dismiss-not-found' },
    );
    resetArtifactPresentationsForTesting({ keepListeners: true });
  });

  it('every command type has a truthful request and receipt', () => {
    for (const type of MOBILE_COMMAND_TYPES) {
      if (ROUTING_PROFILE && type !== 'helperRouting.update') continue;
      const list = commandFixtures.get(type) ?? [];
      if (type === 'group.create') {
        expect(list).toHaveLength(1); expect(list[0].response).toMatchObject({ status: 202, body: { status: 'pending' } });
        expect(list[0].response.body).not.toHaveProperty('result');
        expect(fixtures.get('group-create-v1.json')).toMatchObject({ recovery: { response: { status: 200, body: { status: 'completed', result: { version: 1 } } } } });
      } else expect(list.some((c) => c.response.body?.status === 'completed'), type).toBe(true);
      fixtures.set(`commands/${type}.json`, { type, cases: list });
    }
    fixtures.set('commands/_common.json', { type: null, cases: commandFixtures.get('_common') });
    // What parseMobileCommand accepts: anything else is invalid_command, so the phone checks its encoder against this.
    fixtures.set('commands/_fields.json', {
      base: ['version', 'commandId', 'epoch', 'type'],
      commands: Object.fromEntries(MOBILE_COMMAND_TYPES.map((type) => [type, {
        fields: [...MOBILE_COMMAND_FIELDS[type]],
        required: MOBILE_COMMAND_FIELDS[type].filter((k) => !isOptionalCommandField(type, k)),
        ...(type === 'agent.create' && { nullable: ['contextWindow'] }),
        ...(type === 'agent.update' && { nullable: [...NULLABLE_ON_UPDATE], atLeastOne: MOBILE_COMMAND_FIELDS[type].filter((k) => k !== 'agentId') }),
      }])),
    });
  });

  it('records every reviewed approval type with its reviewedDigest, and requests that take none', () => {
    const requests = [
  {
    "requestId": "gr_deleteReview",
    "kind": "call",
    "projectId": "demo",
    "agent": {
      "agentId": "dispatcher",
      "name": "Dispatcher"
    },
    "actions": [
      "agent.dispose"
    ],
    "actionLabels": [
      "Delete agents"
    ],
    "where": "Demo",
    "toolName": "delete_agents",
    "target": null,
    "summary": "Review this request",
    "detail": null,
    "arguments": null,
    "reason": null,
    "allowEffect": "Allow this request once.",
    "requestedAt": "2026-11-30T12:00:00.000Z",
    "expiresAt": "2026-12-01T12:00:00.000Z",
    "answers": [
      "allow_once",
      "decline"
    ],
    "deleteReview": {
      "items": [
        {
          "index": 0,
          "requestedProject": "Demo",
          "requestedAgent": "Helper",
          "status": "ready",
          "target": {
            "project": "/projects/demo",
            "agentId": "helper",
            "name": "Helper",
            "worktreePath": "/projects/demo/.clubhouse/agents/helper",
            "branch": "helper/standby",
            "work": {
              "uncommittedFiles": [],
              "unpushedCommits": [],
              "isValid": true,
              "branch": "helper/standby",
              "hasRemote": false
            }
          },
          "worktree": "delete",
          "helpers": "keep",
          "force": false,
          "helperTargets": []
        }
      ]
    }
  },
  {
    "requestId": "gr_remoteCreateReview",
    "kind": "call",
    "projectId": "demo",
    "agent": {
      "agentId": "dispatcher",
      "name": "Dispatcher"
    },
    "actions": [
      "connection.manage"
    ],
    "actionLabels": [
      "Make and remove connections"
    ],
    "where": "Demo",
    "toolName": "remote_create_group_project",
    "target": null,
    "summary": "Review this request",
    "detail": null,
    "arguments": "{\"machine\":\"desktop-a\",\"requestId\":\"rc_example\"}",
    "reason": null,
    "allowEffect": "Allow this request once.",
    "requestedAt": "2026-11-30T12:00:00.000Z",
    "expiresAt": "2026-12-01T12:00:00.000Z",
    "answers": [
      "allow_once",
      "decline"
    ],
    "remoteCreateReview": {
      "machine": "desktop-a",
      "machineName": "Desk",
      "name": "Demo team",
      "scopeLabel": "the whole app",
      "membershipLabel": "all agents",
      "excluded": []
    }
  }
] as import('../../shared/mobile-control').MobileGrantRequest[];
    requests.push({"requestId":"review_save_patch","kind":"call","actions":["agent.dispose"],"toolName":"agent.deleteWithPatch","answers":["allow_once","decline"],"deleteReview":{"items":[{"index":0,"requestedProject":"Demo","requestedAgent":"worker","status":"ready","mode":"save-patch","worktree":"delete","helpers":"keep","force":false,"helperTargets":[]}]}});
    const connectionRead = toMobileGrantRequest({
      requestId: 'review_connection_read', kind: 'call', agentId: 'viewer', agentName: 'Viewer', projectPath: '/projects/demo',
      actions: ['connection.read'], where: 'yourself', toolName: 'list_connections', argumentsText: '{}',
      createdAt: '2027-01-15T08:00:00.000Z', expiresAt: '2027-01-16T08:00:00.000Z',
    }, { projects: [{ id: 'demo', path: '/projects/demo' }], dispatcher: null })!;
    expect(connectionRead).toMatchObject({ actions: ['connection.read'], actionLabels: ['View connections'], answers: ['allow_once', 'decline'] });
    requests.push(connectionRead);
    // The rest of the reviewed types, and a file offer, from the vectors the phone also checks its own digest against.
    const parity = [...approvalDigestParity.vectors, ...approvalDigestParity.plainRequests];
    const shared = ['browser-evaluate', 'grant-change', 'import-repository', 'create-managed-agent', 'connect-agents-relayed', 'file-offer'].map((id) => parity.find((entry) => entry.id === id)!);
    requests.push(...shared.map((entry) => entry.request as unknown as import('../../shared/mobile-control').MobileGrantRequest));
    const examples = requests.map((request) => {
      const requiredFeatures = hasSavePatchReview(request.deleteReview) ? [DELETE_REVIEW_MODE] : request.grantChangeReview ? [GRANT_CHANGE_REVIEW_MODE] : request.fileOfferReview ? [FILE_OFFER_REVIEW_MODE] : [];
      const answer = { type: 'grant.answer', requestId: request.requestId, answer: request.kind === 'call' ? 'allow_once' : 'allow_lasting' };
      const decline = { type: 'grant.answer', requestId: request.requestId, answer: 'decline' };
      if (request.actions.includes('connection.read') || request.fileOfferReview) {
        expect(reviewApprovalView(request) ?? connectionApprovalView(request)).toBeNull();
        return { request, canonical: null, requiredFeatures, answer, decline };
      }
      const canonical = (reviewApprovalView(request) ?? connectionApprovalView(request))!.canonical!;
      expect(canonical).toBeTruthy();
      return { request, canonical, requiredFeatures, answer: { ...answer, reviewedDigest: crypto.createHash('sha256').update(canonical).digest('hex') }, decline };
    });
    for (const entry of shared) {
      const example = examples.find(({ request }) => request.requestId === entry.request.requestId)!;
      expect(example.requiredFeatures).toEqual(entry.requiredFeatures);
      expect(example.canonical).toBe('canonical' in entry ? entry.canonical : null);
    }
    fixtures.set('reviewed-grant-answers.json', { note: [
      'Render the complete review.',
      'canonical is JSON with object keys sorted recursively by UTF-16 code unit (case-sensitive, not numeric: Foundation JSONSerialization .sortedKeys differs), array order kept, no spaces and JS JSON.stringify escaping. The slash / is NOT escaped (unlike Swift JSONEncoder defaults).',
      'deleteReview, remoteCreateReview, browserEvaluateReview and grantChangeReview bind {requestId, <review>}. importReview and agentReview bind {requestId, <review>, arguments, details}, leaving out arguments when null and details when absent or empty. connect_agents, disconnect_agents and set_connection_tools bind {actions sorted, args parsed from arguments, tool}, without requestId.',
      'reviewedDigest is the lowercase hex SHA-256 of the UTF-8 canonical string.',
      'Allow needs the digest of the unchanged review: missing or stale is 409 grant_request_changed. A phone may leave it out only for a connection request with no origin.',
      'Decline never needs a digest, and a stale one does not block it. First answer wins.',
      'requiredFeatures lists what the viewer must declare in x-clubhouse-approval-features (approvalFeatures on /ws): delete-review-mode for save-patch and for call arguments over 4000 characters, grant-change-review for grantChangeReview, file-offer-review for fileOfferReview. Without it the row has no answers, and every answer, Decline included, is 409 review_unavailable.',
      'Save-patch also requires host operation agent.deleteWithPatch. Omit absent mode and normalize explicit delete to absent; include save-patch. No patch destination is included. Executor support is the separate delete-save-patch capability.',
      'connection.read and fileOfferReview requests have no canonical review: send Allow without reviewedDigest, or it is refused.',
    ].join(' '), examples });
  });

  it('fixtures on disk match (npm run fixtures:annex-mobile to update)', () => {
    const rendered = new Map([...render()].filter(([name]) => !ROUTING_PROFILE || ROUTING_FILES.has(name)));
    if (ROUTING_PROFILE) expect([...rendered.keys()].sort()).toEqual([...ROUTING_FILES].sort());
    if (WRITE || ROUTING_PROFILE === 'write') {
      if (!ROUTING_PROFILE) fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
      for (const [name, text] of rendered) {
        fs.mkdirSync(path.dirname(path.join(FIXTURE_DIR, name)), { recursive: true });
        fs.writeFileSync(path.join(FIXTURE_DIR, name), text);
      }
      if (!ROUTING_PROFILE) fs.writeFileSync(path.join(FIXTURE_DIR, 'index.json'), renderIndex(rendered.keys()));
      return;
    }
    const onDisk = fs.existsSync(FIXTURE_DIR) ? fs.readdirSync(FIXTURE_DIR, { recursive: true }).map(String).filter((f) => f.endsWith('.json') && f !== 'index.json').map((f) => f.split(path.sep).join('/')).sort() : [];
    const selectedDisk = ROUTING_PROFILE ? onDisk.filter((name) => ROUTING_FILES.has(name)) : onDisk;
    const stale = [...rendered].filter(([name, text]) => !fs.existsSync(path.join(FIXTURE_DIR, name)) || fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8').replace(/\r\n/g, '\n') !== text).map(([name]) => name);
    const extra = selectedDisk.filter((name) => !rendered.has(name));
    // The first line that differs in each stale file, so a CI failure says what changed.
    const firstDifference = Object.fromEntries(stale.map((name) => {
      const file = path.join(FIXTURE_DIR, name);
      const was = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n') : [];
      const now = rendered.get(name)!.split('\n');
      const line = now.findIndex((text, i) => text !== was[i]);
      return [name, { line: line + 1, onDisk: was[line] ?? null, generated: now[line] ?? null }];
    }));
    expect({ stale, extra, firstDifference }, 'Annex mobile fixtures are out of date: run `npm run fixtures:annex-mobile` and commit the result').toEqual({ stale: [], extra: [], firstDifference: {} });
    if (!ROUTING_PROFILE) expect(fs.readFileSync(path.join(FIXTURE_DIR, 'index.json'), 'utf8').replace(/\r\n/g, '\n')).toBe(renderIndex(rendered.keys()));
  });

  // After the fixtures check, because these writes move the revision and event numbers the files record.
  it('never gives the phone a local cooldown as a reset: a read, an update result or a refusal (#5057)', async () => {
    resetWorld();
    _resetProviderQuotaForTesting();
    const fiveHourReset = NOW + 2 * 3_600_000;
    W.providers = Object.fromEntries(['claude-code', 'codex-cli', 'copilot-cli'].map((id) => [id, {
      id,
      checkAvailability: async () => ({ available: true }),
      listModels: async (): Promise<object> => ({ models: [], source: 'fallback', via: 'static', fetchedAt: NOW }),
      ...(id === 'codex-cli' && { readPlanQuota: async () => ({ kind: 'windows', windows: [
        { name: 'week', usedPercent: 41, resetsAt: NOW + 3 * 86_400_000, asOf: NOW }, { name: '5h', usedPercent: 12, resetsAt: fiveHourReset, asOf: NOW },
      ] }) }),
    }]));
    const read = async () => (await exchange('GET', '/api/v1/mobile/helper-routing')).response.body;
    await read();
    await noteProviderFailure('codex-cli', 'quota');
    const cooled = await read();
    const cooledQuota = cooled.providers['codex-cli'].quota;
    // A cooldown cannot replace either provider reset in reads or subsequent write responses.
    const weekReset = new Date(NOW + 3 * 86_400_000).toISOString();
    expect(cooledQuota).toMatchObject({ state: 'known', limitingWindow: 'weekly', resetsAt: weekReset, weekly: { resetsAt: weekReset }, fiveHour: { resetsAt: new Date(fiveHourReset).toISOString() } });

    const update = (commandId: string, fields: Record<string, unknown>) => send('POST', '/api/v1/mobile/commands', { version: 1, epoch, commandId, type: 'helperRouting.update', ...fields });
    // Each way the write path answers: a setting, a preset write and a project's setting.
    let revision = cooled.revision;
    for (const [commandId, fields] of [
      ['cmd_cooldown_toggle', { scope: 'app', copilotAuto: false }],
      ['cmd_cooldown_reset', { scope: 'app', reset: {} }],
      ['cmd_cooldown_project', { scope: 'project', projectId: 'proj_app', auto: null }],
    ] as const) {
      const saved = await update(commandId, { ...fields, revision });
      expect(saved.status).toBe(200);
      expect(saved.body.result.providers['codex-cli'].quota).toEqual(cooledQuota);
      revision = saved.body.result.revision;
    }
    for (const [commandId, fields] of [['cmd_cooldown_stale', { scope: 'app', auto: false }], ['cmd_cooldown_stale_project', { scope: 'project', projectId: 'proj_app', auto: null }]] as const) {
      const refused = await update(commandId, { ...fields, revision: cooled.revision });
      expect(refused).toMatchObject({ status: 409, body: { error: { code: 'helper_routing_stale' } } });
      expect(refused.body.settings.providers['codex-cli'].quota).toEqual(cooledQuota);
    }
    W.providers = {};
    _resetProviderQuotaForTesting();
  });

  it('sends redacted pending snapshots only to paired desktop network members (#3696)', async () => {
    resetWorld();
    W.dispatcher.enabled = true;
    const fingerprint = 'desktop-approval-fixture';
    const peer = {
      fingerprint, role: 'member', kind: 'desktop', alias: 'Desk',
      tlsCertificateFingerprint: 'desktop-pin', tlsCertificatePem: 'desktop-pem',
    };
    W.peers.set(fingerprint, peer);
    try {
      const requestId = grantCall(NOW - 30_000, fingerprint);
      const desktop = frames(await connect('mtls', { fingerprint })).find((f) => f.type === 'snapshot').payload;
      expect(desktop.grantRequests).toContainEqual(expect.objectContaining({ requestId }));
      expect(desktop).not.toHaveProperty('pendingGrantRequests');
      const phone = frames(await connect()).find((f) => f.type === 'snapshot').payload;
      expect(phone).not.toHaveProperty('pendingGrantRequests');
      expect(phone.grantRequests).toContainEqual(expect.objectContaining({ requestId }));
      W.peers.set(fingerprint, { ...peer, role: 'controller' });
      const nonMember = frames(await connect('mtls', { fingerprint })).find((f) => f.type === 'snapshot').payload;
      expect(nonMember).not.toHaveProperty('pendingGrantRequests');
      expect(nonMember.grantRequests).toContainEqual(expect.objectContaining({ requestId }));
    } finally {
      W.peers.delete(fingerprint);
      resetWorld();
    }
  });

  it('accepts non-image file attachments without image capability while preserving images_not_supported for images (#4668)', async () => {
    resetWorld();
    // Advance past the 1-minute rate window exhausted by the earlier `attachments` rate-limit test.
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 120_000);
    try {
      const epoch = (await send('GET', '/api/v1/mobile/capabilities')).body.epoch;
      // 1. Non-image file upload & chat.send succeed on durable_basic (capabilities.images === false)
      const fileRes = await send('POST', '/api/v1/mobile/agents/durable_basic/file-attachments', Buffer.from('# notes\n'), {
        headers: { 'Content-Type': 'application/octet-stream', 'x-clubhouse-attachment-name': 'notes.md' },
      });
      expect(fileRes).toMatchObject({
        status: 200,
        body: { version: 1, attachmentId: expect.any(String), kind: 'file', name: 'notes.md', mimeType: 'application/octet-stream', bytes: 8 },
      });
      const fileSend = await send('POST', '/api/v1/mobile/commands', {
        version: 1, epoch, commandId: 'cmd_non_image_basic', type: 'chat.send',
        agentId: 'durable_basic', sessionId: 'sess_basic', text: '', attachmentIds: [fileRes.body.attachmentId],
      });
      expect(fileSend).toMatchObject({ status: 200, body: { status: 'completed' } });

      // 2. Image attachmentId STILL fails with images_not_supported when capabilities.images is false
      const png = pngFixture(3, 2);
      const imgRes = await send('POST', '/api/v1/mobile/agents/durable_chat/attachments', png, {
        headers: { 'Content-Type': 'image/png' },
      });
      expect(imgRes.status).toBe(200);
      // Flip durable_chat capabilities to images: false and verify chat.send refuses the image id
      const liveChat = getAgentRuntime('durable_chat')!;
      const origCaps = liveChat.getCapabilities;
      liveChat.getCapabilities = () => ({ ...origCaps!(), images: false });
      try {
        const imgSend = await send('POST', '/api/v1/mobile/commands', {
          version: 1, epoch, commandId: 'cmd_image_when_disabled', type: 'chat.send',
          agentId: 'durable_chat', sessionId: 'sess_live', text: '', attachmentIds: [imgRes.body.attachmentId],
        });
        expect(imgSend).toMatchObject({ status: 409, body: { status: 'rejected', error: { code: 'images_not_supported' } } });
      } finally {
        liveChat.getCapabilities = origCaps;
      }
    } finally {
      nowSpy.mockRestore();
    }
  });
});
