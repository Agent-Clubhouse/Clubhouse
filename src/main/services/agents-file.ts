/** A project's `agents.json` and its backup: where they are, reading one whole, and what is checked and repaired in its records. */
import { createHash } from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { isDisposedAgent, parentLinkErrorIn } from '../../shared/agent-helpers';
import { helperAccessRequest } from '../../shared/orchestration-policy';
import { DurableAgentConfig, HELPER_HANDOFF_HOWS, HelperHandoff, HelperHandoffHow } from '../../shared/types';
import { isMissingFileError } from '../util/missing-file';
import { readStateFile } from '../util/state-file-backup';
import { LANDING_COMMIT_PATTERN, SHA_PATTERN } from './agent-loss-checks';
import { clubhouseDir } from './agent-worktree-plan';
import { pathExists } from './fs-utils';
import { logFailure } from './log-failure';

export function agentsConfigPath(projectPath: string): string {
  return path.join(clubhouseDir(projectPath), 'agents.json');
}

export function agentsBackupPath(projectPath: string): string {
  return path.join(clubhouseDir(projectPath), 'agents.json.bak');
}

/** Pattern for auto-generated durable IDs: durable_<timestamp>_<random> */
const DURABLE_ID_PATTERN = /^durable_\d+_[a-z0-9]+$/;

interface ValidationIssue {
  agentId: string;
  issue: string;
  severity: 'warn' | 'error';
}

/**
 * Validate an array of agent configs and return any issues found.
 * Does NOT modify the configs — callers decide how to handle issues.
 */
export function validateAgentConfigs(agents: DurableAgentConfig[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seenIds = new Map<string, number>();

  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i];

    // Check for missing required fields
    if (!agent.id) {
      issues.push({ agentId: `index_${i}`, issue: 'Missing agent ID', severity: 'error' });
      continue;
    }

    if (!agent.name) {
      issues.push({ agentId: agent.id, issue: 'Missing agent name — will display as raw ID', severity: 'error' });
    } else if (agent.name === agent.id || DURABLE_ID_PATTERN.test(agent.name)) {
      // Name looks like a raw ID — likely a ghost agent
      issues.push({ agentId: agent.id, issue: `Agent name "${agent.name}" matches ID pattern — possible ghost agent`, severity: 'warn' });
    }

    if (!agent.color) {
      issues.push({ agentId: agent.id, issue: 'Missing agent color', severity: 'warn' });
    }

    // Check for duplicate IDs
    const prevIndex = seenIds.get(agent.id);
    if (prevIndex !== undefined) {
      issues.push({ agentId: agent.id, issue: `Duplicate agent ID at indices ${prevIndex} and ${i}`, severity: 'error' });
    } else {
      seenIds.set(agent.id, i);
    }

    // Check worktree path exists if specified
    if (agent.worktreePath && !agent.worktreePath.includes(path.sep)) {
      issues.push({ agentId: agent.id, issue: `Suspicious worktreePath: "${agent.worktreePath}"`, severity: 'warn' });
    }
  }

  return issues;
}

/**
 * Deduplicate agents by ID, keeping the first occurrence.
 * Returns deduplicated array and list of removed duplicates.
 */
export function deduplicateAgents(agents: DurableAgentConfig[]): { agents: DurableAgentConfig[]; removed: DurableAgentConfig[] } {
  const seen = new Set<string>();
  const result: DurableAgentConfig[] = [];
  const removed: DurableAgentConfig[] = [];

  for (const agent of agents) {
    if (!agent.id || seen.has(agent.id)) {
      removed.push(agent);
    } else {
      seen.add(agent.id);
      result.push(agent);
    }
  }

  return { agents: result, removed };
}

/** A persisted record is usable only if it is an object with a non-empty string ID. */
export function isAgentRecord(value: unknown): value is DurableAgentConfig {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof (value as { id?: unknown }).id === 'string' && (value as { id: string }).id.length > 0;
}

export const readTextFile = (file: string): Promise<string> => fsp.readFile(file, 'utf-8');

/**
 * Read a config file, returning null only when it does not exist. Any other
 * read failure (EACCES, EBUSY, EMFILE, ...) is transient from our point of view
 * and is rethrown so it never turns into a cached — and later persisted — empty
 * agent list while the file on disk is still intact.
 */
export async function readConfigFileIfPresent(filePath: string, uncertain?: () => void): Promise<string | null> {
  if (!(await pathExists(filePath))) {
    if (uncertain) {
      try { await fsp.readFile(filePath, 'utf-8'); uncertain(); }
      catch (err) { if (!isMissingFileError(err)) uncertain(); /* telemetry-exempt: an unreadable file only marks the tip uncertain; the caller's full read logs real failures */ }
    }
    return null;
  }
  const result = await readStateFile(filePath, { read: readTextFile, parse: raw => raw, isMissing: isMissingFileError });
  if (result.state === 'good') return result.value;
  if (result.state === 'missing') { uncertain?.(); return null; }
  const err = result.error;
  logFailure('core:agent-config', 'Failed to read agent config file', err, { filePath }, 'error');
  throw err;
}

/** A well-formed handoff record (#2229, #5883). */
function isHelperHandoff(value: unknown): value is HelperHandoff {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (!HELPER_HANDOFF_HOWS.includes(v.how as HelperHandoffHow)
    || typeof v.note !== 'string'
    || typeof v.at !== 'string' || !v.at) return false;
  if ('headSha' in v && v.headSha !== undefined && (typeof v.headSha !== 'string' || !SHA_PATTERN.test(v.headSha))) return false;
  if ('landingCommit' in v && v.landingCommit !== undefined && (typeof v.landingCommit !== 'string' || !LANDING_COMMIT_PATTERN.test(v.landingCommit))) return false;
  return true;
}

/**
 * Repair helper fields (#2224) in place: drop malformed values, self-parenting
 * and parent cycles, and release a live helper whose parent no longer exists
 * so it loads as an ordinary durable agent instead of an orphan. A disposed
 * helper keeps its link for history. Configs without the fields are untouched.
 * A helper whose parent is in another project (`parentProjectPath`, #2511) is
 * left linked: from this file alone a removed project and a deleted parent
 * look the same. Returns how many records changed.
 */
export function normalizeHelperFields(agents: DurableAgentConfig[]): number {
  const changed = new Set<string>();
  for (const agent of agents) {
    const record = agent as DurableAgentConfig & Record<string, unknown>;
    const text = (value: unknown) => typeof value === 'string' && value !== '';
    const dropUnless = (valid: boolean, field: string) => {
      if (valid || !(field in record)) return;
      delete record[field];
      changed.add(agent.id);
    };
    dropUnless(text(record.parentAgentId), 'parentAgentId');
    dropUnless(record.disposable === true, 'disposable');
    dropUnless(text(record.disposedAt), 'disposedAt');
    dropUnless(isHelperHandoff(record.handoff), 'handoff');
    dropUnless(text(record.pendingTask), 'pendingTask');
    dropUnless(!!helperAccessRequest(record.requestedAccess), 'requestedAccess');
    dropUnless(text(record.parentProjectPath) && !!record.parentAgentId, 'parentProjectPath');
  }
  // One index for every check: it holds the records themselves, so it sees each link as it's cleared.
  const byId = new Map(agents.map((a) => [a.id, a]));
  for (const agent of agents) {
    const parentId = agent.parentAgentId;
    if (!parentId) continue;
    if (agent.parentProjectPath) {
      if (parentId === agent.id) {
        clearHelperLink(agent);
        changed.add(agent.id);
      }
      continue;
    }
    const dangling = !byId.has(parentId);
    if (parentId === agent.id || (!dangling && parentLinkErrorIn(byId, agent.id, parentId))
      || (dangling && !isDisposedAgent(agent))) {
      clearHelperLink(agent);
      changed.add(agent.id);
    }
  }
  return changed.size;
}

export class AgentConfigBackupGuardError extends Error {
  readonly telemetryName = 'AgentConfigBackupGuardError';
  constructor(message = 'Primary agent records were committed, but backup refresh was refused after its authority retired.') { super(message); }
}

export class ImportedBackupGuardError extends AgentConfigBackupGuardError {
  constructor() {
    super('Imported main agent records were committed, but backup storage changed or the creation scope ended, so backup refresh was refused. The committed main record and existing backup were preserved; inspect storage before any further imported writes.');
    this.name = 'ImportedBackupGuardError';
  }
}

export function agentsFileText(agents: DurableAgentConfig[]): string {
  return JSON.stringify(agents, null, 2);
}

export function mergeExternalAgents(
  baseline: DurableAgentConfig[],
  local: DurableAgentConfig[],
  external: DurableAgentConfig[],
): DurableAgentConfig[] {
  const baselineById = new Map(baseline.map((agent) => [agent.id, agent]));
  const localById = new Map(local.map((agent) => [agent.id, agent]));
  const externalById = new Map(external.map((agent) => [agent.id, agent]));
  const ids = new Set([...baselineById.keys(), ...localById.keys(), ...externalById.keys()]);
  const merged = [...ids].flatMap((id) => {
    const baselineAgent = baselineById.get(id);
    const localAgent = localById.get(id);
    const externalAgent = externalById.get(id);
    // A baseline agent missing locally was deliberately deleted in the app.
    // Do not resurrect it merely because the same agent was edited on disk.
    if (!localAgent) return baselineAgent ? [] : externalAgent ? [externalAgent] : [];
    if (!externalAgent) return baselineAgent ? [] : [localAgent];
    if (!baselineAgent) return [externalAgent];

    const agent = { ...localAgent };
    const keys = new Set([...Object.keys(baselineAgent), ...Object.keys(localAgent), ...Object.keys(externalAgent)]);
    for (const key of keys) {
      const baselineValue = JSON.stringify(baselineAgent[key as keyof DurableAgentConfig]);
      const localValue = JSON.stringify(localAgent[key as keyof DurableAgentConfig]);
      const externalValue = JSON.stringify(externalAgent[key as keyof DurableAgentConfig]);
      if (externalValue !== baselineValue && localValue === baselineValue) {
        if (externalAgent[key as keyof DurableAgentConfig] === undefined) {
          delete (agent as Partial<DurableAgentConfig>)[key as keyof DurableAgentConfig];
        } else {
          Object.assign(agent, { [key]: externalAgent[key as keyof DurableAgentConfig] });
        }
      }
    }
    return [agent];
  });

  const baselineIds = baseline.map((agent) => agent.id).join('\0');
  const externalIds = external.map((agent) => agent.id).join('\0');
  const ordered = baselineIds !== externalIds ? external : local;
  const order = new Map(ordered.map((agent, index) => [agent.id, index]));
  return merged.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));
}

export function hashAgentsFile(raw: Buffer | string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** agents.json's inode, size and mtime; 'missing' if it isn't there; null if that can't be told. */
export async function agentsFileSignature(projectPath: string): Promise<string | null> {
  try {
    const stats = await fsp.stat(agentsConfigPath(projectPath));
    if (!stats) return null;
    return `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  } catch (err) {
    // telemetry-exempt: null means the signature can't be told; callers treat it as changed and re-read.
    return isMissingFileError(err) ? 'missing' : null;
  }
}

/** A released helper is an ordinary agent: drop its link and every start_helper field. */
export function clearHelperLink(agent: DurableAgentConfig): void {
  delete agent.parentAgentId;
  delete agent.parentProjectPath;
  delete agent.disposable;
  delete agent.handoff;
  delete agent.pendingTask;
  delete agent.requestedAccess;
  delete agent.effort;
  delete agent.routing;
}
