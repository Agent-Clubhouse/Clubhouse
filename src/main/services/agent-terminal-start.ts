/** Starting an agent's CLI in a terminal, and what happens when it exits. */
import { randomUUID } from 'crypto';
import * as path from 'path';
import { IPC } from '../../shared/ipc-channels';
import { redactSpawnArgs } from '../../shared/log-redaction';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { effectiveIsolateMcps } from '../../shared/managed-agents-types';
import { pickFields } from '../../shared/records';
import type { DurableAgentConfig, LaunchWrapperConfig } from '../../shared/types';
import { isHookCapable, OrchestratorProvider } from '../orchestrators';
import { ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS, AntigravityMcpConfigError, awaitAuthenticatedBridge, FENCE_REASONS } from '../orchestrators/antigravity/mcp-config';
import { noteSpawnKind } from '../telemetry/agent-telemetry';
import { tel, withErrorType } from '../telemetry/facade';
import type { SpawnFacts } from '../telemetry/spawn-telemetry';
import { getShellEnvironment } from '../util/shell';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { getDurableConfig } from './agent-config';
import { assertDispatcherCanStart, helperMcpError, unverifiedPolicyError } from './agent-launch-checks';
import { agentSpawnEnv, expandHome, mcpLaunchArgs, refuseAntigravityMcpCollisions, wrapLaunch } from './agent-launch-command';
import { agentRegistry, untrackAgent } from './agent-registry';
import { isAgentRunning } from './agent-running';
import { recordSleep, sleepInfoForExit, takeKillRequest, terminalStartFailure } from './agent-runtime/sleep-reason';
import { takeNextStartNotices } from './agent-runtime/stale-session';
import { captureSession } from './agent-sessions';
import type { SpawnAgentParams } from './agent-spawn-request';
import { recordBreadcrumb } from './breadcrumbs';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { getCurrentAgentConnection, waitReady as waitMcpBridgeReady } from './clubhouse-mcp/bridge-server';
import { onAgentMcpConnected } from './clubhouse-mcp/connection-events';
import { injectClubhouseMcp, quickClaudeMcpConfig, writeStrictClaudeMcpConfig } from './clubhouse-mcp/injection';
import * as configPipeline from './config-pipeline';
import { captureFederationInputs, prepareFederationInputs } from './dispatcher-federation-context';
import { activateLocalCausalInput } from './dispatcher-federation-local-work';
import { isDispatcherPath } from './dispatcher/dispatcher-paths';
import * as freeAgentSettings from './free-agent-settings';
import { waitReady as waitHookServerReady } from './hook-server';
import { assertLaunchesOpen } from './launch-gate';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import type { QuickManagedLaunch } from './managed-agents/delivery';
import { buildMcpIsolation } from './mcp-isolation';
import { MobileControlError } from './mobile-control';
import * as orchestratorSettings from './orchestrator-settings';
import { noteProviderRecovery } from './provider-recovery';
import * as ptyManager from './pty-manager';
import { assertRemoteManagementAuthority, outsideRemoteManagementCall } from './remote-management-authority';
import { trackSessionCapture } from './session-capture-barrier';
import { assertWorkspaceConfigPath, isCopilotWorkspaceMcpPath, UnsafeWorkspaceConfigError } from './workspace-config-path';

/**
 * A managed agent starting in the terminal: its MCP servers whose variables
 * aren't set in the environment the CLI gets (the shell's plus Clubhouse's)
 * won't start. Say which by name in the terminal's setup notice, and keep them
 * for Details (D95). Never fails the start.
 */
async function noteTerminalMcpProblems(projectPath: string, agentId: string, config: DurableAgentConfig, spawnEnv: Record<string, string>, commandPrefix?: string): Promise<void> {
  try {
    // A command prefix (such as `source .env`) runs before the CLI and can set them: nothing to say then.
    if (commandPrefix) { (await import('./managed-agents')).recordMcpStartProblems(agentId, []); return; }
    const { resolveProjectMcpServers } = await import('./agent-mcp-servers');
    const { missingEnvNotice, missingMcpEnv } = await import('../../shared/mcp-start-problems');
    const { getShellEnvironment } = await import('../util/shell');
    const problems = missingMcpEnv(await resolveProjectMcpServers(projectPath, config), { ...getShellEnvironment(), ...spawnEnv });
    (await import('./managed-agents')).recordMcpStartProblems(agentId, problems);
    for (const problem of problems) broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, agentId, missingEnvNotice(problem));
  } catch (err) {
    // telemetry-exempt: a hint only; the CLI reports the server's own failure
    logFailure('core:agent', 'Could not check managed MCP server variables', err, { agentId });
  }
}

/**
 * An Antigravity terminal counts as having the Clubhouse MCP only once the
 * bridge authenticated with this launch's nonce (#3793). If it doesn't in
 * time, the run is stopped with the reason; a newer run (new nonce) is left alone.
 */
async function enforceAntigravityBridgeIdentity(agentId: string, nonce: string, launchedAt: number): Promise<void> {
  const result = await awaitAuthenticatedBridge({ agentId, expectedNonce: nonce, launchedAt, deadlineMs: ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS }, {
    getAgentNonce: (id) => agentRegistry.get(id)?.nonce,
    getCurrentAgentConnection,
    onAgentMcpConnected,
    onAuthChange: (listener) => agentRegistry.onAuthChange(listener),
  });
  if (result.ok === true || result.reason === 'nonce_changed' || agentRegistry.get(agentId)?.nonce !== nonce) return;
  appLog('core:mcp', 'warn', 'Antigravity bridge did not authenticate; stopping the run', { meta: { agentId, reason: result.reason } });
  broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, agentId, FENCE_REASONS[result.reason]);
  ptyManager.kill(agentId);
}

export async function spawnPtyAgent(
  params: SpawnAgentParams,
  provider: OrchestratorProvider,
  allowedTools: string[] | undefined,
  commandPrefix?: string,
  wrapperConfig?: LaunchWrapperConfig,
  mcpIds?: string[],
  mcpConfigs?: Record<string, Record<string, string>>,
  facts: SpawnFacts = {},
  quickManaged: QuickManagedLaunch | null = null,
  observeCreated?: (identity: string) => void,
  recoveryAttempt?: string,
): Promise<void> {
  const recoveryRegistration = agentRegistry.get(params.agentId);
  const reportRecovery = (state: import('../../shared/provider-recovery').ProviderRecovery['state']) => {
    if (recoveryAttempt && agentRegistry.get(params.agentId) === recoveryRegistration) noteProviderRecovery(params.agentId, recoveryAttempt, state);
  };
  const nonce = randomUUID();
  agentRegistry.setNonce(params.agentId, nonce);

  const hookConfigPath = configPipeline.getHooksConfigPath(provider, params.cwd);

  // Snapshot MCP config before injection so we can restore on exit.
  // The Clubhouse MCP always runs, so every agent gets the bridge.
  // Reused below to resolve the project's MCP servers with agent-scoped
  // wildcards applied — fetch it once.
  let durableConfig: Awaited<ReturnType<typeof getDurableConfig>> | undefined;
  if (params.kind === 'durable') {
    try {
      durableConfig = await getDurableConfig(params.projectPath, params.agentId, { forLaunch: true });
    } catch (err) {
      throw unverifiedPolicyError(params.agentId, 'Could not verify saved execution settings during terminal preparation', err);
    }
  }
  // A TOML CLI (Codex) takes the bridge only as launch flags (buildMcpArgs),
  // as in chat. Writing it into .codex/config.toml too only made a folder
  // Codex asks the user to trust (#1728).
  const isolateMcps = quickManaged?.isolateMcps ?? effectiveIsolateMcps(durableConfig);
  const explicitClaude = providerDescriptor(provider.id)?.mcpIsolation === 'strict_config' && (isolateMcps || !!quickManaged);
  const runMcp = explicitClaude && quickManaged ? quickClaudeMcpConfig(params.agentId, quickManaged.servers) : undefined;
  const mcpJsonPath = runMcp?.file ?? path.join(params.cwd, provider.conventions.mcpConfigFile || '.mcp.json');
  const injectMcpFile = !runMcp && provider.conventions.settingsFormat !== 'toml' && !isCopilotWorkspaceMcpPath(mcpJsonPath);
  if (params.kind === 'quick') {
    if (hookConfigPath) assertWorkspaceConfigPath(params.cwd, hookConfigPath);
    if (injectMcpFile) assertWorkspaceConfigPath(params.cwd, mcpJsonPath);
  }
  const projectServers = quickManaged?.servers ?? (provider.buildMcpArgs || explicitClaude
    ? await (await import('./agent-mcp-servers')).resolveProjectMcpServers(params.projectPath, durableConfig ?? undefined, (message) => {
      broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, params.agentId, message);
    })
    : undefined);
  const isolation = await buildMcpIsolation(provider.id, {
    isolateMcps,
    managedServerNames: Object.keys(projectServers ?? {}),
    env: { ...(isolateMcps ? getShellEnvironment() : {}), ...wrapperConfig?.env },
    cwd: params.cwd,
    mcpConfigPath: mcpJsonPath,
  });
  if (providerDescriptor(provider.id)?.managedMcpMergeModel === 'shared_user_file') {
    await refuseAntigravityMcpCollisions(params.projectPath, durableConfig, quickManaged);
  }
  // Hooks passed as launch flags leave no file to restore.
  const quickWorkspace = params.kind === 'quick' ? [params.cwd] as const : [] as const;
  if (hookConfigPath && !(isHookCapable(provider) && provider.buildHookArgs)) {
    await configPipeline.snapshotFile(params.agentId, hookConfigPath, ...quickWorkspace);
  }
  if (injectMcpFile) {
    await configPipeline.snapshotFile(params.agentId, mcpJsonPath, ...quickWorkspace);
  }

  // Resolve the free-agent permission mode (auto vs skip-all) from settings,
  // but honour an explicit override (e.g. from session resume)
  const permissionMode = params.permissionMode ?? freeAgentSettings.getPermissionMode(params.projectPath);

  // Run hook server setup, MCP bridge setup, and command building in parallel.
  let mcpPort = 0;
  // Whether this run was given the Clubhouse MCP: a CLI that was, and never
  // connected before exiting with an error, never started (#4619).
  let bridgeOffered = false;
  let hookArgs: string[] = [];
  const strictManagedMcp = isolateMcps || !!(durableConfig?.providerTransition || (params.strictManagedDelivery && durableConfig?.managed));
  const [hooks, bridge, command] = await tel.step('clubhouse.agent.prepare_pty', () => Promise.allSettled([
    Promise.resolve().then(waitHookServerReady).then((port) => tel.step('clubhouse.hooks.configure', async () => {
      // Inject Clubhouse hooks only when the provider supports them AND the
      // user has opted this orchestrator into the hook server (app-level).
      // Default: on for Claude Code, off for every other orchestrator.
      facts.hooksEnabled = false;
      // An unmanaged agent with Clubhouse features off (#2893) is a plain CLI: no Clubhouse hooks.
      if (durableConfig?.clubhouseFeatures !== false && isHookCapable(provider) && orchestratorSettings.isHookServerEnabled(provider.id)) {
        facts.hooksEnabled = true;
        const hookUrl = `http://127.0.0.1:${port}/hook`;
        if (params.kind === 'quick' && hookConfigPath) assertWorkspaceConfigPath(params.cwd, hookConfigPath);
        await provider.writeHooksConfig(params.cwd, hookUrl);
        hookArgs = provider.buildHookArgs?.(hookUrl) ?? [];
      }
    })),
    Promise.resolve().then(waitMcpBridgeReady).then((port) => tel.step('clubhouse.mcp.inject', async () => {
      mcpPort = port;
      if (strictManagedMcp && port <= 0) throw new MobileControlError('managed_mcp_unavailable');
      if (explicitClaude) {
        if (!runMcp) await writeStrictClaudeMcpConfig(mcpJsonPath, params.agentId, port, projectServers ?? {});
      } else if (injectMcpFile) {
        await injectClubhouseMcp(params.cwd, params.agentId, port, provider.conventions);
      }
      bridgeOffered = port > 0;
    })).catch((err) => {
      // Antigravity refused its config (#3793): launching would run an unintended MCP setup.
      if (err instanceof AntigravityMcpConfigError || err instanceof UnsafeWorkspaceConfigError || err instanceof MobileControlError) throw err;
      if (strictManagedMcp) throw new MobileControlError('managed_mcp_unavailable');
      // A helper without the bridge couldn't report to its parent, so it doesn't start (#2610).
      if (durableConfig?.parentAgentId) throw helperMcpError(err);
      logFailure('core:mcp', 'MCP bridge injection skipped', err, { agentId: params.agentId });
    }),
    Promise.resolve().then(() => tel.step('clubhouse.provider.build_command', () => provider.buildSpawnCommand({
      ...pickFields(params, ['agentId', 'cwd', 'model', 'contextWindow', 'effort', 'mission', 'systemPrompt', 'freeAgentMode',
        'access', 'sandbox', 'approvalPolicy', 'resume', 'sessionId', 'agentFile']),
      allowedTools,
      permissionMode,
      agentSource: params.agentSource ? expandHome(params.agentSource) : undefined,
      // A quick agent someone follows (a phone start, an action below Auto) runs as a session it can ask in, not one-shot.
      interactive: params.kind === 'durable' || !!params.interactive,
      ...(isDispatcherPath(params.projectPath) && { noDesktopControl: true }),
      ...(params.nativeSubagentsOff && { noNativeSubagents: true }),
    }))),
  ]));
  if (hooks.status === 'rejected' || bridge.status === 'rejected' || command.status === 'rejected') {
    await configPipeline.restoreForAgent(params.agentId);
    if (bridge.status === 'rejected') throw bridge.reason;
    if (hooks.status === 'rejected') throw hooks.reason;
    if (command.status === 'rejected') throw command.reason;
  }
  const spawnCmd = command.value;

  // Inject MCP args for providers that need CLI-based MCP config (e.g. Copilot CLI)
  let { binary, args } = spawnCmd;
  const { env } = spawnCmd;
  // Every agent gets the bridge (the Clubhouse MCP always runs) and its MCP
  // servers: the project's, a managed agent's setup (#2896), or a quick agent's
  // template servers in place of the project's (D25).
  const mcpConfigArgs = explicitClaude && !isolateMcps ? ['--mcp-config', mcpJsonPath] : [];
  args = [...isolation.extraArgs, ...mcpConfigArgs, ...args];
  if (provider.buildMcpArgs) args.push(...mcpLaunchArgs(provider, params.agentId, mcpPort, projectServers, strictManagedMcp));
  if (hookArgs.length > 0) args = [...args, ...hookArgs];
  // trailingArgs (e.g. Codex's bare mission prompt) must come after any
  // dynamically-injected flags above, not before — see SpawnCommandResult.
  if (spawnCmd.trailingArgs && spawnCmd.trailingArgs.length > 0) {
    args = [...args, ...spawnCmd.trailingArgs];
  }

  const wrapped = wrapLaunch(wrapperConfig, provider, params.agentId, binary, args, mcpIds || [], mcpConfigs);
  ({ binary, args } = wrapped);
  facts.wrapperApplied = wrapped.applied;

  appLog('core:agent', 'info', `Spawning ${params.kind} agent`, {
    meta: {
      agentId: params.agentId,
      orchestrator: provider.id,
      binary,
      args: redactSpawnArgs(args),
      cwd: params.cwd,
      model: params.model,
      hookConfigPath: hookConfigPath || 'none',
      allowedTools: allowedTools?.join(',') || 'none',
      hasCommandPrefix: !!commandPrefix,
    },
  });

  // A terminal has no chat to carry the notice; the desktop shows it as other runtime notices.
  if (params.contextWindowNotice) broadcastToAllWindows(IPC.CHAT.RUNTIME_NOTICE, params.agentId, params.contextWindowNotice);
  // Notices a chat start would have written into its session, such as a blocked resume (#3240).
  for (const notice of takeNextStartNotices(params.agentId)) broadcastToAllWindows(IPC.CHAT.RUNTIME_NOTICE, params.agentId, notice);

  if (isolation.limitationNote) {
    broadcastToAllWindows(IPC.CHAT.RUNTIME_NOTICE, params.agentId, {
      level: 'warn', code: 'mcp_isolation_unavailable', message: isolation.limitationNote,
    });
  }
  const spawnEnv = agentSpawnEnv({ ...env, ...wrapped.env, ...isolation.env }, params.agentId, nonce, mcpPort);

  // A managed agent's MCP server whose variables aren't set won't start: say which, by name (D95).
  if (params.kind === 'durable' && durableConfig?.managed) await noteTerminalMcpProblems(params.projectPath, params.agentId, durableConfig, spawnEnv, commandPrefix);

  noteSpawnKind(params.agentId, params.kind);
  const spawnedAt = Date.now();
  let createdIdentity: string | undefined;
  const cleanupRunMcp = () => runMcp?.cleanup().catch((err) => {
    logFailure('core:mcp', 'Could not remove the quick run MCP file', err, { agentId: params.agentId });
  });
  // This run's CLI reached Clubhouse (its MCP handshake with this run's nonce).
  let connected = false;
  const stopWatchingConnect = params.kind === 'durable' && bridgeOffered
    ? onAgentMcpConnected((id) => { if (id === params.agentId && agentRegistry.get(id)?.nonce === nonce) connected = true; })
    : undefined;
  const spawnArgs: Parameters<typeof ptyManager.spawn> = [params.agentId, params.cwd, binary, args, spawnEnv, (exitAgentId, exitCode, buffer, killed, replaced) => outsideRemoteManagementCall(() => {
    void cleanupRunMcp();
    stopWatchingConnect?.();
    reportRecovery('terminal_closed');
    // Replaced by a second start (#4354): the registration, bindings, config
    // files, kill request and sleep state under this id are that start's now.
    // Only this run's session id is still this run's to save.
    if (!replaced) {
      configPipeline.restoreForAgent(exitAgentId);
      if (params.kind !== 'durable') bindingManager.unbindAgent(exitAgentId);
      untrackAgent(exitAgentId);
    }
    // A terminal agent's run ended: a non-zero exit nobody asked for is an error (#2098).
    recordBreadcrumb(exitCode !== 0 && killed !== true ? 'error' : 'event', exitCode !== 0 && killed !== true ? 'pty.exit_error' : 'pty.exit', exitCode);

    const kill = replaced ? undefined : takeKillRequest(exitAgentId);
    if (params.kind === 'durable') {
      // A kill nobody asked for through killAgent is Clubhouse's own (quitting): no reason to show.
      // A CLI that quit before it ever started is a failed start, not a sleep (#4619).
      const startFailure = kill ? undefined : terminalStartFailure({ provider: provider.id, exitCode, killed: killed === true, connected, bridgeOffered, buffer });
      if (startFailure) {
        appLog('core:agent', 'warn', 'The CLI exited before it started', { meta: { agentId: exitAgentId, exitCode, startFailure, runMs: Date.now() - spawnedAt } });
      }
      if (!replaced && (kill || !killed)) trackSessionCapture(exitAgentId, recordSleep(params.projectPath, exitAgentId, sleepInfoForExit(kill, exitCode, undefined, startFailure)));
      const capture = captureSession(params, provider, exitAgentId, {
        exitCode, buffer, killed: killed === true, runMs: Date.now() - spawnedAt, assignedId: spawnCmd.sessionId,
      });
      if (capture) trackSessionCapture(exitAgentId, capture);
    }
  }), commandPrefix];
  if (params.beforeCreate || params.beforeInput || params.onRuntimeCreated) spawnArgs.push({
    beforeCreate: () => { assertRemoteManagementAuthority(); assertLaunchesOpen(); params.beforeCreate?.(); if (params.mission) params.beforeInput?.(); },
    onCreated: (identity: string) => { createdIdentity = identity; params.onRuntimeCreated?.(identity); },
  });
  if (observeCreated) {
    // Keep the managed lifecycle option absent for a plain quick run: an
    // observation must not opt it into managed exit/creation behavior.
    if (spawnArgs.length === 7) spawnArgs.push(undefined);
    spawnArgs.push(observeCreated);
  }
  let federation: ReturnType<typeof prepareFederationInputs> = [];
  let rollbackAssignment: (() => Promise<void>) | undefined;
  try {
    assertLaunchesOpen();
    assertDispatcherCanStart(params);
    const inputs = captureFederationInputs();
    rollbackAssignment = await activateLocalCausalInput(params.agentId, inputs);
    federation = prepareFederationInputs(params.agentId, inputs);
    await runMcp?.write(mcpPort > 0);
    await tel.step('clubhouse.pty.spawn', () => withErrorType('pty_spawn_failed', () => outsideRemoteManagementCall(() => ptyManager.spawn(...spawnArgs))));
    reportRecovery(ptyManager.isRunning(params.agentId) ? 'terminal_ready' : 'terminal_closed');
    if (providerDescriptor(provider.id)?.managedMcpMergeModel === 'shared_user_file') {
      void outsideRemoteManagementCall(() => enforceAntigravityBridgeIdentity(params.agentId, nonce, spawnedAt)).catch((err: unknown) => {
        // The check itself failed: fail closed, as if the bridge never authenticated,
        // unless a newer run (new nonce) has replaced this one.
        logFailure('core:mcp', 'Antigravity bridge identity check failed; stopping the run', err, { agentId: params.agentId }, 'error');
        if (agentRegistry.get(params.agentId)?.nonce !== nonce) return;
        broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, params.agentId, 'Clubhouse could not check this agent\'s Clubhouse MCP connection, so it was stopped.');
        ptyManager.kill(params.agentId);
      });
    }
    for (const context of federation) context?.accepted('prompt');
  } catch (err) {
    if (!createdIdentity) await cleanupRunMcp();
    reportRecovery('terminal_failed');
    for (const context of federation) context?.refused();
    // No process, so no exit will stop the watch.
    if (!createdIdentity && !ptyManager.isRunning(params.agentId)) stopWatchingConnect?.();
    if (!createdIdentity) await rollbackAssignment?.();
    // Refused before a process existed (the Dispatcher turned off, #3110): no exit will restore the files injected above.
    if (!createdIdentity && !isAgentRunning(params.agentId)) void configPipeline.restoreForAgent(params.agentId);
    throw err;
  }
}
