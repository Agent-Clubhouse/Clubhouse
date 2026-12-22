import * as permissionQueue from './annex-permission-queue';
import { setGrantRequestRelay } from './mobile-grant-requests';
/** Real mTLS mobile-route tests, isolated from the canonical fixture suite.
 * Leaves use the same fixture mocks; each file owns its server and module state. */
import { reviewApprovalView } from '../../shared/approval-routing';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { CodexCliProvider } from '../orchestrators/codex-cli-provider';
import { CLAUDE_WORKING_WINDOW_NOTE } from '../../shared/context-window';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import path from 'path';
import crypto from 'crypto';
import https from 'https';
import { EventEmitter } from 'events';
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
    providerV2Identity: null as string | null,
    providerV2Efforts: ['low', 'high'] as string[],
    providerV2Catalog: 'current' as 'current' | 'fallback' | 'unavailable' | 'expired',
    stopFails: false,
    iconsUnavailable: false,
    iconDir: null as string | null,
    spawnShellError: null as string | null,
    ptyData: [] as Array<(id: string, data: string, seq: number) => void>,
    ptyExit: [] as Array<(id: string, code: number) => void>,
    peers: new Map<string, any>(),
    tls: null as null | Record<string, unknown>,
    tlsFingerprint: '',
    helperStart: 'approve' as 'approve' | 'blocked' | 'refused' | 'no_valid_mapping' | 'no_candidate' | 'auto_off' | 'warned',
    presets: {} as Record<string, Record<string, {
        model: string;
        effort: string | null;
    }>>,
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
    dispatcher: { enabled: false, newLayout: true, running: false, classicUnsaved: false },
    dispatcherRequestsUnderWay: 0,
    // Settings > Dispatcher's own values (#3206): Behavior, Choose models yourself and the personality.
    dispatcherSettings: null as null | {
        level: string;
        models: Record<string, unknown>;
        personality: {
            preset: string;
            text: string;
        };
    },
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
    updateCheck: vi.fn(async (_manual: boolean) => { }),
    updateApply: vi.fn(async () => { throw new Error('The fixture installer refused.'); }),
}));
const DISPATCHER_PATH = vi.hoisted(() => '/Users/me/.clubhouse/dispatcher');
const NOW_FOR_MOCKS = vi.hoisted(() => 1800000000000);
vi.mock('./auto-update-service', async (original) => ({
    ...await original<typeof import('./auto-update-service')>(),
    checkForUpdates: W.updateCheck,
    getStatus: () => ({ ...W.updateStatus }),
    getSelfUpdateUnsupportedReason: () => W.updateUnsupported,
    getReadyUpdateProblem: () => null,
    onStatusChanged: (l: () => void) => { W.updateListeners.add(l); return () => W.updateListeners.delete(l); },
}));
vi.mock('./restart-session-service', () => ({ getLiveAgentsForUpdate: () => W.updateWorking }));
vi.mock('./update-restart-service', () => ({ applyUpdateRestart: W.updateApply, resolveAgentForUpdate: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', () => {
    const config = () => (W.durables[DISPATCHER_PATH] ?? [])[0] ?? null;
    const enabled = () => W.dispatcher.enabled;
    const state = () => ({ enabled: enabled(), flagOn: true, savedOn: W.dispatcher.enabled, classic: !W.dispatcher.newLayout, offReason: enabled() ? null : W.dispatcher.classicUnsaved ? 'classic_layout' : 'switch_off', running: W.dispatcher.running, agentId: config()?.id ?? null,
        path: config() ? DISPATCHER_PATH : null, config: config() ? { ...config() } : null,
        // Phones see the Dispatcher's chat (#3036); here the one record stands for it, so the contract is unchanged.
        chatAgentId: config()?.id ?? null, chatPath: config() ? DISPATCHER_PATH : null, chatRunning: W.dispatcher.running, requestsUnderWay: W.dispatcherRequestsUnderWay,
        behavior: { level: W.dispatcherSettings!.level, provider: config()?.orchestrator ?? null, auto: { ready: true } },
        models: W.dispatcherSettings!.models, personality: W.dispatcherSettings!.personality });
    const changed = () => { for (const l of W.dispatcherListeners)
        l(state()); };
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
            for (const l of W.dispatcherListeners)
                l(state());
            return state();
        },
        // dispatcher-service's own rules are its tests'; these keep what they were given.
        getDispatcherSwitchGeneration: () => 0,
        setDispatcherBehavior: async (level: string) => { W.dispatcherSettings!.level = level; changed(); return state(); },
        setDispatcherPersonality: async (personality: {
            preset: string;
            text: string;
        }) => { W.dispatcherSettings!.personality = personality; changed(); return state(); },
        setDispatcherModels: async (update: Record<string, unknown>) => {
            const models = W.dispatcherSettings!.models;
            if ('byHand' in update) {
                const pick = { provider: config()?.orchestrator ?? 'claude-code', model: config()?.model ?? 'default', effort: null, contextWindow: null };
                W.dispatcherSettings!.models = { byHand: update.byHand, chat: models.chat ?? pick, work: models.work ?? pick };
            }
            else {
                if (!models.byHand)
                    throw new Error('Turn on Choose models yourself first.');
                const { role, ...fields } = update as {
                    role: 'chat' | 'work';
                };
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
    return { clearDispatcherChat: async () => { clears++; return { cleared: 'next_start' }; }, getClearChatGeneration: () => clears };
});
vi.mock('./dispatcher/dispatcher-forget', () => {
    let forgets = 0;
    return {
        forgetEverything: async () => { forgets++; return { removed: 1, heldNews: 0 }; },
        getForgetGeneration: () => forgets,
        forgetScopeFingerprint: async () => (forgets ? 'scope-after-forget' : 'scope-before-forget'),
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
vi.mock('../window-chrome', () => ({ newChromeEnabled: () => W.dispatcher.newLayout }));
vi.mock('./annex-chat-content', () => ({ readMobileChatContent: async () => ({ kind: 'text', name: 'README.md', text: '# App' }) }));
vi.mock('./agent-runtime/chat-files', async (importOriginal) => ({
    ...await importOriginal<typeof import('./agent-runtime/chat-files')>(),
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
}));
// The folders those links name: listed from here, not the disk.
vi.mock('fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs/promises')>();
    const FOLDERS: Record<string, Array<{
        name: string;
        kind: string;
        size?: number;
    }>> = {
        '/work/app/docs': [{ name: 'images', kind: 'dir' }, { name: 'latest.md', kind: 'link' }, { name: 'guide.md', kind: 'file', size: 1234 }, { name: 'screenshot.png', kind: 'file', size: 48213 }],
        '/work/app/Release Notes': [],
    };
    const folder = (p: unknown) => (typeof p === 'string' ? FOLDERS[p.split('\\').join('/').replace(/^[A-Za-z]:/, '')] : undefined);
    return {
        ...actual,
        opendir: async (p: string, ...rest: unknown[]) => {
            const entries = folder(p);
            if (!entries)
                return (actual.opendir as (...a: unknown[]) => unknown)(p, ...rest);
            return (async function* () {
                for (const e of entries)
                    yield { name: e.name, isDirectory: () => e.kind === 'dir', isFile: () => e.kind === 'file', isSymbolicLink: () => e.kind === 'link' };
            })();
        },
        lstat: async (p: string, ...rest: unknown[]) => {
            const entry = folder(path.dirname(p))?.find((e) => e.name === path.basename(p));
            if (entry)
                return { size: entry.size ?? 0 };
            return (actual.lstat as (...a: unknown[]) => unknown)(p, ...rest);
        },
    };
});
vi.mock('./experimental-settings', () => ({ getSettings: () => ({ richChatContent: true }), isGraduatedFeatureOn: () => true, saveSettings: () => { } }));
vi.mock('./agent-runtime/checkpoint-tracker', async (importOriginal) => ({
    ...await importOriginal<typeof import('./agent-runtime/checkpoint-tracker')>(),
    isRevertRunning: async (id: string) => W.revert.has(id),
}));
vi.mock('./agent-runtime/chat-transcript', async (importOriginal) => ({
    ...await importOriginal<typeof import('./agent-runtime/chat-transcript')>(),
    readChatTranscript: async (agentId: string) => W.transcripts[agentId] ?? [],
    listChatSessions: async (agentId: string) => W.sessions[agentId] ?? [],
}));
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
            if (writer && (op.type === 'setPinned' || op.type === 'setInactive') && !refused)
                writer(op, state);
            const next = shared.applyProjectStateOp(state, op);
            if (next === state)
                return false;
            state = next;
            for (const l of listeners)
                l({ state, acked: {} });
            return true;
        },
        setLinkedProjectStateWriter: (w: typeof writer) => { writer = w; },
        reprojectProjectState: (project: (s: typeof state) => typeof state) => {
            const next = project(state);
            if (next === state)
                return false;
            state = next;
            for (const l of listeners)
                l({ state, acked: {} });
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
            if (next === state)
                return false;
            state = next;
            for (const l of listeners)
                l({ state, acked: {} });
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
        read: () => ({ version: 1, records: [], migrated: [] }), save: async () => { },
        self: () => NET.self.fingerprint, legacyMirror: () => undefined, now: () => 1800000000000,
    });
    return { ...actual, projectLinksStore: () => LINK_REPLICA.store!, hydrateProjectLinks: () => LINK_REPLICA.store!.migrate() };
});
const LINKED_REPLICA = vi.hoisted(() => ({ store: undefined as import('./linked-project-state-store').LinkedProjectStateStore | undefined }));
vi.mock('./linked-project-state-store', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./linked-project-state-store')>();
    LINKED_REPLICA.store = new actual.LinkedProjectStateStore({ read: () => ({ version: 1, records: [] }), save: async () => { } });
    return { ...actual, linkedProjectStateStore: () => LINKED_REPLICA.store! };
});
vi.mock('./annex-network-membership', () => ({
    unknownPeerReason: () => 'unknown',
    noteLocalJoin: vi.fn(),
    // Pairing ids (#3107): fixed, so answers and fixtures don't change from run to run.
    ownPairing: vi.fn(() => undefined),
    readPairing: (v: {
        id?: unknown;
        joinedAt?: unknown;
    } | null | undefined) => (v && typeof v.id === 'string' && typeof v.joinedAt === 'string' ? { id: v.id, joinedAt: v.joinedAt } : undefined),
    pairingForJoiner: vi.fn((_fp: string, offered?: {
        id: string;
        joinedAt: string;
    }) => offered ?? { id: '6f1c2a3e-0000-4000-8000-00000000a001', joinedAt: '2026-11-08T10:00:00.000Z' }),
    ensureOwnPairing: vi.fn(() => ({ id: '6f1c2a3e-0000-4000-8000-00000000aaaa', joinedAt: '2026-11-01T09:00:00.000Z' })),
    adoptOwnPairing: vi.fn(),
    noteLocalRemoval: vi.fn(),
    currentView: (to?: string) => (to === undefined ? NET.network : { members: [NET.self], removals: [] }),
    vouchFromPhone: vi.fn(() => NET.vouched),
    onMembershipChanged: (listener: () => void) => { NET.onChange = listener; return () => { NET.onChange = null; }; },
}));
vi.mock('./annex-network-profile', async (importOriginal) => ({
    ...await importOriginal<typeof import('./annex-network-profile')>(),
    annexNetworkProfile: () => ({ host: '127.0.0.1' as const, advertise: false }),
}));
vi.mock('bonjour-service', () => ({ default: class {
        publish() { return { stop() { } }; }
        destroy() { }
    } }));
vi.mock('./log-service', () => ({ appLog: () => { } }));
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
            if (W.iconsUnavailable)
                return actual.ICON_TEMPORARILY_UNAVAILABLE;
            const name = file.split('|')[1];
            const real = nodePath.join(dir, name);
            if (!nodeFs.existsSync(real))
                nodeFs.writeFileSync(real, iconPng(name));
            return actual.readIconImage(real);
        },
    };
});
vi.mock('./project-store', () => ({
    projectRegistryMutationState: () => ({ generation: 0, pending: false }),
    list: async () => { if (W.projectsThrow)
        throw new Error('disk gone'); return W.projects; },
    readIconData: async (icon: string) => (icon ? 'data:image/png;base64,iVBORw0KGgo=' : null),
    onProjectsChanged: () => () => { },
    iconFilePath: async (icon: string) => (icon ? `iVBORw0KGgo=|${icon}` : null),
}));
vi.mock('./agent-config', async () => {
    const find = (projectPath: string, id: string) => (W.durables[projectPath] ?? []).find((d) => d.id === id) ?? null;
    const access = await import('../../shared/agent-access');
    return {
        peekCachedDurableConfigs: () => ({ state: 'unloaded', current: () => true }),
        flushAgentConfig: async () => { W.providerV2Flushes++; },
        listDurable: async (projectPath: string) => W.durables[projectPath] ?? [],
        peekDurableConfigs: async (projectPath: string) => W.durables[projectPath] ?? [],
        // Only the Dispatcher helper store reads, as complete and empty: no helpers.
        peekDurableConfigsComplete: async (projectPath: string) => (projectPath.endsWith('dispatcher-helpers') ? { agents: [], complete: true } : undefined),
        peekDurableConfigsChecked: async (projectPath: string) => ({ readable: W.providerV2PrimaryReadable, agents: W.durables[projectPath] ?? [] }),
        peekCachedDurableConfig: (projectPath: string, id: string) => find(projectPath, id),
        readDurableRegistrationLease: async (projectPath: string, id: string, createdAt: string) => ({
            isCurrent: () => {
                const current = find(projectPath, id);
                return !!current && current.createdAt === createdAt && !current.disposedAt;
            },
            close: async () => { },
        }),
        readAgentIconData: async (icon: string) => (icon ? 'data:image/png;base64,R0lGODlhAQABAAAAACw=' : null),
        agentIconFilePath: async (icon: string) => (icon ? `R0lGODlhAQABAAAAACw=|${icon}` : null),
        createDurable: async (projectPath: string, name: string, color: string, model: string | undefined, _worktree: boolean, orchestrator: string, level: string | undefined) => {
            if (name === 'taken')
                throw new Error('A folder named taken already exists in .clubhouse/agents');
            const config = { id: 'durable_managed', name, color, model, orchestrator, access: level,
                createdAt: '2026-10-30T00:00:00.000Z', branch: `${name}/standby`, worktreePath: `/work/app/.clubhouse/agents/${name}` };
            W.durables[projectPath] = [...(W.durables[projectPath] ?? []).filter((d) => d.id !== config.id), config];
            return config;
        },
        deleteDurable: async () => { },
        getDurableConfig: async (projectPath: string, id: string) => { if (W.providerV2SavedReadFailed)
            throw new Error('Fixture postcommit saved read failed'); return find(projectPath, id); },
        peekCachedDurableConfig: (projectPath: string, id: string) => find(projectPath, id),
        updateDurableConfig: async (projectPath: string, id: string, updates: Record<string, unknown>, beforeCommit?: () => Promise<void>, precondition?: {
            prepare(): Promise<void>;
            check(agent: unknown): void;
        }, onPersisted?: (snapshot: unknown) => void) => {
            W.providerV2Writes++;
            await beforeCommit?.();
            const agent = find(projectPath, id) ?? {};
            await precondition?.prepare();
            W.providerV2BeforeEffect?.();
            precondition?.check(agent);
            if (beforeCommit && W.providerV2CommitError)
                throw new Error('Fixture persistence failure');
            if (updates.orchestrator && updates.orchestrator !== agent.orchestrator) {
                for (const session of agent.sessionHistory ?? [])
                    session.orchestrator ??= agent.orchestrator || 'claude-code';
                delete agent.lastSessionId;
                delete agent.model;
                delete agent.effort;
                delete agent.routing;
                delete agent.contextWindow;
            }
            // agent-config's Access rule (#2761, its tests cover it): the level is saved with the legacy flag beside it; a legacy on/off moves to the nearest level.
            const { access: level, freeAgentMode, ...rest } = updates;
            if (level !== undefined || freeAgentMode !== undefined) {
                const current = access.savedAccess(agent, 'skip-all');
                agent.access = access.isAccessLevel(level) ? level : access.accessForLegacyToggle(current, freeAgentMode === true, 'skip-all');
                if (access.legacyFreeAgentMode(agent.access))
                    agent.freeAgentMode = true;
                else
                    delete agent.freeAgentMode;
            }
            if (beforeCommit && updates.model !== undefined && (updates.model === 'default' ? undefined : updates.model) !== agent.model) {
                delete agent.effort;
                delete agent.routing;
            }
            Object.assign(agent, rest);
            if (beforeCommit && updates.model === 'default')
                delete agent.model;
            if (beforeCommit && updates.effort === null)
                delete agent.effort;
            // agent-config's own rule (its tests cover it): null clears; a choice the new model lacks clears with a notice.
            if (agent.contextWindow === null) {
                delete agent.contextWindow;
                delete agent.contextWindowNotice;
            }
            if (updates.contextWindow)
                delete agent.contextWindowNotice;
            const offered = W.contextOptions?.choices as Array<{
                id: string;
            }> | undefined;
            if (updates.contextWindow === undefined && agent.contextWindow && offered && !offered.some((c) => c.id === agent.contextWindow)) {
                agent.contextWindowNotice = `${agent.contextWindow} isn't one this model offers.`;
                delete agent.contextWindow;
            }
            if (beforeCommit) {
                W.providerV2BeforeAck?.();
                onPersisted?.(structuredClone(agent));
                W.providerV2AfterCommit?.();
            }
        },
        updateDurable: async (projectPath: string, id: string, updates: Record<string, unknown>) => { Object.assign(find(projectPath, id) ?? {}, updates); },
        // The orchestration policy service's own writes (#2228).
        setOrchestrationConfig: async (projectPath: string, id: string, config?: Record<string, unknown>) => {
            const agent = find(projectPath, id);
            if (!agent)
                throw new Error('Agent not found');
            if (config && Object.keys(config).length > 0)
                agent.orchestration = { ...config };
            else
                delete agent.orchestration;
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
    previewManagedProviderTransition: async (_project: string, agent: any) => { if (agent.runtimeMode === 'chat' || agent.managed?.skills?.length) {
        const { MobileControlError } = await import('./mobile-control');
        throw new MobileControlError('managed_delivery_unsupported');
    } return ({ fingerprint: 'synthetic-managed-plan', blocked: null, root: { real: '/fixture/work', dev: 1, ino: 2 }, source: { text: 'Fixture shared instructions' }, target: { text: 'Fixture shared instructions' }, composition: '1'.repeat(64), instructions: 'Fixture shared instructions' }); },
    prepareManagedProviderTransition: async (_plan: unknown, check: () => Promise<void>) => { await check(); return async () => { if (W.providerV2RetainPreparation) {
        const { MobileControlError } = await import('./mobile-control');
        throw new MobileControlError('managed_preparation_retained', 409, 'failed', 'Fixture retained native preparation', { transition: { nativePreparation: 'may_remain', completeness: 'unverified' } });
    } }; },
    managedProviderCommitFence: () => () => { },
    providerSettingsCommitFence: () => () => { },
    managedProviderMarker: (agentId: string) => ({ version: 2, agentId, provider: 'codex-cli', delivery: 'read_only_managed', composition: '1'.repeat(64), nativeFingerprint: '2'.repeat(64) }),
}));
vi.mock('./pty-manager', () => ({
    processIdentity: () => W.providerV2Identity,
    getBuffer: () => '',
    getSerializedBufferSnapshot: async () => ({ data: '\u001b[1mready\u001b[0m\r\n$ ', seq: 42, cols: 120, rows: 40 }),
    isRunning: (id: string) => W.running.has(id),
    isStopping: () => false,
    getShellCwd: (id: string) => W.shellCwds.get(id),
    write: () => { },
    resize: () => { },
    spawnShell: async () => { if (W.spawnShellError)
        throw new Error(W.spawnShellError); },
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
    controlsThisMachine: (p?: {
        role?: string;
    } | null) => p?.role === 'controller' || p?.role === 'member',
    controlledFromHere: (p?: {
        role?: string;
        kind?: string;
    } | null) => p?.role === 'satellite' || (p?.role === 'member' && p.kind !== 'phone'),
    checkBruteForce: () => ({ allowed: true, delayMs: 0, locked: false, attemptsRemaining: 3 }),
    recordFailedAttempt: () => { },
    recordSuccessfulAttempt: () => { },
    forgiveFailedAttempt: () => { },
    addPeer: (peer: {
        fingerprint: string;
    }) => { W.peers.set(peer.fingerprint, peer); },
    getPeer: (fp: string) => W.peers.get(fp),
    updateLastSeen: () => { },
    listPeers: () => [...W.peers.values()],
    listPeersForDisplay: () => [...W.peers.values()].map((peer) => ({ ...peer, needsPairing: false })),
    peerNeedsPairing: (peer: {
        role?: string;
        tlsCertificateFingerprint?: string;
        tlsCertificatePem?: string;
        kind?: string;
    }) => !peer.role || !peer.tlsCertificateFingerprint || peer.kind === 'desktop' && !peer.tlsCertificatePem,
    removePeer: (fp: string) => { W.peers.delete(fp); },
    removeAllPeers: () => { W.peers.clear(); },
    unlockPairing: () => { },
}));
vi.mock('./annex-event-bus', () => ({
    setActive: () => { },
    onPtyData: (l: (id: string, data: string, seq: number) => void) => { W.ptyData.push(l); return () => { }; },
    onPtyExit: (l: (id: string, code: number) => void) => { W.ptyExit.push(l); return () => { }; },
    onHookEvent: () => () => { },
    onAgentSpawned: () => () => { },
    onGroupProjectChanged: () => () => { },
    onBulletinMessage: () => () => { },
    emitGroupProjectChanged: () => { },
    emitBulletinMessage: () => { },
}));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { list: async () => [], get: async () => null, update: async () => null, onChange: () => () => { } } }));
vi.mock('./group-project-bulletin', () => ({ getBulletinBoard: () => ({ getDigest: async () => [], getTopicMessages: async () => [], getAllMessages: async () => [] }) }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => [] } }));
vi.mock('./theme-service', () => ({ getActiveThemeId: () => 'catppuccin-mocha', getSettings: () => ({ themeId: 'catppuccin-mocha' }) }));
vi.mock('./annex-settings', () => ({
    networkEnabled: (s?: {
        networkEnabled?: boolean;
    }) => s?.networkEnabled !== false,
    getSettings: () => ({ enableServer: false, enableClient: false, deviceName: 'Studio Mac', alias: 'Studio Mac', icon: 'computer', color: 'indigo', autoReconnect: false }),
    saveSettings: () => { },
    getLastPorts: () => ({ mainPort: 0, pairingPort: 0 }),
    saveLastPorts: async () => { },
}));
vi.mock('./plugin-manifest-registry', () => ({ listAllManifests: () => [] }));
vi.mock('./plugin-storage', () => ({
    readKey: async ({ key }: {
        key: string;
    }) => (key === 'canvas-instances' ? W.canvases : null),
    writeKey: async () => { },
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
            try {
                actual.assertManagedProviderPlatform();
            }
            finally {
                Object.defineProperty(process, 'platform', platform);
            }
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
        peekModels: () => { if (W.providerV2Catalog === 'unavailable')
            throw new Error('Fixture catalog unavailable'); return { source: W.providerV2Catalog === 'fallback' ? 'fallback' : 'live', via: W.providerV2Catalog === 'fallback' ? 'static' : 'handshake', fetchedAt: W.providerV2Catalog === 'expired' ? 0 : NOW_FOR_MOCKS, models: [{ id: 'fixture-current-model', label: 'Fixture current model', isDefault: true, efforts: W.providerV2Efforts }, { id: 'fixture-current-other-model', label: 'Another current model', efforts: W.providerV2Efforts }] }; },
        listModels: async () => { if (W.providerV2Catalog === 'unavailable')
            throw new Error('Fixture catalog unavailable'); return { source: W.providerV2Catalog === 'fallback' ? 'fallback' : 'live', via: W.providerV2Catalog === 'fallback' ? 'static' : 'handshake', fetchedAt: W.providerV2Catalog === 'expired' ? 0 : NOW_FOR_MOCKS, models: [{ id: 'fixture-current-model', label: 'Fixture current model', isDefault: true, efforts: W.providerV2Efforts }, { id: 'fixture-current-other-model', label: 'Another current model', efforts: W.providerV2Efforts }] }; },
        getContextWindowOptions: async (model?: string) => W.contextOptions ?? (await import('../../shared/context-window')).claudeContextWindowOptions(model),
        getModelOptions: async () => (id === 'codex-cli'
            ? [{ id: 'default', label: 'Default' }, { id: 'gpt-5', label: 'GPT-5' }]
            : [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }]),
    }),
    spawnAgent: async (params: any) => {
        if (!params.onRuntimeCreated)
            return;
        W.providerV2Calls++;
        W.providerV2BeforeSpawn?.();
        params.beforeCreate?.();
        if (W.providerV2Mode === 'pre_fail')
            throw new Error('Fixture pre-create refusal');
        W.providerV2Identity = `fixture-pty-${W.providerV2Calls}`;
        params.onRuntimeCreated(W.providerV2Identity);
        if (W.providerV2Mode !== 'exit')
            W.running.add(params.agentId);
        if (W.providerV2Mode === 'post_fail')
            throw new Error('Fixture post-create failure');
    },
    killAgent: async (id: string, _p: string, _o: string, _t: string, opts?: {
        waitForExit?: boolean;
    }) => { if (opts?.waitForExit && !W.stopFails)
        W.running.delete(id); },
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
  onWindowBroadcast: () => () => {}, broadcastToAllWindows: () => { } }));
// Managed library leaves: the creation/merge services remain real, all records stay in W.
vi.mock('./managed-agents', () => {
    const templates = [
        { id: 'user-lead', name: 'Team lead', description: 'Coordinates work', builtin: false, settings: { orchestrator: 'claude-code', model: 'opus', access: 'plan' }, setup: { blocks: ['builtin-block-identity'], skills: ['builtin-skill-build'], mcps: ['builtin-mcp-clubhouse'] } },
        { id: 'builtin-retired', name: 'Retired', description: '', builtin: true, retired: true, settings: {}, setup: { blocks: [], skills: [], mcps: [] } },
        { id: 'builtin-template-helper', name: 'Helper', description: 'A focused helper', builtin: true, settings: {}, setup: { blocks: ['builtin-block-identity'], skills: [], mcps: ['builtin-mcp-clubhouse'] } },
    ];
    return { managedAgents: () => ({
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
    startDurableCreation: async (_path: string, params: {
        name: string;
        color: string;
    }) => {
        if (params.name === 'taken')
            throw new Error('A folder named taken already exists in .clubhouse/agents');
        const config = { id: 'durable_created', name: params.name, color: params.color,
            createdAt: '2026-10-30T00:00:00.000Z', branch: `${params.name}/standby`, worktreePath: `/work/app/.clubhouse/agents/${params.name}`, creation: { state: 'creating', startedAt: '2026-10-30T00:00:00.000Z' } };
        // Recorded, as startDurableCreation does, so a create's orchestration policy has an agent to land on.
        W.durables[_path] = [...(W.durables[_path] ?? []).filter((d) => d.id !== config.id), config];
        return { agentId: 'durable_created', done: Promise.resolve('ready'), config };
    },
}));
vi.mock('./agent-settings-service', () => ({
  getMcpShadowWarning: async () => undefined,
    readProjectAgentDefaults: async (_path: string, options?: {
        strict?: boolean;
    }) => { if (options?.strict && W.providerV2SettingsUnreadable)
        throw new Error('Fixture unreadable strict settings'); return W.projectDefaults; },
    readLaunchWrapper: async () => W.providerV2Wrapper,
    writeProjectAgentDefaults: async (_path: string, defaults: Record<string, unknown>) => {
        const { noteRoutingPolicyChanged: note } = await import('./helper-routing-changes');
        const changed = W.projectDefaults.helperAuto !== defaults.helperAuto;
        W.projectDefaults = defaults;
        if (changed)
            note();
    },
    updateProjectAgentDefaults: async (_path: string, update: (d: Record<string, unknown>) => Record<string, unknown> | null) => {
        const { noteRoutingPolicyChanged: note } = await import('./helper-routing-changes');
        const next = update(W.projectDefaults);
        if (next) {
            const changed = W.projectDefaults.helperAuto !== next.helperAuto;
            W.projectDefaults = next;
            if (changed)
                note();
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
    isChatEnabled: () => true,
    getSettings: () => ({}),
    resolveRuntimeMode: (_provider: string, override?: string) => ({ mode: override ?? 'chat' }),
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
            if (W.helperStart === 'blocked')
                return { ok: false, message: 'Planner isn’t running. Wake it, then approve again.' };
            starts.takeStartRequest(projectPath, requestId);
            if (W.helperStart === 'refused')
                return { ok: false, message: 'A helper named impl-ipc already exists.' };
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
        if (W.grantSaveFails)
            throw new Error('Couldn’t save the permissions. Try again.');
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
            if (found)
                disposals.takeDisposeRequest(projectPath, helperId, found.request.orchestratorId);
            return { ok: true, delivered: true, message: '' };
        },
    };
});
import forge from 'node-forge';
import * as annexServer from './annex-server';
import * as projectStateStore from './project-state-store';
import * as finishedQuickStore from './finished-quick-agents-store';
import { _resetStartRequestsForTesting } from './helper-start-requests';
import { _resetDisposeRequestsForTesting } from './helper-dispose-requests';
import { callKey, recordGrantRequest, _resetGrantRequestsForTesting } from './grant-requests';
import { registerChatRuntime, clearChatRuntimes } from './agent-runtime';
import { type ChatEvent } from '../../shared/chat';
const NOW = 1800000000000; // 2027-01-15T08:00:00.000Z

// ── World ────────────────────────────────────────────────────────────────────
const APP = '/work/app';
const ts = (n: number) => NOW - 60000 + n * 1000;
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
        sendMessage: async (_blocks: unknown, opts: {
            delivery: string;
        }) => ({ delivery: opts.delivery === 'auto' ? 'prompt' : opts.delivery, messageId: `msg_${opts.delivery}` }),
        interrupt: async () => { },
        respondPermission: async () => { },
        answerQuestion: async () => { },
        getPendingPermissionOptions: (id: string) => (id === 'perm_1' ? PERMISSION_OPTIONS : undefined),
        hasPendingQuestion: (id: string) => id === 'q_1',
        getQueueState: () => (full ? { queuedMessageIds: ['msg_q'], queueStateSeq: 11, queueRemovalSupported: true } : { queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: false }),
        ...(full ? { removeQueued: async (ids: string[]) => ids, setModel: async () => { }, setLevel: async () => { } } : { setModel: async () => { } }),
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
    W.dispatcher = { enabled: false, newLayout: true, running: false, classicUnsaved: false };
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
            { sessionId: 'sess_prev', provider: 'claude-code', startedAt: NOW - 86400000, lastActiveAt: NOW - 86000000, endedAt: NOW - 86000000, lastSeq: 40 },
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
    (projectStateStore as unknown as {
        setForTests: (s: object) => void;
    }).setForTests({
        pinnedProjectIds: ['proj_app'], inactiveProjectIds: [], projectActivity: { proj_app: NOW - 5 * 60000, proj_docs: NOW - 9 * 86400000 }, idleDays: 7,
    });
    (finishedQuickStore as unknown as {
        setForTests: (s: object) => void;
    }).setForTests({
        proj_app: [
            { id: 'quick_done', projectId: 'proj_app', name: 'calm-heron', mission: 'Write the release notes', summary: 'Wrote docs/release.md', filesModified: ['docs/release.md'], exitCode: 0, completedAt: NOW - 3600000, parentAgentId: 'durable_chat' },
            { id: 'quick_stopped', projectId: 'proj_app', name: 'bold-lynx', mission: 'Profile the build', summary: null, filesModified: [], exitCode: 130, completedAt: NOW - 7200000, cancelled: true },
        ],
        proj_docs: [],
    });
    annexServer._testing.trackedQuickAgents.clear();
    annexServer._testing.trackedQuickAgents.set('quick_1', {
        id: 'quick_1', name: 'swift-fox', kind: 'quick', status: 'running', prompt: 'Fix the flaky test', model: null, orchestrator: 'claude-code',
        freeAgentMode: false, parentAgentId: 'durable_chat', projectId: 'proj_app', spawnedAt: NOW - 120000,
    });
    _resetStartRequestsForTesting({ keepListeners: true });
    _resetDisposeRequestsForTesting();
    _resetGrantRequestsForTesting({ keepListeners: true });
    W.grantSaves = [];
    W.grantSaveFails = false;
}
// ── Clients ──────────────────────────────────────────────────────────────────
function certificate(cn: string) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const cert = forge.pki.createCertificate();
    cert.publicKey = forge.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' }).toString());
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date(NOW - 86400000);
    cert.validity.notAfter = new Date(NOW + 365 * 86400000);
    cert.setSubject([{ name: 'commonName', value: cn }]);
    cert.setIssuer(cert.subject.attributes);
    cert.sign(forge.pki.privateKeyFromPem(keyPem), forge.md.sha256.create());
    return { cert: forge.pki.certificateToPem(cert), key: keyPem };
}
let port = 0;
let client: {
    cert: string;
    key: string;
};
let epoch = '';
interface Reply {
    status: number;
    body: any;
    headers?: Record<string, unknown>;
}
function send(method: string, route: string, body?: Buffer | object, opts: {
    client?: typeof client | null;
    headers?: Record<string, string>;
} = {}): Promise<Reply> {
    return new Promise((resolve, reject) => {
        const raw = Buffer.isBuffer(body) ? body : body ? Buffer.from(JSON.stringify(body)) : undefined;
        const req = https.request({ host: '127.0.0.1', port, path: route, method, ...(opts.client === null ? {} : opts.client ?? client),
            // Loopback self-signed test certificates; the phone pins the desktop certificate.
            rejectUnauthorized: false, agent: false,
            headers: { 'Content-Type': 'application/json', ...(raw && { 'Content-Length': String(raw.length) }), ...opts.headers } }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode!, body: data && !res.headers['content-type']?.startsWith('image/') ? JSON.parse(data) : null, headers: res.headers }));
        });
        req.on('error', reject);
        if (raw)
            req.write(raw);
        req.end();
    });
}
/** A busy machine is slow here, not wrong: each request is a fresh mTLS handshake. These only bound how long a failure takes to report. */
const TEST_TIMEOUT_MS = 30000;
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 10000 });
type FakeWs = EventEmitter & {
    readyState: number;
    send: ReturnType<typeof vi.fn>;
    ping: () => void;
    close: () => void;
};
async function connect(auth: 'mtls' | 'bearer' = 'mtls', opts: {
    iconRefs?: boolean;
    fingerprint?: string;
} = {}): Promise<FakeWs> {
    const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => { }, close: () => { } }) as FakeWs;
    if (opts.iconRefs)
        annexServer._testing.wsIconRefs.add(ws as never);
    annexServer._testing.wsAuthTypes.set(ws as never, auth);
    const fingerprint = opts.fingerprint ?? 'mobile-fixture-identity';
    if (auth === 'mtls')
        annexServer._testing.registerPeerSocket(ws as never, fingerprint, (W.peers.get(fingerprint) as {
            tlsCertificateFingerprint: string;
        }).tlsCertificateFingerprint);
    annexServer._testing.wss!.clients.add(ws as never);
    annexServer._testing.wss!.emit('connection', ws);
    // Incremental broadcasts can reach a new socket before its asynchronous snapshot.
    await eventually(() => expect(frames(ws).some((frame) => frame.type === 'snapshot')).toBe(true));
    return ws;
}
const frames = (ws: FakeWs) => ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));

describe('one-to-one phone review routes', { timeout: TEST_TIMEOUT_MS }, () => {
  beforeAll(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const server = certificate('clubhouse-review-desktop');
    client = certificate('mobile-fixture-identity');
    W.tls = { ...server, requestCert: true, rejectUnauthorized: false };
    W.tlsFingerprint = new crypto.X509Certificate(server.cert).fingerprint256;
    resetWorld();
    annexServer.start();
    await eventually(() => expect(annexServer.getStatus().port).toBeGreaterThan(0));
    port = annexServer.getStatus().port;
    epoch = annexServer._testing.mobileEpoch();
    const publicKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const pair = await send('POST', '/pair', { pin: annexServer.getStatus().pin, publicKey, alias: 'Review phone', icon: 'iphone', color: 'emerald', pairingMode: 'persistent' });
    expect(pair.status).toBe(200);
  }, TEST_TIMEOUT_MS);
  afterAll(() => { annexServer.stop(); clearChatRuntimes(); });
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(NOW); });
  it('projects the remote queue into an authenticated phone snapshot even without self-device filtering', async () => {
    resetWorld();
    const row = { requestId: 'relay_snapshot', origin: { machine: 'other', name: 'Other desktop', requestId: 'original' }, kind: 'call', projectId: '__app__', agent: { agentId: '__app__', name: 'Clubhouse' }, actions: [], actionLabels: [], where: 'app', toolName: 'example', target: null, summary: 'Other desktop: Review this call', detail: null, arguments: '{}', reason: null, allowEffect: 'One call', requestedAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 60_000).toISOString(), answers: ['allow_once', 'decline'] } as import('../../shared/mobile-control').MobileGrantRequest;
    setGrantRequestRelay({ list: () => [row], answer: vi.fn(async () => {}) });
    const ws = await connect();
    try {
      expect(frames(ws).find((frame) => frame.type === 'snapshot').payload.grantRequests).toContainEqual(row);
    } finally {
      setGrantRequestRelay(null);
      ws.readyState = 3;
      ws.emit('close', 1000);
      annexServer._testing.wss?.clients.delete(ws as never);
    }
  });

  it.each(['delete_agent', 'delete_agents', 'remote_create_group_project'] as const)('a one-to-one phone answers %s through the real mobile route', async (tool) => {
    resetWorld();
    const sockets: FakeWs[] = [];
    const open = async () => { const ws = await connect(); sockets.push(ws); return ws; };
    const saved = W.peers.get('mobile-fixture-identity');
    // One-to-one pairing predates network kind metadata. The icon identifies its UI surface.
    const peer = { ...saved, role: 'controller', icon: 'iphone' };
    delete peer.kind;
    W.peers.set('mobile-fixture-identity', peer);
    try {
      for (const answer of ['allow_once', 'decline'] as const) {
        const item = { project: 'App', agent: 'planner', worktree: 'keep', helpers: 'keep' };
        const args = tool === 'remote_create_group_project' ? { machine: 'asking-desktop', requestId: 'rc_parity' } : tool === 'delete_agents' ? { items: [item] } : item;
        const recorded = recordGrantRequest(callKey('durable_chat', tool, args), {
          kind: 'call', agentId: 'durable_chat', agentName: 'planner', projectPath: APP,
          actions: [tool === 'remote_create_group_project' ? 'connection.manage' : 'agent.dispose'],
          where: 'App', toolName: tool, argumentsText: JSON.stringify(args),
          ...(tool === 'delete_agents' && { deleteReview: { items: [{ index: 0, requestedProject: 'App', requestedAgent: 'planner', status: 'ready' as const, target: { project: APP, agentId: 'durable_chat', name: 'planner', worktreePath: `${APP}/.clubhouse/agents/planner` }, worktree: 'keep' as const, helpers: 'keep' as const, force: false, helperTargets: [] }] } }),
          ...(tool === 'remote_create_group_project' && { remoteCreateReview: { machine: 'asking-desktop', machineName: 'Desk', name: 'Team', scopeLabel: 'app', membershipLabel: 'none', excluded: [] } }),
        }, NOW);
        if (!recorded.ok) throw new Error('not recorded');
        const snapshot = frames(await open()).find((frame) => frame.type === 'snapshot').payload;
        const row = snapshot.grantRequests.find((request: { requestId: string }) => request.requestId === recorded.request.requestId);
        expect(row.answers).toEqual(['allow_once', 'decline']);
        const view = reviewApprovalView(row);
        const response = await send('POST', '/api/v1/mobile/commands', {
          version: 1, epoch, commandId: `parity_${tool}_${answer}`, type: 'grant.answer', requestId: row.requestId, answer,
          ...(view?.canonical && { reviewedDigest: crypto.createHash('sha256').update(view.canonical).digest('hex') }),
        });
        expect(response).toMatchObject({ status: 200, body: { status: 'completed', result: { requestId: row.requestId, answer } } });
        expect(frames(await open()).find((frame) => frame.type === 'snapshot').payload.grantRequests).not.toContainEqual(expect.objectContaining({ requestId: row.requestId }));
      }
    } finally {
      for (const ws of sockets) {
        ws.readyState = 3;
        ws.emit('close', 1000);
        annexServer._testing.wss?.clients.delete(ws as never);
      }
      W.peers.set('mobile-fixture-identity', saved);
      resetWorld();
    }
  });

it('gates save-patch review projection and answers by the negotiated phone viewer capability', async () => {
  resetWorld();
  const recorded = recordGrantRequest('patch-review-route', {
    kind: 'call', agentId: 'durable_chat', agentName: 'planner', projectPath: APP, actions: ['agent.dispose'], where: 'App', toolName: 'agent.deleteWithPatch',
    deleteReview: { items: [{ index: 0, requestedProject: 'App', requestedAgent: 'planner', status: 'ready', mode: 'save-patch', worktree: 'delete', helpers: 'keep', force: false, helperTargets: [] }] },
  }, NOW);
  if (!recorded.ok) throw new Error('not recorded');
  const ws = await connect();
  try {
    const snapshot = frames(ws).find((frame) => frame.type === 'snapshot').payload;
    const row = snapshot.grantRequests.find((request: { requestId: string }) => request.requestId === recorded.request.requestId);
    expect(row).toMatchObject({ reviewUnavailable: true, reviewUnavailableReason: 'newer_client', answers: [] });
    expect(row.deleteReview).toBeUndefined();
    const canonical = reviewApprovalView(recorded.request)!.canonical!;
    const command = { version: 1, epoch, commandId: 'patch-no-viewer-feature', type: 'grant.answer', requestId: row.requestId, answer: 'allow_once', reviewedDigest: crypto.createHash('sha256').update(canonical).digest('hex') };
    expect(await send('POST', '/api/v1/mobile/commands', command)).toMatchObject({ status: 409, body: { error: { code: 'review_unavailable' } } });
    expect(await send('POST', '/api/v1/mobile/commands', { ...command, commandId: 'patch-with-viewer-feature' }, { headers: { 'x-clubhouse-approval-features': 'delete-review-mode' } })).toMatchObject({ status: 200, body: { status: 'completed' } });
    expect(await send('POST', '/api/v1/mobile/commands', { ...command, commandId: 'patch-second-answer' }, { headers: { 'x-clubhouse-approval-features': 'delete-review-mode' } })).toMatchObject({ status: 404 });
  } finally {
    ws.readyState = 3;
    ws.emit('close', 1000);
    annexServer._testing.wss?.clients.delete(ws as never);
    resetWorld();
  }
});

  it('fetches a complete native permission over mTLS and binds approval to its current bytes', async () => {
    const input = { command: 'x'.repeat(2 * 1024 * 1024) };
    const pending = permissionQueue.createPermission('durable_term', 'Bash', input, undefined, 60_000);
    const route = `/api/v1/agents/durable_term/permissions/${pending.requestId}`;
    try {
      expect((await send('GET', route, undefined, { client: null })).status).toBe(401);
      expect((await send('GET', '/api/v1/agents/%/permissions/%')).status).toBe(400);
      const full = await send('GET', route);
      expect(full.status).toBe(200);
      expect(full.body.request.toolInput).toEqual(input);
      const answer = (reviewedDigest?: string) => send('POST', '/api/v1/agents/durable_term/permission-response', { requestId: pending.requestId, decision: 'allow', reviewedDigest });
      expect((await answer()).status).toBe(409);
      expect((await answer('wrong')).status).toBe(409);
      input.command += 'changed';
      expect((await answer(full.body.digest)).status).toBe(409);
      input.command = input.command.slice(0, -7);
      expect((await answer(full.body.digest)).status).toBe(200);
      expect(await pending.decision).toBe('allow');
      expect((await answer(full.body.digest)).status).toBe(404);
    } finally { permissionQueue.resolvePermission(pending.requestId, 'deny'); }
  });

  it('never allows a Dispatcher helper\'s over-limit request remotely, whatever was reviewed (#5685)', async () => {
    const helpers = await import('./mobile-dispatcher-helpers');
    const { fullEventDigest, queuedPermissionReview } = await import('./annex-full-events');
    const HELPER = 'dispatcher_helper_review';
    const isHelper = { now: false };
    const identity = vi.spyOn(helpers, 'dispatcherHelperIdentity').mockImplementation(async () => ({ ids: new Set(isHelper.now ? [HELPER] : []), sessionIds: new Set<string>() }));
    const big = () => ({ command: 'x'.repeat(2 * 1024 * 1024) });
    const reviewed = permissionQueue.createPermission(HELPER, 'Bash', big(), undefined, 60_000);
    const unread = permissionQueue.createPermission(HELPER, 'Bash', big(), undefined, 60_000);
    const small = permissionQueue.createPermission(HELPER, 'Bash', { command: 'ls' }, undefined, 60_000);
    const answer = (requestId: string, decision: string, reviewedDigest?: string, agentId = HELPER) =>
      send('POST', `/api/v1/agents/${agentId}/permission-response`, { requestId, decision, reviewedDigest });
    try {
      // A full read taken before ownership was known still can't carry an allow through settlement.
      const full = await send('GET', `/api/v1/agents/${HELPER}/permissions/${reviewed.requestId}`);
      expect(full.status).toBe(200);
      isHelper.now = true;
      expect(await answer(reviewed.requestId, 'allow', full.body.digest)).toMatchObject({ status: 409, body: { error: 'incomplete_representation' } });

      // A refused helper read leaves nothing reviewed: a matching digest is still refused once ownership reads differently.
      expect(await send('GET', `/api/v1/agents/${HELPER}/permissions/${unread.requestId}`)).toMatchObject({ status: 404, body: { error: 'agent_not_found' } });
      const request = permissionQueue.listPending().find((p) => p.requestId === unread.requestId)!;
      isHelper.now = false;
      expect((await answer(unread.requestId, 'allow', fullEventDigest(queuedPermissionReview(request)))).status).toBe(409);
      isHelper.now = true;

      // Deny still settles both.
      expect((await answer(reviewed.requestId, 'deny')).status).toBe(200);
      expect((await answer(unread.requestId, 'deny')).status).toBe(200);
      expect(await reviewed.decision).toBe('deny');
      expect(await unread.decision).toBe('deny');

      // An ordinary helper request keeps its agent/request binding.
      expect(await answer(small.requestId, 'allow', undefined, 'durable_term')).toMatchObject({ status: 403, body: { error: 'agent_mismatch' } });
      expect((await answer(small.requestId, 'allow')).status).toBe(200);
      expect(await small.decision).toBe('allow');
      expect(await answer(small.requestId, 'allow')).toMatchObject({ status: 404, body: { error: 'request_not_found' } });

      // An ordinary agent's over-limit request is unchanged: a full read lets it be allowed.
      const ordinary = permissionQueue.createPermission('durable_term', 'Bash', big(), undefined, 60_000);
      const ordinaryFull = await send('GET', `/api/v1/agents/durable_term/permissions/${ordinary.requestId}`);
      expect(ordinaryFull.status).toBe(200);
      expect((await answer(ordinary.requestId, 'allow', ordinaryFull.body.digest, 'durable_term')).status).toBe(200);
      expect(await ordinary.decision).toBe('allow');
    } finally {
      for (const p of [reviewed, unread, small]) permissionQueue.resolvePermission(p.requestId, 'deny');
      identity.mockRestore();
    }
  });

});
