import { assertManagedProviderPlatform, managedProviderPlatformCapability } from './managed-provider-platform';
/** Guided provider changes. V2 prepares a missing managed primary file for the
 * read-only Codex terminal lane and delegates other managed targets (chat,
 * managed skills, and non-Codex CLIs) to deliverManagedSetup at wake; neither
 * version implicitly stops, wakes or transfers session context. */
import { createHash } from 'node:crypto';
import { getDurableConfig, updateDurableConfig, flushAgentConfig, peekCachedDurableConfig, peekDurableConfigsChecked } from './agent-config';
import { agentRegistry } from './agent-registry';
import { agentTransitionGeneration, withAgentTransition } from './agent-transition';
import { isAgentRunning, isAgentStopping, checkAvailability, resolveOrchestrator, waitForAgentStopped } from './agent-system';
import { sessionCaptureFor, hasSessionCaptureFailure, noteSessionCaptureFailure } from './session-capture-barrier';
import { effectiveOrchestrators } from './mobile-agents';
import { readLaunchWrapper, readProjectAgentDefaults } from './agent-settings-service';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { isChatEnabled } from './chat-runtime-settings';
import { resolveChatDriver } from './agent-runtime/chat-drivers';
import { resolveLaunchRuntimePreference } from './agent-runtime/launch-runtime-preference';
import { agentAccess } from './free-agent-settings';
import { accessLevelsFor } from '../../shared/agent-access';
import { MobileControlError } from './mobile-control';
import { isDispatcherPath } from './dispatcher/dispatcher-paths';
import { modelsChosenByHand } from './dispatcher/dispatcher-models';
import type { DurableAgentConfig, DurableConfigUpdates, ProviderMoveProvenance } from '../../shared/types';
import type { ProviderControlReceipt, ProviderNextWake, ProviderSelection } from '../../shared/mobile-control';
import { isDeepStrictEqual } from 'node:util';
import { previewManagedProviderTransition, prepareManagedProviderTransition, managedProviderMarker, managedProviderCommitFence, providerSettingsCommitFence, type ManagedProviderDelivery, type ManagedProviderPlan } from './managed-provider-transition';
import { renderManagedInstructions, resolveManagedSetup } from './managed-agents/delivery';
import { ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES } from '../../shared/providers/antigravity';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { readProviderSelectionCatalog, resolveProviderSelectionCatalog } from './provider-selection-catalog';
import { readMoveHandoff } from './provider-move-handoff';
import { readPreservedQueue } from './provider-move-bootstrap';
import { TERMINAL_REFUSALS, isTerminalRefusal } from '../../shared/provider-move-guidance';
import { stringifyWithExactIntegers } from '../util/exact-json';

export interface ProviderMoveHandoffOptions {
  requireHandoff?: boolean;
  handoffId?: string;
  /** Moves to another CLI's Terminal view and leaves a saved handoff where it is (#6815). */
  withoutContext?: boolean;
}

export type MoveHandoffPreview =
  | { present: true; handoffId: string; writtenAt: string; helperCount: number; summaryBytes: number }
  | { present: false };

export interface ProviderMoveCommitOptions extends ProviderMoveHandoffOptions {
  reason?: string;
  resetsAt?: string;
  bootstrap?: boolean;
  transcriptSessionId?: string;
}

export interface ProviderControlActor {
  key: string;
  assertAuthorized: () => void | Promise<void>;
  assertCommitAuthorized?: () => void;
  /** Opt-in final fence for a recipient control using the unchanged v1 proposal. */
  assertLegacyCommitAuthorized?: (agent: DurableAgentConfig | null) => void;
  /** Invoked once durable persistence is acknowledged, before post-commit next-wake verification. */
  onCommitted?: (agent: DurableAgentConfig) => void;
  /** Main-only, never read from a request: this caller's moves ask for saved context unless it opts out. */
  defaultMoveContext?: boolean;
}
/** Main-only witness, never serialized in a preview receipt. */
export interface ProviderPreviewWitness {
  catalogFingerprint?: string;
  markerStale?: boolean;
  delivery?: ManagedProviderDelivery;
  handoffDigest?: string | null;
  assertCurrent?: (agent: DurableAgentConfig) => void;
  assertBeforeCreate?: (agent: DurableAgentConfig) => void;
}
const hash = (value: unknown): string => createHash('sha256').update(stringifyWithExactIntegers(value)).digest('hex');

/** Verify a managed agent's rendered instructions fit Antigravity's per-file limit (#5893). */
async function checkManagedAntigravityInstructionsLimit(projectPath: string, config: DurableAgentConfig): Promise<{ blocked: string | null; fingerprint: string }> {
  const { managedAgents } = await import('./managed-agents');
  const resolved = await resolveManagedSetup(managedAgents(), config.managed!, config);
  const rendered = await renderManagedInstructions(projectPath, config, resolved);
  const bytes = Buffer.byteLength(rendered, 'utf-8');
  return {
    blocked: bytes > ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES ? 'antigravity_instructions_too_large' : null,
    fingerprint: hash(rendered),
  };
}
const snapshot = (value: DurableAgentConfig): DurableAgentConfig => JSON.parse(JSON.stringify(value));
const fail = (code: string): never => { throw new MobileControlError(code, 409); };

const refuseBlocked = (code: string): never => {
  if (!isTerminalRefusal(code)) return fail(code);
  throw new MobileControlError(code, 409, 'rejected', TERMINAL_REFUSALS[code].message);
};
function assertMoveContextRequest(options: ProviderMoveCommitOptions | undefined): void {
  if (options?.withoutContext && (options.requireHandoff === true || options.handoffId !== undefined || options.bootstrap === true)) fail('invalid_args');
}
/** Only a Terminal move needs to distinguish a missing handoff from an unreadable one. */
async function inspectMoveHandoff(agentId: string, terminal: boolean) {
  if (!terminal) return { handoff: await readMoveHandoff(agentId), unreadable: false };
  try {
    return { handoff: await readMoveHandoff(agentId, { strict: true }), unreadable: false };
  } catch {
    // telemetry-exempt: report a fixed refusal without the file path or handoff content.
    return { handoff: null, unreadable: true };
  }
}

/** A queue that can't be read in full counts as waiting work. Reads only. */
async function hasSavedQueue(agentId: string): Promise<boolean> {
  try { return (await readPreservedQueue(agentId, { strict: true })).length > 0; }
  catch { return true; /* telemetry-exempt: the move is refused; queued text is never logged. */ }
}

function selectionIntent(selection: ProviderSelection) {
  if (selection.contractVersion !== undefined && selection.contractVersion !== 2) return fail('unsupported_version');
  if (selection.contractVersion !== 2) {
    if (selection.model !== undefined || selection.effort !== undefined) return fail('unsupported_version');
    return null;
  }
  const model = selection.model;
  if (model !== undefined && (model.kind === 'selected' ? !model.id || model.id === 'default' || model.id.length > 256 : model.kind !== 'provider_default')) return fail('invalid_selection');
  if (selection.effort !== undefined && selection.effort !== null && typeof selection.effort !== 'string') return fail('invalid_selection');
  const normalizedModel = model === undefined ? undefined : model.kind === 'selected' ? { kind: 'selected' as const, id: model.id } : { kind: 'provider_default' as const };
  return { contractVersion: 2 as const, ...(normalizedModel !== undefined && { model: normalizedModel }), ...(selection.effort !== undefined && { effort: selection.effort }) };
}
export function providerNextWake(config: DurableAgentConfig, effectiveProvider: string): ProviderNextWake {
  const model = config.model && config.model !== 'default' ? config.model : null;
  return { provider: effectiveProvider, providerOverride: config.orchestrator ?? null,
    model: { value: model, source: model ? 'agent' : 'provider_default' },
    effort: { value: config.effort || null, source: config.effort ? 'agent' : 'provider_default' } };
}
function needsManagedMarkerWrite(delivery: ManagedProviderDelivery | undefined, config: DurableAgentConfig | null, markerStale = false): boolean {
  if (!config?.managed) return false;
  return delivery === 'managed_at_wake' ? !!config.providerTransition : (!config.providerTransition || markerStale);
}
function proposedConfig(config: DurableAgentConfig, current: string, provider: string, selection: ProviderSelection, markerWrite = false, clearMarker = false): DurableAgentConfig {
  const next = snapshot(config);
  // A no-op keeps an inherited provider inherited. A real setting update pins
  // the effective provider, matching the guarded durable write below. Preparing
  // or clearing a managed marker is also a write and previews that explicit pin.
  if (provider !== current || selection.model !== undefined || selection.effort !== undefined || markerWrite) next.orchestrator = provider;
  if (provider !== current) {
    delete next.model; delete next.effort; delete next.contextWindow; delete next.routing; delete next.lastSessionId; delete next.providerTransition;
    for (const session of next.sessionHistory ?? []) session.orchestrator ??= current;
  }
  if (clearMarker) delete next.providerTransition;
  if (selection.model !== undefined) {
    const model = selection.model.kind === 'selected' ? selection.model.id : undefined;
    if (model !== next.model) { delete next.effort; delete next.routing; }
    if (model) next.model = model; else delete next.model;
  }
  if (selection.effort !== undefined) {
    if (selection.effort === null) delete next.effort; else next.effort = selection.effort;
  }
  return next;
}

/** While its models are chosen by hand (#3191), the Dispatcher's provider is a pick, changed in Settings, never here. */
export const DISPATCHER_MODELS_BY_HAND_MESSAGE = 'The Dispatcher’s models are chosen by hand. Change its provider in Settings > Dispatcher, or turn off Choose models yourself first.';
function assertNotChosenByHand(projectPath: string): void {
  if (isDispatcherPath(projectPath) && modelsChosenByHand()) throw new MobileControlError('dispatcher_models_by_hand', 409, 'rejected', DISPATCHER_MODELS_BY_HAND_MESSAGE);
}

export async function previewAgentProvider(projectPath: string, agentId: string, providerId: string, actor: ProviderControlActor, tokenGeneration?: number, selection: ProviderSelection = {}, witness?: ProviderPreviewWitness, handoffOptions?: ProviderMoveHandoffOptions) {
  const intent = selectionIntent(selection);
  assertMoveContextRequest(handoffOptions);
  await actor.assertAuthorized();
  assertNotChosenByHand(projectPath);
  if (intent && isDispatcherPath(projectPath)) return fail('dispatcher_models_automatic');
  const found = await getDurableConfig(projectPath, agentId, intent ? { forLaunch: true } : undefined);
  if (!found || isDisposedAgent(found)) return fail('agent_not_found');
  const config = snapshot(found);
  if (intent && (config.managed || config.providerTransition)) assertManagedProviderPlatform();
  const generation = agentTransitionGeneration(agentId);
  const current = await resolveOrchestrator(projectPath, config.orchestrator);
  const allowed = effectiveOrchestrators();
  if (!allowed.some((p) => p.id === providerId)) return fail('orchestrator_unavailable');
  const provider = await resolveOrchestrator(projectPath, providerId);
  const defaults = await readProjectAgentDefaults(projectPath, intent ? { strict: true } : {});
  const wrapper = intent ? await readLaunchWrapper(projectPath, { strict: true }) : undefined;
  const availability = await checkAvailability(projectPath, providerId);
  const cwd = config.worktreePath || projectPath;
  let instructions: 'equivalent' | 'different' | 'unverified' = 'unverified';
  let instructionFingerprint: string | null = null;
  let managedBlocked: string | null = null;
  let managedPreparation: 'create' | 'keep' | 'deliver_on_wake' | null = null;
  let managedPlan: ManagedProviderPlan | undefined;
  let planDelivery: ManagedProviderDelivery | undefined;
  try {
    let antigravityFingerprint: string | null = null;
    if (config.managed && providerDescriptor(providerId)?.hasManagedInstructionsByteBudget) {
      const limit = await checkManagedAntigravityInstructionsLimit(projectPath, config);
      antigravityFingerprint = limit.fingerprint;
      if (limit.blocked) {
        managedBlocked = limit.blocked;
        instructionFingerprint = limit.fingerprint;
        instructions = 'different';
      }
    }
    if (!managedBlocked) {
      if (intent && config.managed) {
        const plan = await previewManagedProviderTransition(projectPath, config, current, provider, { reestablishMarker: true });
        managedPlan = plan;
        planDelivery = plan.delivery ?? 'read_only_managed';
        if (witness) {
          witness.markerStale = plan.markerStale;
          witness.delivery = planDelivery;
        }
        instructionFingerprint = antigravityFingerprint ? hash([plan.fingerprint, antigravityFingerprint]) : plan.fingerprint;
        managedBlocked = plan.blocked;
        managedPreparation = planDelivery === 'managed_at_wake' ? 'deliver_on_wake' : (plan.target ? 'keep' : 'create');
        instructions = plan.blocked ? 'different' : 'equivalent';
      } else {
        if (!current.inspectInstructions || !provider.inspectInstructions) throw new Error('instruction_inspection_unsupported');
        const [before, after] = await Promise.all([current.inspectInstructions(cwd), provider.inspectInstructions(cwd)]);
        instructionFingerprint = antigravityFingerprint ? hash([before, after, antigravityFingerprint]) : hash([before, after]);
        instructions = before === after ? 'equivalent' : 'different';
      }
    }
  } catch (err) {
    if ((intent || providerDescriptor(providerId)?.hasManagedInstructionsByteBudget) && config.managed) managedBlocked = err instanceof MobileControlError ? err.code : 'managed_instructions_unreadable';
    /* telemetry-exempt: unreadable instructions block without logging their contents. */
  }
  const activeProvider = agentRegistry.get(agentId)?.orchestrator ?? null;
  const state = isAgentStopping(agentId) || sessionCaptureFor(agentId) ? 'stopping'
    : isAgentRunning(agentId) ? 'running' : activeProvider ? 'starting'
      : config.creation?.state === 'creating' ? 'creating' : 'sleeping';
  // Hashed into `expectedState`.
  const mode = resolveLaunchRuntimePreference(providerId, config.runtimeMode);
  const terminalMove = providerId !== current.id && mode.mode === 'terminal';
  const withoutContext = handoffOptions?.withoutContext === true;
  if (withoutContext && !terminalMove) return fail('terminal_context_option_unavailable');
  // The project's legacy permission rules can't be carried to another CLI, but they never reach a managed agent (#3243, #3245).
  const legacyRules = !config.managed && ((defaults?.permissions?.deny?.length ?? 0) > 0 || (defaults?.permissions?.allow?.length ?? 0) > 0);
  const markerWrite = intent ? needsManagedMarkerWrite(planDelivery, config, managedPlan?.markerStale) : false;
  const clearMarker = intent ? (planDelivery === 'managed_at_wake' && !!config.providerTransition) : false;
  const proposed = proposedConfig(config, current.id, providerId, selection, markerWrite, clearMarker);
  const catalog = intent ? await readProviderSelectionCatalog(provider, proposed.model, proposed.effort, !!proposed.model && proposed.model !== 'default') : null;
  if (witness && catalog) witness.catalogFingerprint = catalog.fingerprint;
  const { handoff, unreadable } = await inspectMoveHandoff(agentId, terminalMove);
  const requestedHandoffId = handoffOptions?.handoffId;
  const handoffRequired = handoffOptions?.requireHandoff === true || requestedHandoffId !== undefined;
  const handoffMatches = !!handoff && (requestedHandoffId === undefined || handoff.handoffId === requestedHandoffId);
  const handoffBlocked = handoffRequired && !handoffMatches ? 'move_handoff_missing' : null;
  if (witness) witness.handoffDigest = handoff?.digest ?? null;
  const moveHandoff: MoveHandoffPreview = handoff
    ? {
        present: true,
        handoffId: handoff.handoffId,
        writtenAt: handoff.writtenAt,
        helperCount: handoff.helpers.length,
        summaryBytes: Buffer.byteLength(handoff.summary, 'utf8'),
      }
    : { present: false };
  // Terminal can't confirm that saved context reaches it. Opting out can't cover work already held for
  // a next wake: a move drops an undelivered bootstrap, and a wake sends the saved queue whatever the CLI.
  // The pending flag is only read here; a Chat start from the app can leave it set after a session exists.
  const contextHeld = !terminalMove ? null
    : unreadable ? 'terminal_context_unreadable'
      : config.providerMove?.bootstrapPending ? 'terminal_context_pending'
        : await hasSavedQueue(agentId) ? 'terminal_context_held' : null;
  const contextRequested = terminalMove && !withoutContext && (!!handoff || handoffRequired || actor.defaultMoveContext === true);
  const refusal = config.managed?.plugins?.length && !intent ? 'managed_plugin_move_requires_v2'
    : state !== 'sleeping' ? `agent_${state}`
    : hasSessionCaptureFailure(agentId) ? 'session_capture_failed'
    : !availability.available ? 'orchestrator_unavailable'
      : ((providerId !== current.id && legacyRules) || !provider.getCapabilities().permissions || !accessLevelsFor(providerId, mode.mode === 'chat' ? 'chat' : 'terminal').includes(agentAccess(config, projectPath))) ? 'incompatible_permissions'
        : mode.mode === 'chat' && (!isChatEnabled() || !resolveChatDriver(providerId, mode.driver)) ? 'incompatible_runtime'
          : intent && !actor.assertCommitAuthorized ? 'commit_authority_unverified'
            : intent && (wrapper || defaults.commandPrefix) ? 'managed_delivery_unsupported'
              : intent && !config.managed && current.id !== providerId ? 'managed_transition_required'
          : intent && current.id === providerId && config.contextWindow && proposed.model !== config.model ? 'context_choice_requires_review'
            : handoffBlocked ?? managedBlocked ?? (instructions !== 'equivalent' ? 'instructions_not_equivalent' : catalog?.blocked ?? null);
  // Last, so any other refusal is the one reported.
  // Only a caller with the default can send the opt-out, so only it is offered one.
  const contextRefusal = actor.defaultMoveContext === true ? 'terminal_context_unverified' : 'terminal_context_phone';
  const blocked = refusal ?? contextHeld ?? (contextRequested ? contextRefusal : null);
  await actor.assertAuthorized();
  const fresh = await getDurableConfig(projectPath, agentId, intent ? { forLaunch: true } : undefined);
  actor.assertLegacyCommitAuthorized?.(fresh);
  if (hash(resolveLaunchRuntimePreference(providerId, config.runtimeMode)) !== hash(mode)) return fail('stale_state');
  if (hash(fresh) !== hash(config) || agentTransitionGeneration(agentId) !== generation) return fail('stale_state');
  const { handoff: freshHandoff, unreadable: nowUnreadable } = await inspectMoveHandoff(agentId, terminalMove);
  if (nowUnreadable !== unreadable) return fail('stale_state');
  if ((freshHandoff?.handoffId ?? null) !== (handoff?.handoffId ?? null) || (freshHandoff?.digest ?? null) !== (handoff?.digest ?? null)) {
    return fail('stale_state');
  }
  // Secrets and source text participate only in this opaque precondition; neither is returned/logged.
  const precondition = [actor.key, projectPath, config, tokenGeneration ?? generation, providerId, current.id, state,
    defaults, mode, agentAccess(config, projectPath), instructionFingerprint, blocked];
  const handoffBinding = handoff || handoffRequired
    ? {
        handoffId: handoff?.handoffId ?? null,
        digest: handoff?.digest ?? null,
        requireHandoff: handoffOptions?.requireHandoff === true,
        requestedHandoffId: requestedHandoffId ?? null,
      }
    : undefined;
  const handoffPrecondition = handoffBinding ? [...precondition, handoffBinding] : precondition;
  const basePrecondition = withoutContext ? [...handoffPrecondition, { withoutContext }] : handoffPrecondition;
  // Keep the v1 token recipe intact when no handoff is present or required. Explicit v2 binds normalized proposal and catalog.
  const expectedState = hash(intent ? [...basePrecondition, intent, proposed, wrapper, catalog?.fingerprint] : basePrecondition);
  const contract: ProviderControlReceipt | undefined = intent ? { version: 2, target: { agentId }, selection: intent,
    current: providerNextWake(config, current.id), saved: providerNextWake(config, current.id), proposed: providerNextWake(proposed, providerId),
    running: { provider: activeProvider, evidence: activeProvider ? 'registry_selection' : 'none', model: null, effort: null },
    result: { status: 'preview', persisted: false, started: false } } : undefined;
  if (witness && intent && managedPlan && !blocked) {
    const assertFiles = managedProviderCommitFence(projectPath, managedPlan);
    const assertStartFiles = planDelivery === 'managed_at_wake'
      ? managedProviderCommitFence(projectPath, managedPlan, { allowDeliveredInstructions: true })
      : assertFiles;
    const launchConfig = (value: DurableAgentConfig) => { const copy = { ...value }; delete copy.lastSleep; return hash(copy); };
    const signedConfig = launchConfig(config);
    const signedCatalog = catalog!.fingerprint;
    const verifyLive = (live: DurableAgentConfig, fileFence: (agent: DurableAgentConfig) => void) => {
      actor.assertCommitAuthorized?.();
      if (!actor.assertCommitAuthorized || launchConfig(live) !== signedConfig || hash(resolveLaunchRuntimePreference(providerId, live.runtimeMode)) !== hash(mode)) return fail('stale_state');
      const currentCatalog = resolveProviderSelectionCatalog(provider.peekModels?.() ?? null, config.model, config.effort, !!config.model && config.model !== 'default', undefined, provider);
      if (currentCatalog.blocked || currentCatalog.fingerprint !== signedCatalog) return fail('stale_state');
      fileFence(live);
    };
    witness.assertCurrent = (live) => verifyLive(live, assertFiles);
    witness.assertBeforeCreate = (live) => verifyLive(live, assertStartFiles);
  }
  return {
    agentId, savedProvider: current.id, activeProvider, provider: providerId, state, expectedState,
    ...(managedPlan && { compatibility: managedPlan.compatibility, sourceCompatibility: managedPlan.sourceCompatibility, carryOver: managedPlan.carryOver }),
    ...(blocked !== null && isTerminalRefusal(blocked) && TERMINAL_REFUSALS[blocked]),
    available: availability.available, availabilityMeaning: 'local_cli_only' as const,
    instructions, instructionScope: intent && config.managed ? 'managed_composition' as const : 'native_primary_only' as const, targetRuntime: mode.mode, blocked, canSave: blocked === null,
    historyRetained: true, contextTransferred: false,
    nextStart: providerId === current.id && config.lastSessionId ? 'resume_requires_validation' : 'new_session',
    settingsReset: intent ? (['model', 'effort', 'contextWindow', 'routing', 'lastSessionId'] as const)
      .filter((key) => config[key] !== undefined && proposed[key] === undefined).map((key) => key === 'lastSessionId' ? 'resumePointer' : key)
      : providerId === current.id ? [] : ['model', 'effort', 'contextWindow', 'routing', 'resumePointer'],
    ...(contract && { contract, catalog: catalog?.catalog, managedPreparation,
      configuredFingerprint: hash(config),
      runtime: mode,
      delivery: config.managed
        ? (planDelivery === 'managed_at_wake'
          ? { nativeInstructions: 'delivered_on_wake', skills: 'delivered_on_wake', mcp: provider.conventions.settingsFormat === 'toml' ? 'launch_flags' : 'delivered_on_wake', nextWake: blocked ? 'blocked' : 'managed_delivery_at_wake', loaded: false }
          : { nativeInstructions: 'prepared_on_apply', skills: 'none_supported', mcp: 'launch_flags', nextWake: blocked ? 'blocked' : 'revalidation_required', loaded: false })
        : null }),
    ...(config.providerMove && { providerMove: config.providerMove }),
    ...((moveHandoff.present || handoffOptions?.requireHandoff === true || Boolean(handoffOptions?.handoffId)) && { moveHandoff }),
  };
}

export async function persistGuidedSessionCapture(projectPath: string, agentId: string): Promise<void> {
  try { await flushAgentConfig(projectPath); }
  catch { /* telemetry-exempt: failure is recorded via noteSessionCaptureFailure and surfaced as a typed session_capture_failed refusal (fail throws) */ noteSessionCaptureFailure(agentId); return fail('session_capture_failed'); }
  if (hasSessionCaptureFailure(agentId)) return fail('session_capture_failed');
}

export async function changeAgentProvider(projectPath: string, agentId: string, provider: string, expectedState: string, actor: ProviderControlActor, selection: ProviderSelection = {}, moveOptions?: ProviderMoveCommitOptions) {
  const intent = selectionIntent(selection);
  assertMoveContextRequest(moveOptions);
  await actor.assertAuthorized();
  const readCurrent = () => getDurableConfig(projectPath, agentId, intent ? { forLaunch: true } : undefined);
  // Refuse before even a capture/history flush; a stale POSIX token is not authority.
  if (intent && !managedProviderPlatformCapability().supported) {
    const config = await readCurrent();
    if (config?.managed || config?.providerTransition) assertManagedProviderPlatform();
  }
  // Capture settles before acquiring the exclusive reservation; an exit must be able to persist history.
  if (isAgentRunning(agentId) || isAgentStopping(agentId)) return fail('agent_running');
  if (!(await waitForAgentStopped(agentId))) return fail('agent_stopping');
  return withAgentTransition(agentId, async () => {
    await persistGuidedSessionCapture(projectPath, agentId);
    const generation = agentTransitionGeneration(agentId);
    const handoffOptions: ProviderMoveHandoffOptions | undefined =
      moveOptions && (moveOptions.requireHandoff !== undefined || moveOptions.handoffId !== undefined || moveOptions.withoutContext !== undefined)
        ? {
            ...(moveOptions.requireHandoff !== undefined && { requireHandoff: moveOptions.requireHandoff }),
            ...(moveOptions.handoffId !== undefined && { handoffId: moveOptions.handoffId }),
            ...(moveOptions.withoutContext !== undefined && { withoutContext: moveOptions.withoutContext }),
          }
        : undefined;
    const previewWitness: ProviderPreviewWitness = {};
    const preview = await previewAgentProvider(projectPath, agentId, provider, actor, undefined, selection, previewWitness, handoffOptions);
    if (preview.expectedState !== expectedState) return fail('stale_state');
    if (preview.blocked) return refuseBlocked(preview.blocked);
    const terminalMove = provider !== preview.savedProvider && preview.targetRuntime === 'terminal';
    const withoutContext = moveOptions?.withoutContext === true;
    // A caller without the default whose move would still queue a bootstrap.
    if (terminalMove && !withoutContext && moveOptions && moveOptions.bootstrap !== false) return refuseBlocked('terminal_context_unverified');
    await actor.assertAuthorized();
    const existing = await readCurrent();
    if (intent && hash(existing) !== preview.configuredFingerprint) return fail('stale_state');
    const markerWrite = intent ? needsManagedMarkerWrite(previewWitness.delivery, existing, previewWitness.markerStale) : false;
    if (!markerWrite && preview.savedProvider === provider && (!intent || (selection.model === undefined && selection.effort === undefined))) {
      const readyToWake = !!existing?.managed && (previewWitness.delivery === 'managed_at_wake' || !!existing.providerTransition);
      return { ...preview, status: 'already_selected' as const,
        ...(preview.contract && { contract: { ...preview.contract, result: { status: 'already_selected' as const, persisted: true, started: false as const } },
          nextWake: readyToWake ? { state: 'ready' as const, expectedState: preview.expectedState } : { state: 'blocked' as const, code: 'provider_start_unsupported' } }) };
    }
    const clearMarker = intent ? (previewWitness.delivery === 'managed_at_wake' && !!existing?.providerTransition) : false;
    const reviewed = intent && existing ? proposedConfig(existing, preview.savedProvider, provider, selection, markerWrite, clearMarker) : null;
    const before = hash(await readCurrent());
    let onRejectedPreparation: (() => Promise<void>) | undefined;
    let mutationAdmitted = false;
    const commitReceipt: { received: boolean; saved: Readonly<DurableAgentConfig> | null } = { received: false, saved: null };
    let postCommitIssue = false;
    // Opted out: no bootstrap, handoff id or transcript pointer. A handoff on disk stays where it is.
    const effectiveHandoffId = !withoutContext && preview.moveHandoff?.present ? preview.moveHandoff.handoffId : undefined;
    // A default caller's bare opt-out is still a move to record: the CLI change drops the earlier one, which
    // would leave no way back. Any other caller's records none, like a phone move without a handoff.
    const describesMove = !!moveOptions && (!withoutContext || actor.defaultMoveContext === true
      || Object.entries(moveOptions).some(([key, value]) => key !== 'withoutContext' && value !== undefined));
    const shouldRecordProvenance = provider !== preview.savedProvider && (describesMove || !!effectiveHandoffId);
    const provenance: ProviderMoveProvenance | undefined = shouldRecordProvenance ? {
      previousProvider: preview.savedProvider,
      targetProvider: provider,
      reason: moveOptions?.reason ?? 'dispatcher_move',
      movedAt: new Date().toISOString(),
      ...(moveOptions?.resetsAt && { resetsAt: moveOptions.resetsAt }),
      ...(existing?.model && existing.model !== 'default' && { previousModel: existing.model }),
      ...(existing?.effort && { previousEffort: existing.effort }),
      ...(!withoutContext && moveOptions?.transcriptSessionId && { transcriptSessionId: moveOptions.transcriptSessionId }),
      ...(effectiveHandoffId && { handoffId: effectiveHandoffId }),
      ...(!withoutContext && (effectiveHandoffId || moveOptions?.bootstrap !== false) && { bootstrapPending: true }),
    } : undefined;
    if (reviewed && provenance) reviewed.providerMove = structuredClone(provenance);
    try {
      const updates: DurableConfigUpdates = { orchestrator: provider,
        ...(intent && selection.model !== undefined && { model: selection.model.kind === 'selected' ? selection.model.id : 'default' }),
        ...(intent && selection.effort !== undefined && { effort: selection.effort }),
        ...(provenance && { providerMove: provenance }),
      };
      let assertFilesCurrent: ((agent: DurableAgentConfig) => void) | undefined;
      let target = await resolveOrchestrator(projectPath, provider);
      const beforeCommit = async () => {
        const check = async () => {
          const final = await previewAgentProvider(projectPath, agentId, provider, actor, generation, selection, undefined, handoffOptions);
          if (final.expectedState !== expectedState || final.blocked) return fail('stale_state');
          if (hash(await readCurrent()) !== before) return fail('stale_state');
        };
        await check();
        const config = await readCurrent();
        if (intent && config?.managed) {
          const current = await resolveOrchestrator(projectPath, config.orchestrator);
          target = await resolveOrchestrator(projectPath, provider);
          const plan = await previewManagedProviderTransition(projectPath, config, current, target, { reestablishMarker: true });
          const planDelivery: ManagedProviderDelivery = plan.delivery ?? 'read_only_managed';
          onRejectedPreparation = await prepareManagedProviderTransition(plan, check);
          const prepared = await previewManagedProviderTransition(projectPath, config, current, target, { reestablishMarker: true });
          const preparedDelivery: ManagedProviderDelivery = prepared.delivery ?? 'read_only_managed';
          if (prepared.blocked || preparedDelivery !== planDelivery
            || hash([prepared.root, prepared.source, prepared.composition, prepared.launchFingerprint]) !== hash([plan.root, plan.source, plan.composition, plan.launchFingerprint])
            || (preparedDelivery === 'managed_at_wake' && hash(prepared.target) !== hash(plan.target))) return fail('stale_state');
          if (preparedDelivery === 'read_only_managed') {
            updates.providerTransition = managedProviderMarker(agentId, prepared);
            if (reviewed) reviewed.providerTransition = structuredClone(updates.providerTransition);
          } else if (config.providerTransition && current.id === provider) {
            updates.providerTransition = null;
            if (reviewed) delete reviewed.providerTransition;
          }
          assertFilesCurrent = managedProviderCommitFence(projectPath, prepared);
        } else if (intent) {
          assertFilesCurrent = providerSettingsCommitFence(projectPath);
        }
        await actor.assertAuthorized();
        if (handoffOptions || preview.moveHandoff?.present) {
          const { handoff: liveHandoff, unreadable } = await inspectMoveHandoff(agentId, terminalMove);
          if (unreadable) return fail('stale_state');
          const expectedId = preview.moveHandoff?.present ? preview.moveHandoff.handoffId : null;
          const expectedDigest = previewWitness.handoffDigest ?? null;
          if (!liveHandoff && (handoffOptions?.requireHandoff || handoffOptions?.handoffId !== undefined)) {
            return fail('move_handoff_missing');
          }
          if ((liveHandoff?.handoffId ?? null) !== expectedId || (liveHandoff?.digest ?? null) !== expectedDigest) {
            return fail('stale_state');
          }
        }
        // Preparation took time: nothing may have been saved for a next wake meanwhile.
        if (terminalMove) {
          if (await hasSavedQueue(agentId)) return fail('stale_state');
          const { handoff, unreadable } = await inspectMoveHandoff(agentId, true);
          if (unreadable || (handoff?.digest ?? null) !== (previewWitness.handoffDigest ?? null)) return fail('stale_state');
        }
        if (hash(await readCurrent()) !== before) return fail('stale_state');
      };
      if (intent) {
        await updateDurableConfig(projectPath, agentId, updates, beforeCommit, { prepare: async () => {}, check: (agent) => {
          if (agent.managed || agent.providerTransition || updates.providerTransition) assertManagedProviderPlatform();
          actor.assertCommitAuthorized?.();
          if (!actor.assertCommitAuthorized || hash(agent) !== before || hash(resolveLaunchRuntimePreference(provider, agent.runtimeMode)) !== hash(preview.runtime)) return fail('stale_state');
          const currentCatalog = resolveProviderSelectionCatalog(target.peekModels?.() ?? null, preview.contract!.proposed.model.value ?? undefined, preview.contract!.proposed.effort.value, !!preview.contract!.proposed.model.value, undefined, target);
          if (currentCatalog.blocked || currentCatalog.fingerprint !== previewWitness.catalogFingerprint) return fail('stale_state');
          assertFilesCurrent?.(agent);
          mutationAdmitted = true;
        } }, (committed) => { commitReceipt.received = true; commitReceipt.saved = committed; actor.onCommitted?.(committed); });
      } else if (actor.assertLegacyCommitAuthorized) {
        await updateDurableConfig(projectPath, agentId, updates, beforeCommit, {
          prepare: async () => {},
          check: (agent) => {
            actor.assertLegacyCommitAuthorized!(agent);
            if (hash(agent) !== before) return fail('stale_state');
          },
        });
      } else await updateDurableConfig(projectPath, agentId, updates, beforeCommit);
    } catch (err) {
      if (intent && commitReceipt.received) {
        // Flush was acknowledged. A later notification/audit/read failure must
        // not report that the save failed or attempt native rejection cleanup.
        postCommitIssue = true;
      } else {
        let failure = err;
        try { await onRejectedPreparation?.(); }
        catch (retained) { /* telemetry-exempt: the rejection-cleanup error replaces the original failure, which is handled and surfaced below */ failure = retained; }
        if (intent && (mutationAdmitted || failure instanceof MobileControlError && failure.extra?.transition)) {
          let savedUnchanged: true | null = mutationAdmitted ? null : true;
          if (mutationAdmitted) {
            try {
              const primary = await peekDurableConfigsChecked(projectPath, { strict: true });
              const matches = primary.agents.filter((agent) => agent.id === agentId);
              if (primary.readable && matches.length === 1 && hash(matches[0]) === before) savedUnchanged = true;
            } catch { /* telemetry-exempt: failed persistence verification stays explicitly unknown. */ }
          }
          const known = failure instanceof MobileControlError ? failure : undefined;
          throw new MobileControlError(known?.code ?? 'apply_failed', known?.statusCode ?? 409, 'failed',
            savedUnchanged ? 'The saved provider/settings were not changed. Review any retained native preparation before retrying.' : 'Apply outcome could not be verified. Read the saved target and any native preparation before retrying.',
            { ...known?.extra, transition: { nativePreparation: 'not_created_by_this_apply', ...(known?.extra?.transition as Record<string, unknown>), status: savedUnchanged ? 'not_applied' : 'outcome_unverified', persisted: savedUnchanged ? false : null, savedUnchanged, historyRetained: savedUnchanged, refusalCode: err instanceof MobileControlError ? err.code : 'apply_failed', nextWake: 'fresh_read_and_review_required' } });
        }
        throw failure;
      }
    }
    const saved = intent ? commitReceipt.saved : null;
    if (intent && !saved) throw new MobileControlError('apply_outcome_unverified', 409, 'failed', 'The saved target could not be verified. Read it before retrying.',
      { transition: { status: 'outcome_unverified', persisted: null, savedUnchanged: null, historyRetained: null, nextWake: 'fresh_read_and_review_required' } });
    // An accepted external merge is durable evidence, not evidence that the
    // reviewed intent won. Compare normalized choices AND promised clears and
    // retained history/marker; a fresh preview must never rebase this check.
    const acknowledgedSelection = saved ? { ...providerNextWake(saved, saved.orchestrator ?? ''), provider: saved.orchestrator || null } : null;
    const conflicts: string[] = intent ? (['provider', 'providerOverride', 'model', 'effort'] as const)
      .filter((key) => !isDeepStrictEqual(acknowledgedSelection?.[key], preview.contract!.proposed[key])) : [];
    if (intent && reviewed && saved) {
      for (const key of ['contextWindow', 'routing', 'lastSessionId'] as const) {
        if (!isDeepStrictEqual(saved[key] ?? null, reviewed[key] ?? null)) conflicts.push(key === 'lastSessionId' ? 'resumePointer' : key);
      }
      if (!isDeepStrictEqual(saved.sessionHistory ?? [], reviewed.sessionHistory ?? [])) conflicts.push('history');
      if (!isDeepStrictEqual(saved.providerTransition ?? null, reviewed.providerTransition ?? null)) conflicts.push('managedTransition');
      if (provenance && !isDeepStrictEqual(saved.providerMove ?? null, reviewed.providerMove ?? null)) conflicts.push('providerMove');
    }
    if (conflicts.length) throw new MobileControlError('apply_committed_state_conflict', 409, 'failed',
      'Configuration was durably written, but the acknowledged state differs from the reviewed request. Read and review the saved target before continuing.',
      { transition: { status: 'committed_state_conflict', persisted: true, requestedSelectionSaved: false,
        target: preview.contract!.target, proposed: preview.contract!.proposed, conflicts,
        savedProvider: saved!.orchestrator || null, saved: saved!.orchestrator ? providerNextWake(saved!, saved!.orchestrator) : null,
        savedOverrides: { provider: saved!.orchestrator ?? null, model: saved!.model ?? null, effort: saved!.effort ?? null },
        savedUnchanged: hash(saved) === before, historyRetained: null, nextWake: 'fresh_read_and_review_required' } });
    let nextWake: { state: 'ready'; expectedState: string } | { state: 'blocked'; code: string } | undefined;
    if (intent) {
      try {
        if (postCommitIssue) throw new Error('Postcommit observer did not complete');
        const fresh = await readCurrent();
        if (!fresh || !isDeepStrictEqual(fresh, saved)) return fail('stale_state');
        const wakeWitness: ProviderPreviewWitness = {};
        const wake = await previewAgentProvider(projectPath, agentId, provider, actor, undefined, { contractVersion: 2 }, wakeWitness);
        if (wakeWitness.markerStale) return fail('managed_transition_stale');
        if (!isDeepStrictEqual(wake.contract?.saved, providerNextWake(saved!, provider))) return fail('stale_state');
        nextWake = wake.blocked ? { state: 'blocked', code: wake.blocked }
          : !saved?.managed || (wakeWitness.delivery !== 'managed_at_wake' && !saved.providerTransition)
            ? { state: 'blocked', code: 'provider_start_unsupported' }
            : { state: 'ready', expectedState: wake.expectedState };
      } catch (err) { /* telemetry-exempt: verification failure becomes a typed blocked next-wake state returned to the caller */ nextWake = { state: 'blocked', code: err instanceof MobileControlError ? err.code : 'next_wake_unverified' }; }
    }
    return { ...preview, expectedState: undefined as string | undefined, savedProvider: provider, activeProvider: null as string | null,
      status: 'changed' as const, nextStart: preview.savedProvider === provider ? preview.nextStart : 'new_session', state: 'sleeping',
      // Only the move this change recorded; the preview's is an earlier one.
      providerMove: provenance,
      ...(preview.contract && saved && { contract: { ...preview.contract, saved: providerNextWake(saved, provider),
        result: { status: 'changed' as const, persisted: true, started: false as const } }, nextWake }) };
  });
}

/** Separate v2 start admission. A native app-session id never authorizes resume;
 * the route still verifies the native pointer and its provider provenance. */
export async function verifyProviderStartPreview(projectPath: string, agentId: string, provider: string, expectedState: string, expectedNextWake: ProviderNextWake, actor: ProviderControlActor) {
  await actor.assertAuthorized();
  assertManagedProviderPlatform();
  const witness: ProviderPreviewWitness = {};
  const preview = await previewAgentProvider(projectPath, agentId, provider, actor, undefined, { contractVersion: 2 }, witness);
  if (preview.expectedState !== expectedState || !isDeepStrictEqual(preview.contract?.saved, expectedNextWake)) return fail('stale_state');
  if (preview.blocked) return fail(preview.blocked);
  if (witness.markerStale) return fail('managed_transition_stale');
  const config = await getDurableConfig(projectPath, agentId, { forLaunch: true });
  // Start-v2 admits the proven read-only managed terminal lane and managed-at-wake lanes
  // (managed chat, managed skills, and non-Codex targets delivered by deliverManagedSetup).
  if (!config?.managed) return fail('provider_start_unsupported');
  if (witness.delivery === 'managed_at_wake' && config.providerTransition) return fail('managed_transition_stale');
  if (witness.delivery !== 'managed_at_wake' && (!config.providerTransition || !providerDescriptor(provider)?.supportsReadOnlyManagedMcpArgs || preview.targetRuntime !== 'terminal')) return fail('provider_start_unsupported');
  if (!isDeepStrictEqual(providerNextWake(config, provider), expectedNextWake)) return fail('stale_state');
  if (!witness.assertCurrent) return fail('provider_start_unsupported');
  witness.assertCurrent(config);
  return { config, assertBeforeCreate: () => {
    const live = peekCachedDurableConfig(projectPath, agentId);
    if (!live) return fail('stale_state');
    (witness.assertBeforeCreate ?? witness.assertCurrent!)(live);
  } };
}
