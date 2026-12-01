/** One-use original human/registered-target read handles for agent.update policy axes. */
import { randomBytes, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DurableAgentConfig, DurableConfigUpdates } from '../../shared/types';
import type { MobileAgentUpdate } from '../../shared/mobile-control';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { assertExecutionPolicy, supportsIndependentCodexPolicy, validateStoredExecutionPolicy } from '../../shared/execution-policy';
import * as config from './agent-config';
import * as projects from './project-store';
import { captureReadOnlyAgentTargetWitness } from './read-only-agent-target-witness';
import * as path from 'node:path';
import { peekMetadataFileForDisplaySync } from './settings-store';
import { DISPLAY_SETTINGS_MAX_BYTES } from './display-settings';
import { captureDisplayProvider } from './display-provider';
import { readRuntimeModeForDisplay } from './chat-runtime-settings';
import { resolveChatDriver } from './agent-runtime/chat-drivers';
import { MobileControlError } from './mobile-control';

export const namesExecutionPolicy = (command: Pick<MobileAgentUpdate, 'sandbox' | 'approvalPolicy'>) => command.sandbox !== undefined || command.approvalPolicy !== undefined;
const fail = (code = 'execution_policy_stale'): never => { throw new MobileControlError(code, 409, 'rejected', 'Read the original host agent settings again before changing execution policy.'); };
interface Project { id: string; path: string }
interface Facts { provider: string; runtime: 'chat' | 'terminal' | 'headless'; cliVersion?: string }
const defaults = {
  projects: () => projects.peekProjectsChecked({ strict: true }),
  generation: () => projects.projectRegistryMutationState(),
  primary: (root: string) => config.peekDurableConfigsChecked(root, { strict: true }),
  cached: (root: string, id: string) => config.peekCachedDurableConfig(root, id),
  witness: (...args: Parameters<typeof captureReadOnlyAgentTargetWitness>) => captureReadOnlyAgentTargetWitness(...args),
  registration: (...args: Parameters<typeof config.readDurableRegistrationLease>) => config.readDurableRegistrationLease(...args),
  settings: (root: string) => {
    const file = path.join(root, '.clubhouse', 'settings.json');
    const read = () => {
      const raw = peekMetadataFileForDisplaySync(file, DISPLAY_SETTINGS_MAX_BYTES);
      if (raw === 'unreadable') return fail();
      return createHash('sha256').update(JSON.stringify(raw)).digest('hex');
    };
    const original = read();
    // Observe existing settings, including wrappers; do not inherit a managed
    // provider-transition lane's unrelated delivery restrictions into this edit.
    return () => { if (read() !== original) return fail(); };
  },
  facts: (target: Parameters<typeof captureDisplayProvider>[0], facts: Facts) => {
    const provider = captureDisplayProvider(target);
    if (provider.selection.state !== 'ok' || !provider.provider || provider.selection.value !== facts.provider) return fail();
    const runtime = () => {
      const read = readRuntimeModeForDisplay(facts.provider, target.agent.runtimeMode);
      if (read.state !== 'ok') return fail();
      return read.value.mode === 'chat' && resolveChatDriver(facts.provider, read.value.driver) ? 'chat' : 'terminal';
    };
    if (runtime() !== facts.runtime) return fail();
    return () => { if (!provider.receipt.current() || runtime() !== facts.runtime) return fail(); };
  },
};
export type MobileExecutionPolicyDeps = typeof defaults;
interface Entry {
  owner: string; capacityOwner: string; project: Project; original: DurableAgentConfig; facts: Facts; expires: number; busy: boolean; used: boolean;
  current(): void; guard(): void; close(): Promise<void>;
}
/** No path, authority closure or native settings are carried in the public handle. */
export class MobileExecutionPolicies {
  private readonly entries = new Map<string, Entry>();
  private preparing = 0;
  // Admission uses the authenticated principal, independent of its renewable pairing key.
  private readonly preparingByOwner = new Map<string, number>();
  private ownerCount(owner: string) {
    return [...this.entries.values()].filter(entry => entry.capacityOwner === owner).length;
  }
  private timer?: ReturnType<typeof setTimeout>;
  private readonly deps: MobileExecutionPolicyDeps;
  constructor(overrides: Partial<MobileExecutionPolicyDeps> = {}, private readonly now = () => performance.now()) { this.deps = { ...defaults, ...overrides }; }
  private prune() {
    for (const [id, entry] of this.entries) if (!entry.busy && entry.expires <= this.now()) { this.entries.delete(id); void entry.close(); }
    clearTimeout(this.timer);
    if (this.entries.size) { this.timer = setTimeout(() => this.prune(), 60_000); this.timer.unref?.(); }
  }
  clear() { clearTimeout(this.timer); for (const entry of this.entries.values()) void entry.close(); this.entries.clear(); }
  async issue(project: Project, selected: DurableAgentConfig, facts: Facts, owner: string, current: () => void, capacityOwner = owner): Promise<string> {
    this.prune(); current(); if (this.entries.size + this.preparing >= 128 || this.ownerCount(capacityOwner) + (this.preparingByOwner.get(capacityOwner) ?? 0) >= 16) return fail('execution_policy_busy');
    this.preparing++;
    this.preparingByOwner.set(capacityOwner, (this.preparingByOwner.get(capacityOwner) ?? 0) + 1);
    try {
      const generation = this.deps.generation(); if (generation.pending) return fail();
      const registry = await this.deps.projects(); current();
      if (!registry.readable || registry.projects.filter(p => p.id === project.id).length !== 1 || registry.projects.find(p => p.id === project.id)?.path !== project.path) return fail();
      const primary = await this.deps.primary(project.path); current();
      const rows = primary.agents.filter(a => a.id === selected.id);
      if (!primary.readable || rows.length !== 1 || !rows[0].createdAt || rows[0].createdAt !== selected.createdAt || isDisposedAgent(rows[0])) return fail();
      const original = structuredClone(this.deps.cached(project.path, selected.id) ?? rows[0]);
      if (!isDeepStrictEqual(original, selected)) return fail();
      validateStoredExecutionPolicy(original);
      const target = { project: registry.projects.find(p => p.id === project.id)!, agent: rows[0] };
      const witness = this.deps.witness(target), settingsCurrent = this.deps.settings(project.path), factsCurrent = this.deps.facts(target, facts);
      const registration = await this.deps.registration(project.path, original.id, original.createdAt);
      if (!registration) return fail();
      let active = true;
      const close = async () => { if (active) { active = false; await registration.close(); } };
      const guard = () => {
        current(); const version = this.deps.generation();
        if (!active || version.pending || version.generation !== generation.generation || !registration.isCurrent() || !witness.current()) return fail();
        settingsCurrent(); factsCurrent();
        const latest = this.deps.cached(project.path, original.id);
        if (latest && !isDeepStrictEqual(latest, original)) return fail();
      };
      try {
        guard();
        // Capacity is rechecked after the await so concurrent reads cannot exceed it.
        this.prune(); if (this.entries.size >= 128 || this.ownerCount(capacityOwner) >= 16) return fail('execution_policy_busy');
        const id = randomBytes(24).toString('hex');
        this.entries.set(id, { owner, capacityOwner, project: { ...project }, original, facts: { ...facts }, current, guard, close, busy: false, used: false, expires: this.now() + 10 * 60_000 });
        this.prune(); return id;
      } catch (error) { await close(); throw error; }
    } finally {
      this.preparing--;
      const remaining = (this.preparingByOwner.get(capacityOwner) ?? 1) - 1;
      if (remaining) this.preparingByOwner.set(capacityOwner, remaining); else this.preparingByOwner.delete(capacityOwner);
    }
  }
  take(expected: string | undefined, project: Project, selected: DurableAgentConfig, owner: string) {
    this.prune(); const entry = expected && this.entries.get(expected);
    if (!entry || entry.owner !== owner || entry.busy || entry.used || entry.expires <= this.now() || entry.project.id !== project.id || entry.project.path !== project.path
      || entry.original.id !== selected.id || !isDeepStrictEqual(entry.original, selected)) return fail();
    entry.guard(); entry.busy = true;
    let accepted = false;
    return {
      original: entry.original, facts: entry.facts, assertAuthorized: entry.current,
      precondition: {
        prepare: async () => { entry.guard(); if (entry.used || entry.expires <= this.now()) fail(); },
        check: (agent: DurableAgentConfig) => {
          entry.guard(); if (entry.used || entry.expires <= this.now() || !isDeepStrictEqual(agent, entry.original)) return fail();
          // Consume synchronously at native cache acceptance, after every validation.
          entry.used = true; accepted = true; this.entries.delete(expected!);
        },
      } satisfies config.ManagedSetupCommitPrecondition,
      accepted: () => accepted,
      release: async () => { entry.busy = false; if (entry.used) await entry.close(); this.prune(); },
    };
  }
}
export type MobilePolicyCommit = ReturnType<MobileExecutionPolicies['take']>;
export const mobileExecutionPolicies = new MobileExecutionPolicies();
/** Pure validation; null clears one axis, and Access never rewrites either one. */
export function policyUpdates(original: DurableAgentConfig, command: MobileAgentUpdate, facts: Facts): DurableConfigUpdates {
  validateStoredExecutionPolicy(original);
  const sandbox = command.sandbox === undefined ? original.sandbox : command.sandbox ?? undefined;
  const approvalPolicy = command.approvalPolicy === undefined ? original.approvalPolicy : command.approvalPolicy ?? undefined;
  if (command.sandbox != null || command.approvalPolicy != null) {
    try {
      assertExecutionPolicy(facts.provider, facts.runtime, { sandbox, approvalPolicy });
      if (facts.cliVersion !== undefined && !supportsIndependentCodexPolicy(facts.cliVersion)) return fail('execution_policy_cli_unavailable');
    } catch (error) {
      if (error instanceof MobileControlError) throw error;
      throw new MobileControlError('execution_policy_unavailable', 409, 'rejected', error instanceof Error ? error.message : 'Execution policy unavailable.');
    }
  }
  return { ...(command.sandbox !== undefined && { sandbox: command.sandbox }), ...(command.approvalPolicy !== undefined && { approvalPolicy: command.approvalPolicy }) };
}
