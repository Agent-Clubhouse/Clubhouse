import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { isAccessLevel, legacyLaunchFor, quickToolsForAccess } from '../../shared/agent-access';
import type { FreeAgentPermissionMode } from '../../shared/types';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { SpawnAgentParams, spawnAccess } from './agent-system';

type AccessConfig = { access?: unknown; freeAgentMode?: boolean };
interface StartDefaults {
  config?: AccessConfig;
  mode: FreeAgentPermissionMode;
  quickTools: readonly string[];
  provider: string;
  accessFor: typeof spawnAccess;
}

function knownContext(p: SpawnAgentParams): boolean {
  return typeof p.agentId === 'string' && !!p.agentId.trim() && (p.kind === 'quick' || p.kind === 'durable')
    && [p.projectPath, p.cwd].every(value => typeof value === 'string' && path.isAbsolute(value)
      && !value.includes('\0') && !value.split(/[\\/]/).includes('..'))
    && (p.access === undefined || isAccessLevel(p.access))
    && (p.freeAgentMode === undefined || typeof p.freeAgentMode === 'boolean')
    && (p.permissionMode === undefined || p.permissionMode === 'auto' || p.permissionMode === 'skip-all')
    && (p.allowedTools === undefined || Array.isArray(p.allowedTools) && p.allowedTools.every(tool => typeof tool === 'string'));
}

function sameRequest(a: SpawnAgentParams, b: SpawnAgentParams): boolean {
  return knownContext(a) && knownContext(b)
    && a.agentId === b.agentId && a.kind === b.kind
    && path.resolve(a.projectPath) === path.resolve(b.projectPath) && path.resolve(a.cwd) === path.resolve(b.cwd)
    && a.model === b.model && a.orchestrator === b.orchestrator && !!a.resume === !!b.resume && a.sessionId === b.sessionId
    && a.systemPrompt === b.systemPrompt
    && a.sandbox === b.sandbox && a.approvalPolicy === b.approvalPolicy && a.effort === b.effort && a.contextWindow === b.contextWindow
    && a.agentFile === b.agentFile && a.agentSource === b.agentSource && a.parentAgentId === b.parentAgentId
    && !!a.interactive === !!b.interactive && !!a.headless === !!b.headless && !!a.strictManagedDelivery === !!b.strictManagedDelivery
    && !!a.autoFailoverSwitch === !!b.autoFailoverSwitch && !!a.helperRoutingResolved === !!b.helperRoutingResolved
    && !!a.unattended === !!b.unattended && !!a.providerMoveBootstrapHandled === !!b.providerMoveBootstrapHandled
    && a.requiresClubhouseTools === b.requiresClubhouseTools && isDeepStrictEqual(a.managedTemplate, b.managedTemplate);
}

function settings(p: SpawnAgentParams, defaults: StartDefaults) {
  const mode = p.permissionMode ?? defaults.mode;
  const access = defaults.accessFor(p, defaults.config, mode);
  const legacyRecord = !isAccessLevel(p.access) && !!defaults.config && !isAccessLevel(defaults.config.access);
  const tools = p.allowedTools ?? (providerDescriptor(defaults.provider)?.quickToolsIgnoreAccess
    ? defaults.quickTools : quickToolsForAccess(defaults.quickTools, access));
  return { access, legacyRecord, launch: legacyLaunchFor(access, legacyRecord ? mode : 'auto'), tools: new Set(tools) };
}

/** One start owns both the defaults used to compare wakes and their eventual result. */
export class AgentStart {
  private resolveDefaults!: (defaults?: StartDefaults) => void;
  private readonly defaults = new Promise<StartDefaults | undefined>(resolve => { this.resolveDefaults = resolve; });
  private leading?: ReturnType<typeof settings>;
  notStarted = false;

  constructor(readonly request: SpawnAgentParams, readonly result: Promise<void>) {}

  capture(defaults: StartDefaults) {
    this.leading = settings(this.request, defaults);
    this.resolveDefaults({ ...defaults, quickTools: [...defaults.quickTools] });
    return this.leading;
  }

  finish(): void {
    // Preflight can fail before the provider or saved settings are available.
    this.resolveDefaults();
  }

  async matches(other: SpawnAgentParams): Promise<boolean> {
    if (!sameRequest(this.request, other)) return false;
    const defaults = await this.defaults;
    if (!defaults) {
      // Never attach to a later attempt. Propagate this one's preflight failure.
      await this.result;
      return false;
    }
    if (!this.leading || !defaults.provider || (defaults.mode !== 'auto' && defaults.mode !== 'skip-all')) return false;
    const a = this.leading, b = settings(other, defaults);
    return a.access === b.access && isDeepStrictEqual(a.launch, b.launch) && isDeepStrictEqual(a.tools, b.tools);
  }
}
