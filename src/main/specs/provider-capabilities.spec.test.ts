import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixtures from '../../../specs/fixtures/provider-capabilities.json';
import { accessLevelsFor, quickToolsForAccess, startableAccess, type AccessLevel } from '../../shared/agent-access';
import { resolveLaunchPlan, resolveRuntimeModePure } from '../../shared/agent-launch-plan';
import type { ChatDriver, ChatDriverSession, ChatEventDraft, PermissionLevel } from '../../shared/chat';
import { scopeUsageLimits } from '../../shared/chat/usage-limits';
import { codexLevelSettings, codexTerminalSettings } from '../../shared/codex-policy-settings';
import {
  executionPolicyReason,
  helperExecutionPolicy,
  supportsIndependentCodexPolicy,
  type AgentApprovalPolicy,
  type ExecutionPolicy,
} from '../../shared/execution-policy';
import { autoPolicySkip, isLastResortProvider } from '../../shared/helper-routing';
import { PROVIDER_DESCRIPTORS, providerDescriptor } from '../../shared/providers/descriptors';
import { claudePermissionReason, isCliOwnCheck } from '../chat/claude/permission-reason';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { CopilotCliProvider } from '../orchestrators/copilot-cli-provider';
import { isCodexNoPlanError, parseCodexRateLimits, parseClaudeUsage, QuotaShapeError } from '../orchestrators/quota-probes';
import type { ModelList } from '../orchestrators/types';
import { clearChatDrivers, registerChatDriver, resolveChatDriver } from '../services/agent-runtime/chat-drivers';
import { ChatAsks, type AskHost } from '../services/agent-runtime/chat-asks';
import { TelemetryExportToolDisplay } from '../services/agent-runtime/telemetry-export-tool-display';
import { decideAutoProvider, type AutoCandidate } from '../services/helper-auto-policy';
import { checkCell, resolveAutoLevel } from '../services/helper-routing-cells';
import { getCopilotAuto, saveCopilotAuto } from '../services/orchestration-settings';
import { resolveProviderSelectionCatalog } from '../services/provider-selection-catalog';
import { resetAllSettingsStoresForTests } from '../services/settings-store';

let userData: string;

vi.mock('electron', () => ({
  app: { getPath: () => userData, isPackaged: false, getVersion: () => '1.0.0' },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/annex-permission-queue', () => ({
  clearForAgent: vi.fn(),
  register: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../orchestrators/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../orchestrators/shared')>();
  const findBinaryInPath = vi.fn((names: readonly string[]): string => `/mock/bin/${names[0]}`);
  return {
    ...actual,
    findBinaryInPath,
    findBinaryInPathAsync: vi.fn(async (names: readonly string[]) => findBinaryInPath(names)),
  };
});

beforeEach(() => {
  userData = mkdtempSync(path.join(os.tmpdir(), 'provider-capabilities-spec-'));
  resetAllSettingsStoresForTests();
  clearChatDrivers();
});

afterEach(() => {
  clearChatDrivers();
  rmSync(userData, { recursive: true, force: true });
});

describe.each([
  { feature: 'provider-claude-code.feature', cases: Object.values(fixtures.claude) },
  { feature: 'provider-codex.feature', cases: Object.values(fixtures.codex) },
  { feature: 'provider-copilot.feature', cases: Object.values(fixtures.copilot) },
])('$feature', ({ feature, cases }) => {
  it('binds every fixture to an exact unique scenario in the feature', () => {
    const content = readFileSync(new URL(`../../../specs/${feature}`, import.meta.url), 'utf8');
    const titles = [...content.matchAll(/^ {2}Scenario: (.+)$/gm)].map((match) => match[1]);
    const bound = cases.map(({ scenario }) => scenario);
    expect(new Set(bound).size).toBe(bound.length);
    for (const title of bound) {
      expect(titles.filter((candidate) => candidate === title), title).toHaveLength(1);
    }
  });
});

function fakeAskHarness(provider: string, liveLevel: PermissionLevel) {
  const emitted: ChatEventDraft[] = [];
  const respondPermission = vi.fn(async () => undefined);
  const session = {
    respondPermission,
    permissionReasonText: (id: string) => `reason:${id}`,
  } as unknown as ChatDriverSession;
  const host: AskHost = {
    agentId: 'helper-1',
    now: () => 1_800_000_000_000,
    session: () => session,
    requireSession: () => session,
    isSameLiveSession: (candidate): candidate is ChatDriverSession => candidate === session,
    liveLevel: () => liveLevel,
    state: () => 'running',
    setState: async () => undefined,
    emit: async (draft) => { emitted.push(draft); },
    resumeAfterWait: async () => undefined,
  };
  const display = new TelemetryExportToolDisplay();
  const asks = new ChatAsks({ provider, cwd: userData, unattended: () => true }, display, host);
  return { asks, emitted, respondPermission };
}

function makePermissionAsk(requestId: string, toolName: string, reason: ReturnType<typeof claudePermissionReason>, rawInput: unknown = { cmd: 'rm -rf /' }): Extract<ChatEventDraft, { type: 'permission_request' }> {
  return {
    type: 'permission_request',
    turnId: 'turn-1',
    data: {
      requestId,
      title: 'Run command',
      toolName,
      rawInput,
      ...(reason && { reason }),
      options: [
        { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
      ],
    },
  };
}

describe('Claude Code provider behavior', () => {
  it(fixtures.claude.accessAndOverrides.scenario, () => {
    const f = fixtures.claude.accessAndOverrides;
    expect(accessLevelsFor(f.provider, 'chat')).toEqual(f.expectedChatLevels);
    expect(accessLevelsFor(f.provider, 'terminal')).toEqual(f.expectedTerminalLevels);
    for (const runtime of f.runtimes) {
      expect(executionPolicyReason(f.provider, runtime as 'chat' | 'terminal' | 'headless', f.policy as ExecutionPolicy)).toBe(f.expectedReason);
    }
  });

  it(fixtures.claude.aliasesAndEffort.scenario, () => {
    const f = fixtures.claude.aliasesAndEffort;
    const provider = new ClaudeCodeProvider();
    const list: ModelList = {
      source: 'live',
      via: 'handshake',
      fetchedAt: f.now,
      models: f.catalogModels,
    };
    for (const model of f.acceptedModels) expect(provider.acceptsModel(model, list), model).toBe(true);
    for (const model of f.rejectedModels) expect(provider.acceptsModel(model, list), model).toBe(false);

    const effortCheck = resolveProviderSelectionCatalog(list, f.aliasForEffortCheck, f.effortToCheck, false, f.now, provider);
    expect(effortCheck.blocked).toBe(f.expectedEffortBlock);
  });

  it(fixtures.claude.unattendedSafetyChecks.scenario, async () => {
    const f = fixtures.claude.unattendedSafetyChecks;
    expect(PROVIDER_DESCRIPTORS[f.provider as 'claude-code'].asksAtFullAccess).toBe(f.expectedAsksAtFullAccess);
    for (const other of f.nonClaudeProviders) {
      expect(providerDescriptor(other)?.asksAtFullAccess, other).toBeUndefined();
    }
    for (const check of f.cliOwnChecks) {
      expect(isCliOwnCheck(claudePermissionReason(check))).toBe(true);
    }
    for (const check of f.humanRequiredChecks) {
      expect(isCliOwnCheck(claudePermissionReason(check))).toBe(false);
    }

    const { asks, emitted, respondPermission } = fakeAskHarness(f.provider, 'full_access');
    const ownReason = claudePermissionReason(f.cliOwnChecks[0]);
    for (let i = 1; i <= f.expectedMaxRepeatedDenials; i++) {
      const ask = makePermissionAsk(`req-${i}`, 'Bash', ownReason);
      asks.recordPermission(ask.data, ask.turnId);
      await expect(asks.denyUnattended(ask, ask)).resolves.toBe(true);
    }
    expect(respondPermission).toHaveBeenCalledTimes(f.expectedMaxRepeatedDenials);
    expect(emitted.filter((e) => e.type === 'permission_resolved')).toHaveLength(f.expectedMaxRepeatedDenials);
    expect(asks.hasUnsettledPermissions()).toBe(false);

    const fourth = makePermissionAsk('req-4', 'Bash', ownReason);
    asks.recordPermission(fourth.data, fourth.turnId);
    await expect(asks.denyUnattended(fourth, fourth)).resolves.toBe(false);

    const question = makePermissionAsk('req-q', 'AskUserQuestion', ownReason);
    asks.recordPermission(question.data, question.turnId);
    await expect(asks.denyUnattended(question, question)).resolves.toBe(false);
    const ruleAsk = makePermissionAsk('req-r', 'Bash', claudePermissionReason(f.humanRequiredChecks[0]));
    asks.recordPermission(ruleAsk.data, ruleAsk.turnId);
    await expect(asks.denyUnattended(ruleAsk, ruleAsk)).resolves.toBe(false);
  });

  it(fixtures.claude.capabilitiesAndHooks.scenario, () => {
    const f = fixtures.claude.capabilitiesAndHooks;
    expect(PROVIDER_DESCRIPTORS[f.provider as 'claude-code']).toMatchObject(f.expectedDescriptor);
  });

  it(fixtures.claude.usageWindows.scenario, () => {
    const f = fixtures.claude.usageWindows;
    const parsed = parseClaudeUsage(f.reply, f.asOf);
    expect(parsed.kind).toBe('windows');
    if (parsed.kind === 'windows') {
      expect(parsed.windows.map((w) => w.name)).toEqual(f.expectedWindowNames);
      expect(parsed.windows).toEqual(f.expectedWindows.map((w) => ({ ...w, asOf: f.asOf })));
    }
    const scoped = scopeUsageLimits(f.scopedLimits, { provider: f.provider, model: f.activeModel });
    expect(scoped.relevant.map((l) => l.window)).toEqual(f.expectedRelevantWindows);
    expect(scoped.other.map((l) => l.window)).toEqual(f.expectedOtherWindows);

    expect(parseClaudeUsage({ rate_limits_available: false }, f.asOf)).toEqual({ kind: 'not_applicable' });
    expect(() => parseClaudeUsage({ unexpected: true }, f.asOf)).toThrow(QuotaShapeError);
  });

  it(fixtures.claude.reserveEligibility.scenario, () => {
    const f = fixtures.claude.reserveEligibility;
    const budget = { mode: 'reset_aware' as const, reserves: { 'claude-code': f.retainedPercent, 'codex-cli': 20, 'antigravity-cli': 20 } };
    const blocked: AutoCandidate = {
      key: f.provider,
      provider: f.provider,
      quotaState: 'low',
      quotaLimitingWindow: 'fiveHour',
      weekly: { usedPercent: f.weeklyUsedPercent, resetsAtMs: f.now + 86_400_000 },
      fiveHour: { usedPercent: f.fiveHourUsedPercent, resetsAtMs: f.now + 3_600_000 },
      verified: true,
      load: 0,
      budgetQuota: {
        complete: true,
        asOfMs: f.now,
        windows: [
          { name: 'weekly', usedBp: f.weeklyUsedPercent * 100, resetsAtMs: f.now + 86_400_000 },
          { name: 'fiveHour', usedBp: f.fiveHourUsedPercent * 100, resetsAtMs: f.now + 3_600_000 },
        ],
      },
    };
    const reserveDecision = decideAutoProvider({ now: f.now, candidates: [blocked], cursors: {}, options: { budget } });
    expect(reserveDecision.ok).toBe(false);
    expect(reserveDecision.evaluations[0]).toMatchObject({
      excluded: f.expectedReserveExclusion,
      blockingWindow: f.expectedBlockingWindow,
    });

    const missingDecision = decideAutoProvider({
      now: f.now,
      candidates: [{ ...blocked, quotaState: 'unknown', budgetQuota: { complete: false, asOfMs: f.now - 3_600_000, windows: [] } }],
      cursors: {},
      options: { budget },
    });
    expect(missingDecision.ok).toBe(false);
    expect(missingDecision.evaluations[0].excluded).toBe(f.expectedIncompleteExclusion);

    const staleOnlyDecision = decideAutoProvider({
      now: f.now,
      candidates: [{
        ...blocked,
        budgetQuota: { ...blocked.budgetQuota!, asOfMs: f.now - 3_600_000 },
      }],
      cursors: {},
      options: { budget },
    });
    expect(staleOnlyDecision.ok).toBe(false);
    expect(staleOnlyDecision.evaluations[0].excluded).toBe(f.expectedIncompleteExclusion);
  });
});

describe('Codex provider behavior', () => {
  it(fixtures.codex.accessMatrix.scenario, () => {
    const f = fixtures.codex.accessMatrix;
    expect(accessLevelsFor(f.provider, 'chat')).toEqual(f.expectedChatLevels);
    expect(accessLevelsFor(f.provider, 'terminal')).toEqual(f.expectedTerminalLevels);
    for (const clamp of f.terminalClamps) {
      expect(startableAccess(clamp.saved as AccessLevel, f.provider, 'terminal')).toBe(clamp.expected);
    }
  });

  it(fixtures.codex.independentOverrides.scenario, () => {
    const f = fixtures.codex.independentOverrides;
    for (const c of f.cases) {
      expect(codexLevelSettings(c.level as AccessLevel, c.overrides as ExecutionPolicy)).toEqual(c.expected);
    }
    expect(codexTerminalSettings(f.terminalUnset)).toEqual(f.expectedTerminalUnset);
  });

  it(fixtures.codex.neverAskPreservesSandbox.scenario, () => {
    const f = fixtures.codex.neverAskPreservesSandbox;
    const policy = f.policy as ExecutionPolicy;
    for (const runtime of f.allowedRuntimes) {
      expect(executionPolicyReason(f.provider, runtime as 'chat' | 'terminal' | 'headless', policy)).toBeUndefined();
    }
    expect(codexLevelSettings('auto', policy)).toEqual(f.expectedAutoMapping);
    expect(codexLevelSettings('full_access', policy)).toEqual(f.expectedFullAccessMapping);
    for (const approvalPolicy of f.disallowedHeadlessApprovals) {
      expect(executionPolicyReason(f.provider, 'headless', { approvalPolicy: approvalPolicy as AgentApprovalPolicy })).toBe(f.expectedHeadlessReason);
    }
  });

  it(fixtures.codex.runtimeAndVersionLimits.scenario, () => {
    const f = fixtures.codex.runtimeAndVersionLimits;
    expect(executionPolicyReason(f.provider, 'terminal', { approvalPolicy: 'untrusted' })).toBe(f.expectedTerminalUntrustedReason);
    expect(executionPolicyReason(f.provider, 'headless', { sandbox: 'read-only' }, true)).toBe(f.expectedHeadlessResumeReason);
    for (const version of f.unsupportedVersions) {
      expect(supportsIndependentCodexPolicy(version), version).toBe(false);
    }
    for (const version of f.supportedVersions) {
      expect(supportsIndependentCodexPolicy(version), version).toBe(true);
    }
    const plan = resolveLaunchPlan(
      { orchestrator: 'codex-cli', sandbox: 'read-only', approvalPolicy: 'untrusted', access: 'ask' },
      { request: { kind: 'durable' }, chatEnabled: true, providerRuntime: {}, legacyPermissionMode: 'auto' },
      { chatCliVersion: f.unsupportedVersions[0], chatCandidates: ['codex_app_server'] },
    );
    expect(plan.runtime.willUseChat).toBe(false);
    expect(plan.refusal).toBe('execution_policy');
  });

  it(fixtures.codex.helperInheritance.scenario, () => {
    const f = fixtures.codex.helperInheritance;
    const parent = f.parentPolicy as ExecutionPolicy;
    expect(helperExecutionPolicy({}, parent, f.ceiling as AccessLevel)).toEqual(f.inheritedExpected);
    expect(() => helperExecutionPolicy(f.escalatingSandbox as ExecutionPolicy, parent, f.ceiling as AccessLevel)).toThrow(/sandbox/);
    expect(() => helperExecutionPolicy(f.escalatingApproval as ExecutionPolicy, parent, f.ceiling as AccessLevel)).toThrow(/approval policy/);
    expect(() => helperExecutionPolicy(f.unboundEscalation as ExecutionPolicy, undefined, f.unboundCeiling as AccessLevel)).toThrow(/access ceiling/);
  });

  it(fixtures.codex.structuredRateLimits.scenario, () => {
    const f = fixtures.codex.structuredRateLimits;
    const parsed = parseCodexRateLimits(f.snapshotPrimaryWeek, f.asOf);
    expect(parsed).toMatchObject({
      kind: 'windows',
      calibrationPlan: 'pro',
      windows: [
        { name: 'week', usedPercent: 45, resetsAt: f.resetSecondsWeek * 1000, asOf: f.asOf },
        { name: '5h', usedPercent: 70, resetsAt: f.resetSecondsFiveHour * 1000, asOf: f.asOf },
      ],
    });
    const exhausted = parseCodexRateLimits(f.snapshotExhausted, f.asOf);
    expect(exhausted.kind === 'windows' && exhausted.windows.find((w) => w.name === '5h')?.limitReached).toBe(true);
    expect(exhausted.kind === 'windows' && exhausted.windows.find((w) => w.name === 'week')?.limitReached).toBeUndefined();
    const emptyExhausted = parseCodexRateLimits(f.snapshotEmptyExhausted, f.asOf);
    expect(emptyExhausted).toEqual({ kind: 'windows', windows: [{ name: 'window', limitReached: true, asOf: f.asOf }] });
    expect(isCodexNoPlanError(new Error(f.noPlanErrorMessage))).toBe(true);
  });
});

describe('GitHub Copilot provider behavior', () => {
  it(fixtures.copilot.defaultOptOut.scenario, async () => {
    const f = fixtures.copilot.defaultOptOut;
    expect(getCopilotAuto()).toBe(f.expectedDefaultCopilotAuto);
    expect(autoPolicySkip(f.provider, getCopilotAuto())).toBeUndefined();

    await saveCopilotAuto(false);
    expect(getCopilotAuto()).toBe(false);
    expect(autoPolicySkip(f.provider, getCopilotAuto())).toBe(f.expectedSkipWhenOff);
  });

  it(fixtures.copilot.lastResortRanking.scenario, () => {
    const f = fixtures.copilot.lastResortRanking;
    expect(isLastResortProvider(f.provider)).toBe(f.expectedLastResort);
    const copilot: AutoCandidate = {
      key: f.provider,
      provider: f.provider,
      quotaState: 'unknown',
      quotaUnknownReason: 'not_supported',
      verified: true,
      load: 0,
    };
    const claudeLow: AutoCandidate = {
      key: 'claude-code',
      provider: 'claude-code',
      quotaState: 'low',
      weekly: { usedPercent: 85, resetsAtMs: f.now + 86_400_000 },
      verified: true,
      load: 0,
    };
    const codexUnreadable: AutoCandidate = {
      key: 'codex-cli',
      provider: 'codex-cli',
      quotaState: 'unknown',
      quotaUnknownReason: 'read_failed',
      verified: true,
      load: 0,
    };
    expect(decideAutoProvider({ now: f.now, candidates: [copilot, claudeLow], cursors: {} })).toMatchObject({ ok: true, provider: f.expectedMeasuredWinner });
    expect(decideAutoProvider({
      now: f.now,
      candidates: [copilot, { ...claudeLow, quotaState: 'exhausted' }, codexUnreadable],
      cursors: {},
    })).toMatchObject({ ok: true, provider: f.expectedUnmeasuredWinner });
    expect(decideAutoProvider({
      now: f.now,
      candidates: [copilot, { ...claudeLow, quotaState: 'exhausted' }, { ...codexUnreadable, quotaState: 'near_limit' }],
      cursors: {},
    })).toMatchObject({ ok: true, provider: f.expectedLastResortWinner, reason: f.expectedLastResortReason, tier: f.expectedLastResortTier });

    const budget = { mode: 'reset_aware' as const, reserves: { 'claude-code': 20, 'codex-cli': 20, 'antigravity-cli': 20 } };
    expect(decideAutoProvider({
      now: f.now,
      candidates: [copilot, { ...claudeLow, quotaState: 'exhausted' }],
      cursors: {},
      options: { budget },
    })).toMatchObject({ ok: true, provider: f.expectedLastResortWinner, tier: f.expectedLastResortTier });
  });

  it(fixtures.copilot.accessAndOverrides.scenario, () => {
    const f = fixtures.copilot.accessAndOverrides;
    expect(accessLevelsFor(f.provider, 'chat')).toEqual(f.expectedChatLevels);
    expect(accessLevelsFor(f.provider, 'terminal')).toEqual(f.expectedTerminalLevels);
    for (const clamp of f.clamps) {
      if (clamp.runtime === 'chat') {
        const plan = resolveLaunchPlan(
          { orchestrator: 'copilot-cli', runtimeMode: 'chat', access: clamp.saved as AccessLevel, freeAgentMode: clamp.saved === 'auto' || clamp.saved === 'full_access' },
          { request: { kind: 'durable' }, chatEnabled: true, providerRuntime: { [f.provider]: { mode: 'chat' } }, legacyPermissionMode: 'auto' },
          { chatCandidates: ['copilot_sdk'] },
        );
        expect(plan.runtime.willUseChat).toBe(true);
        expect(plan.access.requested).toBe(clamp.saved);
        expect(plan.access.effective).toBe(clamp.expected);
        expect(plan.access.clampedByRuntime).toBe(true);
      } else {
        expect(startableAccess(clamp.saved as AccessLevel, f.provider, 'terminal')).toBe(clamp.expected);
      }
    }
    for (const runtime of f.runtimes) {
      expect(executionPolicyReason(f.provider, runtime as 'chat' | 'terminal' | 'headless', f.policy as ExecutionPolicy)).toMatch(/No verified mapping/);
    }
  });

  it(fixtures.copilot.fixedDriverAndHooks.scenario, () => {
    const f = fixtures.copilot.fixedDriverAndHooks;
    const runtime = resolveRuntimeModePure(f.provider, undefined, {
      chatEnabled: true,
      providerRuntime: { [f.provider]: { mode: 'chat', driver: f.staleDriver as 'claude_agent_sdk' } },
    });
    expect(runtime).toEqual({ mode: 'chat', driver: f.expectedFixedDriver });

    const foreignDriver = { id: f.staleDriver, provider: 'claude-code' } as unknown as ChatDriver;
    registerChatDriver(foreignDriver);
    expect(resolveChatDriver(f.provider, f.staleDriver as 'claude_agent_sdk')).toBeUndefined();

    const plan = resolveLaunchPlan(
      { orchestrator: 'copilot-cli', runtimeMode: 'chat' },
      { request: { kind: 'durable' }, chatEnabled: true, providerRuntime: {}, legacyPermissionMode: 'auto' },
      { copilotTerminalHooks: true },
    );
    expect(plan.refusal).toBe(f.expectedHookConflictRefusal);
  });

  it(fixtures.copilot.presetsAndAutoAlias.scenario, async () => {
    const f = fixtures.copilot.presetsAndAutoAlias;
    expect(await checkCell(f.provider, f.autoAliasCell)).toMatchObject({
      state: 'stale',
      staleReason: f.expectedStaleReason,
    });
    await saveCopilotAuto(false);
    expect(await resolveAutoLevel(f.provider, f.level as 'medium')).toMatchObject({
      ok: true,
      provider: f.provider,
      model: f.expectedBuiltinModel,
      effort: f.expectedBuiltinEffort,
    });
  });

  it(fixtures.copilot.quickToolsAndHeadless.scenario, async () => {
    const f = fixtures.copilot.quickToolsAndHeadless;
    const descriptor = PROVIDER_DESCRIPTORS[f.provider as 'copilot-cli'];
    expect(descriptor.quickToolsIgnoreAccess).toBe(true);
    expect(descriptor.omitsQuickDefaultAllowedTools).toBe(true);
    // Non-Copilot baseline confirms quickToolsForAccess actually strips commands/edits below Auto.
    expect(quickToolsForAccess(f.defaultQuickTools, 'ask')).toEqual(['read', 'search']);

    const provider = new CopilotCliProvider();
    expect(await provider.buildHeadlessCommand({ cwd: userData, mission: '', resume: true })).toBeNull();
    const cmd = await provider.buildHeadlessCommand({ cwd: userData, mission: f.mission, resume: true, sessionId: f.sessionId });
    expect(cmd).not.toBeNull();
    for (const flag of f.expectedHeadlessFlags) {
      expect(cmd!.args).toContain(flag);
    }
    expect(cmd!.args).not.toContain('--resume');
    expect(cmd!.args).not.toContain(f.sessionId);
  });
});
