/** Read-only, bounded setup evidence. Never scans provider/global configuration or materializes parts. */
import { constants, type BigIntStats } from 'fs';
import type { OrchestratorProvider } from '../orchestrators';
import type { DisplayReceipt } from './display-settings';
import { captureInstructionDisplayWitness } from './instruction-display-witness';
import type { DurableAgentConfig } from '../../shared/types';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { compatibilityReceipt } from './managed-agents/compatibility';
import { delivered, failedDeliveries } from './managed-agents/delivery-records';
import type { ManagedCompatibilityReceipt, ManagedPartContent } from '../../shared/managed-agents-types';
import { peekDurableConfigs, peekDurableConfigsChecked } from './agent-config';
import { getDispatcherState, getDispatcherAgentId, getDispatcherChatAgentId } from './dispatcher/dispatcher-service';
import { getDispatcherPath, getDispatcherChatPath } from './dispatcher/dispatcher-paths';
import { peekProjects, peekProjectsChecked } from './project-store';
import { resolveOrchestrator } from './agent-system';
import { managedAgents } from './managed-agents';
import { instructionsFileRel, renderManagedInstructions, resolveManagedSetup } from './managed-agents/delivery';
import { AgentConfigTargetNotFoundError } from './agent-config-target-error';

export const CONFIG_MAX_BYTES = 256 * 1024;
export const CONFIG_TEXT_BYTES = 32 * 1024;
export const CONFIG_MAX_PARTS = 100;

function prefix(text: string, max = CONFIG_TEXT_BYTES): string {
  const bytes = Buffer.from(text);
  return bytes.length <= max ? text : new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, max)).replace(/\uFFFD$/, '');
}

/** Bound individual strings and collections as well as the final JSON envelope. */
function bounded(value: unknown): unknown {
  if (typeof value === 'string') return prefix(value);
  if (Array.isArray(value)) return value.slice(0, 100).map(bounded);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, bounded(child)]));
  return value;
}

/** Only the registered provider's instruction file, with no links or non-file reads. */
async function ownInstructions(root: string, relative: string): Promise<{ text: string; truncated: boolean }> {
  const anchor = await fs.realpath(root);
  const verified = new Map<string, BigIntStats>([[anchor, await fs.lstat(anchor, { bigint: true })]]);
  let file = anchor;
  for (const segment of relative.split(/[\\/]/)) {
    if (!segment || segment === '.' || segment === '..') throw new Error('Unsafe instructions path.');
    file = path.join(file, segment);
    const stat = await fs.lstat(file, { bigint: true });
    if (stat.isSymbolicLink()) throw new Error('Instructions links are not read.');
    verified.set(file, stat);
  }
  const expected = verified.get(file)!;
  if (!expected.isFile()) throw new Error('Instructions must be an ordinary file.');
  const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
  const verifyPaths = async () => {
    for (const [member, before] of verified) {
      const current = await fs.lstat(member, { bigint: true });
      const actual = await fs.realpath(member);
      const within = path.relative(anchor, actual);
      if (current.isSymbolicLink() || !same(before, current) || path.isAbsolute(within) || within === '..' || within.startsWith(`..${path.sep}`)) {
        throw new Error('Instructions path changed while reading.');
      }
    }
  };
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || !same(expected, stat)) throw new Error('Instructions file changed while opening.');
    // O_NOFOLLOW covers only the leaf. Pin that leaf's identity and recheck
    // every ancestor after open before any bytes can leave the descriptor.
    await verifyPaths();
    const bytes = Buffer.alloc(CONFIG_TEXT_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const next = await handle.read(bytes, size, bytes.length - size, size);
      if (!next.bytesRead) break;
      size += next.bytesRead;
    }
    await verifyPaths();
    return { text: prefix(bytes.subarray(0, size).toString('utf8')), truncated: size > CONFIG_TEXT_BYTES || stat.size > BigInt(CONFIG_TEXT_BYTES) };
  } finally { await handle.close(); }
}

export interface AgentConfigTarget {
  agent: DurableAgentConfig;
  project: { id: string; path: string; name: string; displayName?: string; orchestrator?: string };
}

/** Resolve exactly one snapshot. Even an id must not bypass an unknown project. */
export async function resolveAgentConfigTarget(reference: string, project?: string, options: { strict?: boolean } = {}): Promise<AgentConfigTarget> {
  // A strict identity read must not initialize global settings, recover files,
  // or ask for unrelated Dispatcher policy. These ids are already cached; the
  // selected identity is still verified against its strict primary inventory.
  const dispatcher = options.strict ? null : getDispatcherState();
  // The chat and controller are distinct registered identities outside the project list.
  // Exact ids resolve only in their authoritative host folder, including while off.
  const roles = options.strict ? [
    { id: getDispatcherAgentId(), path: getDispatcherPath() },
    { id: getDispatcherChatAgentId(), path: getDispatcherChatPath() },
  ] : [
    { id: dispatcher!.config?.id, path: dispatcher!.path },
    { id: dispatcher!.chatAgentId, path: dispatcher!.chatPath },
  ];
  const role = roles.find((r) => r.id === reference);
  if (options.strict && role && project !== undefined) throw new AgentConfigTargetNotFoundError();
  if (role && project === undefined) {
    if (!role.path) throw new AgentConfigTargetNotFoundError();
    const inventory = options.strict ? await peekDurableConfigsChecked(role.path, { strict: true })
      : { agents: await peekDurableConfigs(role.path), readable: true };
    if (!inventory.readable) throw new Error('Dispatcher agent inventory is unreadable without recovery.');
    const agent = inventory.agents.find((a) => a.id === reference && !isDisposedAgent(a));
    if (!agent || options.strict && ![
      { id: getDispatcherAgentId(), path: getDispatcherPath() },
      { id: getDispatcherChatAgentId(), path: getDispatcherChatPath() },
    ].some((current) => current.id === reference && current.path === role.path)) throw new AgentConfigTargetNotFoundError();
    return structuredClone({ agent, project: { id: DISPATCHER_PROJECT_ID, path: role.path, name: 'Dispatcher' } });
  }
  const registered = options.strict ? await peekProjectsChecked({ strict: true }) : null;
  if (registered && !registered.readable) throw new Error('Registered projects are unreadable without recovery.');
  const projects = registered?.projects ?? await peekProjects();
  const configs = async (projectPath: string) => {
    if (!options.strict) return peekDurableConfigs(projectPath);
    const inventory = await peekDurableConfigsChecked(projectPath, { strict: true });
    if (!inventory.readable) throw new Error('Registered agent inventory is unreadable without recovery.');
    return inventory.agents;
  };
  const agents = (await Promise.all(projects.map(async (p) => (await configs(p.path))
    .filter((agent) => !isDisposedAgent(agent)).map((agent) => ({ agent, project: p }))))).flat();
  if (dispatcher?.config && dispatcher.path && !agents.some(({ agent }) => agent.id === dispatcher.config!.id)) agents.push({ agent: dispatcher.config, project: { id: 'dispatcher', path: dispatcher.path, name: 'Dispatcher' } });
  const projectMatches = project === undefined ? projects : projects.filter((p) => [p.id, p.path, p.name, p.displayName].some((value) => value?.toLowerCase() === project.toLowerCase()));
  if (project !== undefined && projectMatches.length !== 1) throw new Error('No unique registered project matches that reference.');
  const ids = agents.filter(({ agent }) => agent.id === reference);
  const matches = ids.length ? ids : agents.filter(({ agent, project: p }) => agent.name.toLowerCase() === reference.toLowerCase()
    && (project === undefined || projectMatches[0].path === p.path));
  if (matches.length !== 1) throw matches.length ? new Error('Agent name is ambiguous; use its id.') : new AgentConfigTargetNotFoundError();
  // Never reclassify a newly admitted role identity as an ordinary project agent.
  if (options.strict && [getDispatcherAgentId(), getDispatcherChatAgentId()].includes(matches[0].agent.id)) {
    throw new Error('The registered role identity changed while reading.');
  }
  return structuredClone(matches[0]);
}

/** Convenience for trusted host callers; agent-facing callers authorize the resolved snapshot first. */
export async function readAgentConfig(reference: string, project?: string) {
  return readResolvedAgentConfig(await resolveAgentConfigTarget(reference, project));
}

/** Read only the same snapshot the caller authorized, without resolving a name or project again. */
export async function readResolvedAgentConfig({ agent, project: p }: AgentConfigTarget, options: { provider?: OrchestratorProvider; receipts?: DisplayReceipt[] } = {}) {
  const result = {
    agent: { id: agent.id, name: prefix(agent.name, 200) },
    evidence: agent.managed ? 'desired_setup' : 'instruction_file',
    providerLoaded: 'not_confirmed',
    compatibility: undefined as ManagedCompatibilityReceipt | undefined,
    instructions: { text: '', provenance: agent.managed ? 'managed_parts' : 'custom', truncated: false },
    parts: [] as Array<Record<string, unknown>>,
    missing: [] as string[],
    omittedMissing: 0,
    totalParts: 0,
    omittedParts: 0,
    truncated: false,
    limits: { bytes: CONFIG_MAX_BYTES, textBytes: CONFIG_TEXT_BYTES, parts: CONFIG_MAX_PARTS },
  };
  if (agent.managed) {
    const service = managedAgents();
    const ids = [...agent.managed.blocks, ...agent.managed.skills, ...agent.managed.mcps];
    // Refuse oversized saved setups before resolving their content.
    if (ids.length > CONFIG_MAX_PARTS) throw new Error(`The setup exceeds the ${CONFIG_MAX_PARTS}-part read limit.`);
    // The CLI it starts on, as for a plain agent below: a helper saved with none runs on the project's (#3781).
    const providerId = options.provider?.id ?? (await resolveOrchestrator(p.path, agent.orchestrator)).id;
    const provider = options.provider ?? await resolveOrchestrator(p.path, agent.orchestrator);
    const resolved = await resolveManagedSetup(service, agent.managed, agent, { projectPath: p.path, provider });
    result.compatibility = compatibilityReceipt({ desired: resolved.pluginProjection, materialized: delivered.get(agent.id)?.pluginProjection,
      running: service.isRunning?.(agent.id), deliveryFailed: failedDeliveries.has(agent.id) });
    const instructions = await renderManagedInstructions(p.path, agent, resolved, providerId);
    result.instructions.text = prefix(instructions);
    result.instructions.truncated = Buffer.byteLength(instructions) > CONFIG_TEXT_BYTES;
    const parts = [...resolved.blocks, ...resolved.skills, ...resolved.mcps];
    result.totalParts = parts.length;
    result.truncated = parts.length > CONFIG_MAX_PARTS;
    for (const item of parts.slice(0, CONFIG_MAX_PARTS)) {
      // Composite children have synthetic projection ids; their immutable pins are in the compatibility receipt.
      if ('pluginId' in item && item.pluginId) {
        result.parts.push({ id: item.id, name: prefix(item.name, 200), revision: item.revision,
          provenance: { kind: 'managed-plugin', pluginId: item.pluginId }, content: { omitted: 'plugin_metadata_only' } });
        continue;
      }
      const head = await service.headContent(item.id);
      if (!head || head.entry.headRevision !== item.revision) throw new Error('The part changed while reading configuration. Read it again.');
      const content: ManagedPartContent = head.content;
      const limited = bounded(content);
      const source = head.entry.source;
      const owner = head.entry.owner;
      // Ownership is independent of origin; retain the future project-source fallback.
      const projectOwned = owner?.kind === 'project' || String(source.kind) === 'project';
      const projectId = owner?.kind === 'project' ? prefix(owner.projectId, 200)
        : projectOwned && 'projectId' in source && typeof source.projectId === 'string' ? prefix(source.projectId, 200) : undefined;
      const part = {
        id: item.id, name: prefix(head.entry.name, 200), kind: content.kind, revision: head.entry.headRevision,
        provenance: { kind: projectOwned ? 'project' : source.kind === 'builtin' ? 'built-in' : ['user', 'copy'].includes(source.kind) ? 'custom' : 'library', ...(projectOwned && { label: 'project-owned' }), ...(projectId !== undefined && { projectId }), source: bounded(source) },
        content: limited, contentTruncated: JSON.stringify(limited) !== JSON.stringify(content),
      };
      result.parts.push(part);
      if (Buffer.byteLength(JSON.stringify(result)) > CONFIG_MAX_BYTES) {
        // Keep the part inventory even when a large bundle's content cannot fit.
        part.content = { kind: content.kind, omitted: 'response_limit' };
        part.contentTruncated = true;
        result.truncated = true;
        if (Buffer.byteLength(JSON.stringify(result)) > CONFIG_MAX_BYTES) { result.parts.pop(); break; }
      }
      if (part.contentTruncated) result.truncated = true;
    }
    result.missing = resolved.missing.slice(0, CONFIG_MAX_PARTS).map((id) => prefix(id, 200));
    result.omittedMissing = resolved.missing.length - result.missing.length;
    result.truncated ||= result.omittedMissing > 0;
  } else {
    const provider = options.provider ?? await resolveOrchestrator(p.path, agent.orchestrator);
    const root = agent.worktreePath || p.path, relative = instructionsFileRel(provider);
    const witness = options.receipts ? captureInstructionDisplayWitness(root, relative) : undefined;
    try { Object.assign(result.instructions, await ownInstructions(root, relative)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (witness) {
      if (!witness.current()) throw new Error('Instructions changed while reading.');
      options.receipts!.push(witness);
    }
  }
  result.truncated ||= result.instructions.truncated;
  // Missing ids and omission counts are included in the final bound too.
  result.omittedParts = result.totalParts - result.parts.length;
  while (Buffer.byteLength(JSON.stringify(result)) > CONFIG_MAX_BYTES && result.parts.length) {
    result.parts.pop(); result.omittedParts++; result.truncated = true;
  }
  if (Buffer.byteLength(JSON.stringify(result)) > CONFIG_MAX_BYTES) throw new Error('Configuration metadata exceeds the read limit.');
  return result;
}
