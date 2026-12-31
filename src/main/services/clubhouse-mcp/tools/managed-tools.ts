import { settleWithin } from '../../timing';
import { withRemoteManagementContinuation } from '../../remote-management-authority';
import { requiredTemplateConsumerPolicy } from '../../managed-agents/template-consumer-policy';
import { accessWithExecutionPolicy, hasExecutionPolicy, validateStoredExecutionPolicy } from '../../../../shared/execution-policy';
/**
 * Builder tools (#2900), in the `dispatcher` tool group: every builder
 * action as a Clubhouse MCP tool, so the
 * (list_agent_templates and list_agent_parts are also an orchestrator's, #3001)
 * Dispatcher can manage agent parts, templates and managed agents for the
 * person. They call the same service the UI does. Shared edits, deleting a
 * part in use and template pushes are preview-then-commit: the first call
 * returns who it reaches and a confirm token, the second commits with it.
 * delete_agent (#3182) deletes an agent with its helpers: every choice is an
 * argument and nothing opens a dialog; its grant asks first by default.
 */
import { createHash, randomBytes } from 'crypto';
import * as path from 'path';
import { callGrantIsApproved, grantApprovalContext, registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { toolGrantDeclarations, type ToolGrant, type ToolGrantDeclaration } from '../tool-grants';
import { appLog } from '../../log-service';
import * as projectStore from '../../project-store';
import * as agentConfig from '../../agent-config';
import { withDispatcherCatalogWrites } from '../../asset-catalog/store';
import { activationFor, managedAgents, restartManagedAgent, statusFor } from '../../managed-agents';
import { applyManagedSettings, convertToManaged, createManagedAgent, prepareManagedAgentCreation, previewConvert } from '../../managed-agents/agents';
import { withSwitchLock } from '../../managed-agents/switch-lock';
import { previewManagedSetup } from '../../managed-agents/delivery';
import { discoverManagedAssets } from '../../managed-agents/discovery';
import { prepareManagedAssetImport, type ManagedAssetImportRequest } from '../../managed-agents/imports';
import { applyPushedSettings, checkTemplateSettings, ManagedError, ManagedPartCreationError } from '../../managed-agents/service';
import { withAgentActivity } from '../../agent-transition';
import { resolveOrchestrator } from '../../agent-system';
import { accessForNewAgent, agentAccess, getDefaultAccess, getPermissionMode } from '../../free-agent-settings';
import { callerAccess, isAccessLevel, legacyFreeAgentMode, withAccess, type AccessLevel } from '../../../../shared/agent-access';
import { resolveOrchestrationPolicy } from '../../../../shared/orchestration-policy';
import type { ImportedAgentReview } from '../../../../shared/project-import';
import type { TemplateGrant } from '../../../../shared/agent-grant-changes';
import { projectImportService } from '../../project-import/service';
import { approveImportCall } from '../../project-import/approval';
import { ImportAgentReceiptError, ImportError } from '../../project-import/types';
import { callKey } from '../../grant-requests';
import { withDurableCreationGit } from '../../agent-config';
import { accessCeilingRefusal } from '../access-ceiling';
import { isDispatcherAgent } from '../dispatcher-gate';
import { isCrossProjectEnabled } from '../orchestration-gate';
import { optionalBoolean, optionalString, requireString } from './validation';
import { canonicalHash } from '../../asset-catalog/canonical-hash';
import { CLUBHOUSE_MCP_PART_ID, CLUBHOUSE_PART_ALWAYS_ON, effectiveIsolateMcps, isListed, managedPluginSelections, type ManagedPartSummary, type InertManagedPartSummary, type ManagedPartContent, type ManagedPartKind, type ManagedPluginSelection, type ManagedTemplateSettings } from '../../../../shared/managed-agents-types';
import type { DurableAgentConfig, Project } from '../../../../shared/types';
import { agentRegistry } from '../../agent-registry';
import { capToHolder, checkSelfTarget, checkToolGrant, type GrantCheck } from '../grant-check';
import { approvalCovers, callApprovalVersion, type ConsumedCallApproval } from '../../grant-requests';
import { askFirst, describeCallsForAsk } from '../ask-first';
import { REMOTE_MANAGEMENT_PROPERTIES } from '../../dispatcher-federation-policy';
import { matchProjects, resolveArgTargets, resolvedAgentGrantTarget, type ArgTargets } from '../arg-targets';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { samePath } from '../../../util/same-path';
import { deleteAgent } from '../../agent-delete';
import type { AgentDeleteResult, HelperDeleteChoice } from '../../../../shared/types';
import { createDispatcherManagedAgent } from '../dispatcher-bootstrap';
import { registerDeleteAgentsTool } from './delete-agents';
import { errorResult, jsonResult } from '../tool-result';
import { IsolationReviewRefused, reviewIsolationChange } from '../isolation-review';

const ACTOR = 'Dispatcher';
const KINDS: ManagedPartKind[] = ['block', 'skill', 'mcp'];

/** A saved result, with a note when the call left out the Clubhouse part, which is kept anyway. */
function keptClubhousePart<T extends object>(asked: string[], saved: T): T | (T & { note: string }) {
  return asked.includes(CLUBHOUSE_MCP_PART_ID) ? saved : { ...saved, note: CLUBHOUSE_PART_ALWAYS_ON };
}

/**
 * A template as agent tools show it: without the legacy `freeAgentMode` that is
 * still saved beside its access level for older readers (#3958). Access replaced it.
 */
function shownTemplate<T extends { settings: ManagedTemplateSettings }>(template: T): T {
  const { freeAgentMode: _legacy, ...settings } = template.settings;
  return { ...template, settings };
}

/** Refused rather than ignored, so a caller still sending it never gets a level it didn't pick (#3958). */
const FREE_AGENT_MODE_REPLACED = 'settings.freeAgentMode was replaced by access. Pass settings.access instead (plan, ask, auto_edit, auto or full_access). Nothing was changed.';


class ArgError extends Error {}

/** A refused stale edit: what the part is now, so the caller can read it and decide (D92). */
function staleText(part: { name: string; revision: number; updatedAt: string; updatedBy?: string }): string {
  const by = part.updatedBy ? ` by ${part.updatedBy}` : '';
  return `${part.name} changed since you read it. It is at revision ${part.revision} now, saved${by} at ${part.updatedAt}. Read it with get_agent_part, then call again with expectedRevision ${part.revision} (and its name and description as expectedName and expectedDescription) if your change should still go in.`;
}

function kindArg(args: Record<string, unknown>): ManagedPartKind {
  const kind = requireString(args, 'kind');
  if (!(KINDS as string[]).includes(kind)) throw new ArgError(`kind must be one of ${KINDS.join(', ')}`);
  return kind as ManagedPartKind;
}
function numberArg(args: Record<string, unknown>, key: string): number {
  const v = args[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new ArgError(`${key} must be a positive integer`);
  return v;
}
function idList(args: Record<string, unknown>, key: string): string[] {
  const v = args[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ArgError(`${key} must be a list of part ids`);
  return v as string[];
}
/** A list argument, or `fallback` when the call left it out. */
function idListOr(args: Record<string, unknown>, key: string, fallback: string[]): string[] {
  return args[key] === undefined ? [...fallback] : idList(args, key);
}
function objectArg<T>(args: Record<string, unknown>, key: string): T | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ArgError(`${key} must be an object`);
  return v as T;
}

/**
 * Template settings from a call. Clubhouse permissions aren't taken (#2971):
 * only the user sets what agents made from a template may do, so an agent
 * can't grant through a template more than it holds. A template's saved
 * permissions are kept through an edit that replaces its other settings.
 */
function settingsArg(args: Record<string, unknown>, keep?: ManagedTemplateSettings): ManagedTemplateSettings | undefined {
  const settings = objectArg<ManagedTemplateSettings>(args, 'settings');
  if (settings && 'grants' in settings) throw new ArgError('settings.grants: only the user sets a template\'s Clubhouse permissions, in Settings. Leave it out.');
  if (settings && 'freeAgentMode' in settings) throw new ArgError(FREE_AGENT_MODE_REPLACED);
  if (settings?.orchestration !== undefined && (!settings.orchestration || typeof settings.orchestration !== 'object' || Array.isArray(settings.orchestration))) {
    throw new ArgError('settings.orchestration must be an object.');
  }
  if (settings?.orchestration && 'connectToDispatcher' in settings.orchestration) {
    throw new ArgError('settings.orchestration.connectToDispatcher is not accepted. An explicit sandbox or approval policy is checked with the resulting other axis; an unverified host default requires authority for its broadest possible policy. When creating an agent, use the top-level connectToDispatcher option, which has its own permission. Only the user changes existing connections.');
  }
  if (!settings) return undefined;
  // Older callers replacing other settings must not silently remove a sandbox.
  // Only an explicit null resets one of these new axes.
  const keptPolicy = {
    ...(settings.isolateMcps === undefined && keep?.isolateMcps !== undefined && { isolateMcps: keep.isolateMcps }),
    ...(settings.sandbox === undefined && keep?.sandbox != null && { sandbox: keep.sandbox }),
    ...(settings.approvalPolicy === undefined && keep?.approvalPolicy != null && { approvalPolicy: keep.approvalPolicy }),
  };
  return { ...keptPolicy, ...settings, ...(keep?.grants?.length && { grants: keep.grants }) };
}
function contentArg(args: Record<string, unknown>, kind?: ManagedPartKind): ManagedPartContent | undefined {
  const c = objectArg<Record<string, unknown>>(args, 'content');
  if (!c) return undefined;
  const k = (c.kind as string) ?? kind;
  if (k === 'block' && typeof c.content === 'string') return { kind: 'block', content: c.content };
  if (k === 'skill' && typeof c.skillName === 'string' && Array.isArray(c.files)) return { kind: 'skill', skillName: c.skillName, files: c.files as never };
  if (k === 'mcp' && typeof c.serverKey === 'string' && typeof c.transport === 'string') return { ...(c as object), kind: 'mcp' } as ManagedPartContent;
  throw new ArgError('content does not match its kind: block {content}, skill {skillName, files}, mcp {serverKey, transport, command|url, args?, envVars?}');
}

/** The project a call names, resolved as the grant check resolves it (arg-targets.ts). More than one match is refused. */
async function resolveProject(ref: string): Promise<Project> {
  const [found, another] = matchProjects(await projectStore.peekProjects(), ref);
  if (!found) throw new ArgError(`No registered project matches "${ref}". Call list_projects for names.`);
  if (another) throw new ArgError(`More than one project matches "${ref}". Nothing was done. Call again with the project's full path from list_projects.`);
  return found;
}

/** The one agent `ref` names in a project: by id, else by exact name. A disposed helper's row is no agent to act on. */
function oneAgent(agents: readonly DurableAgentConfig[], ref: string, project: Project): DurableAgentConfig {
  const live = agents.filter((a) => !isDisposedAgent(a));
  const ids = live.filter((a) => a.id === ref);
  const matches = ids.length ? ids : live.filter((a) => a.name === ref);
  if (matches.length === 0) throw new ArgError(`No agent "${ref}" in ${project.name}.`);
  if (matches.length > 1) throw new ArgError(`More than one agent in ${project.name} is named "${ref}". Nothing was done. Call again with the agent's id from list_agents.`);
  return matches[0];
}

/**
 * The agent a call names, once the tool's own grant check allows the call on
 * that agent as it is now. An Ask first approval counts only for the target
 * the person was asked about; it isn't used up here. `stable` names an agent
 * already resolved for this call by its path and id.
 */
async function resolveAgent(callerId: string, toolName: string, grant: ToolGrant, args: Record<string, unknown>, stable = args): Promise<{ project: Project; agentId: string; agentName: string }> {
  const project = await resolveProject(requireString(stable, 'project'));
  const ref = requireString(stable, 'agent');
  const agent = oneAgent(await agentConfig.listDurable(project.path), ref, project);
  const targets = await resolveArgTargets(callerId, grant, stable);
  const checked = toolGrantDeclarations(grant).filter((d) => d.target === 'agent_arg').flatMap((d) => targets.get(d) ?? []);
  if (checked.length === 0) throw new ArgError(`No agent "${ref}" in ${project.name}.`);
  // The check looks an id up in every project before any name.
  if (!checked.every((target) => target.agentId === agent.id && !!target.projectPath && samePath(target.projectPath, project.path))) {
    throw new ArgError(`"${ref}" is also the id of another agent. Nothing was done. Call again with the id of the agent you mean in ${project.name}.`);
  }
  const check = checkToolGrant(callerId, grant, stable, undefined, targets);
  if (!callGrantIsApproved(callerId, toolName, args, check, grantApprovalContext(callerId, toolName, args, grant, targets))) {
    throw new ArgError(check.ok === false && check.reason !== 'ask_first' ? check.message
      : 'The project, the agent or your permissions changed since this call was checked. Nothing was done. Make the call again; the user may be asked again.');
  }
  return { project, agentId: agent.id, agentName: agent.name };
}

// ── Confirm tokens ──────────────────────────────────────────────────────
//
// A preview issues a random token, kept here for the calling agent only. It
// is bound to a digest of what the preview showed (the part's revision and
// content, or the template's saved setup, settings and updatedAt, plus the
// edit and the agents chosen), expires after ten minutes, and is used up by
// the first call that presents it. A commit recomputes the digest from the
// current state: anything changed since the preview refuses it.

export const CONFIRM_TTL_MS = 10 * 60_000;
/** Tokens kept per caller; the oldest goes first past this. */
const MAX_TOKENS_PER_CALLER = 50;

const issuedTokens = new Map<string, Map<string, { digest: string; expiresAt: number }>>();

function digestOf(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function issueConfirm(callerId: string, digest: string): string {
  const now = Date.now();
  const mine = issuedTokens.get(callerId) ?? new Map<string, { digest: string; expiresAt: number }>();
  for (const [t, v] of mine) if (v.expiresAt <= now) mine.delete(t);
  while (mine.size >= MAX_TOKENS_PER_CALLER) mine.delete(mine.keys().next().value as string);
  const token = randomBytes(16).toString('hex');
  mine.set(token, { digest, expiresAt: now + CONFIRM_TTL_MS });
  issuedTokens.set(callerId, mine);
  return token;
}

/** Use up a token. Throws ArgError unless it was issued to this caller, is unexpired, and matches what is there now. */
function redeemConfirm(callerId: string, token: string, digest: string, consume = true): void {
  const mine = issuedTokens.get(callerId);
  const entry = mine?.get(token);
  if (!entry) throw new ArgError('That confirm token wasn\'t issued to you, or was already used. Call again without confirm for a new preview.');
  if (consume) mine!.delete(token);
  if (entry.expiresAt <= Date.now()) throw new ArgError('That confirm token expired (previews last 10 minutes, including time waiting for Needs you). Call again without confirm for a new preview; any required approval must be requested again.');
  if (entry.digest !== digest) throw new ArgError('stale: it changed since the preview, or the arguments differ from it. Call again without confirm for a new preview.');
}

/** Tests only. */
export function _resetConfirmTokensForTesting(): void {
  issuedTokens.clear();
}

/** Run service writes under the calling Dispatcher's catalog write grant, and nothing else (#2900). */
function asDispatcher<T>(callerId: string, fn: () => Promise<T>): Promise<T> {
  return withDispatcherCatalogWrites(callerId, fn);
}

type Handler = (callerId: string, args: Record<string, unknown>) => Promise<McpToolResult>;

/**
 * Builder reads an orchestrator also gets (#3001): the templates and parts start_helper can
 * name when the person lets orchestrators choose helper templates. Every other builder tool
 * is the Dispatcher's.
 */
const ORCHESTRATOR_READS = new Set(['list_agent_templates', 'list_agent_parts']);

/**
 * An orchestrator's read of the library (#3001): only while the person lets orchestrators
 * choose helper templates, which is what it is for, and showing only the agents in its own
 * project unless cross-project helpers is on. The Dispatcher sees everything.
 */
async function orchestratorScope(callerId: string): Promise<((projectPath: string) => boolean) | null> {
  if (isDispatcherAgent(callerId)) return null;
  if (!(await managedAgents().helperTemplateChoice())) {
    throw new ArgError('Orchestrators read the part library and templates only when the person lets them choose helper templates, on the Helpers page in Settings. start_helper uses the default helper template.');
  }
  if (isCrossProjectEnabled(callerId)) return null;
  const own = agentRegistry.get(callerId)?.projectPath;
  return (projectPath) => !!own && projectPath === own;
}

function tool(name: string, grant: ToolGrant, description: string, properties: Record<string, unknown>, required: string[], handler: Handler): void {
  registerGlobalTool(name, { description, inputSchema: { type: 'object', properties, required } }, async (callerId, args) => {
    try {
      // Writes run under asDispatcher, which attributes them to the calling Dispatcher (#2900).
      return await handler(callerId, args);
    } catch (err) {
      // telemetry-exempt: the error reaches the Dispatcher as the tool result
      if (err instanceof ArgError || err instanceof IsolationReviewRefused) return errorResult(err.message);
      if (err instanceof ImportAgentReceiptError) return jsonResult({
        status: 'partial', reason: err.reason, message: err.message, importId: err.importId, projectId: err.projectId,
        id: err.config.id, name: err.config.name, agentCreated: true, agentStarted: false, connectedToDispatcher: 'not_confirmed',
      }, true);
      if (err instanceof ImportError) return jsonResult({ status: 'refused', reason: err.reason, message: err.message }, true);
      if (err instanceof ManagedPartCreationError) return jsonResult({ status: 'partial', receipt: err.receipt, message: err.message, assigned: false, providerLoaded: 'not_confirmed' }, true);
      if (name === 'create_managed_agent' && args.importId !== undefined) {
        const reason = err instanceof ManagedError ? err.code : 'operation_failed';
        appLog('core:mcp', 'warn', 'Imported-agent choices could not be validated', { meta: { callerId, reason } });
        return jsonResult({
          status: 'refused', operation: 'agent_choices', reason,
          message: 'The separate imported-agent choices could not be validated. Check import status and template, CLI/model availability and access outside agent messages. Existing project/agent files are preserved; no creation or start is silently retried.',
        }, true);
      }
      if (err instanceof ManagedError) return errorResult(`${err.code}: ${err.message}`);
      appLog('core:mcp', 'warn', `${name} failed`, { meta: { callerId, error: err instanceof Error ? err.message : String(err) } });
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }, { group: ORCHESTRATOR_READS.has(name) ? ['dispatcher', 'orchestration'] : 'dispatcher', grant });
}

// This operation owns resolution: its project-scoped target must be identical
// for permissions, approval and mutation, even when a name resembles a foreign id.
const SETUP_GRANT: ToolGrantDeclaration = { actions: ['agent.grant', 'agent.configure'], target: 'agent_arg' };

const PUSH_AGENT_GRANT: ToolGrantDeclaration = { actions: ['template.push', 'agent.configure'], target: 'agent_arg' };
const PUSH_LIBRARY_GRANT: ToolGrantDeclaration = { actions: ['template.write'], target: 'library' };
const PUSH_GRANTS = [PUSH_LIBRARY_GRANT, PUSH_AGENT_GRANT] as const;
type PinnedWriteTarget = { project: Project; config: DurableAgentConfig };

/** Check the resulting consumer, rather than the template's potentially lower Access. */
function checkConsumerExecutionPolicy(callerId: string, agent: DurableAgentConfig, settings: ManagedTemplateSettings, projectPath: string): void {
  // The level this write itself sets, which a retry can do when the edit leaves Access alone (D126).
  const above = accessCeilingRefusal(callerId, settings.access, `push settings for ${agent.name}`);
  if (above) throw new ArgError(above);
  if (settings.sandbox === undefined && settings.approvalPolicy === undefined) return;
  validateStoredExecutionPolicy(agent);
  const after = { ...agent, ...(settings.access && { access: settings.access }) };
  const level = isAccessLevel(after.access) ? after.access : agentAccess(after, projectPath);
  const required = requiredTemplateConsumerPolicy(agent, settings, level);
  const refused = accessCeilingRefusal(callerId, required, `push resulting execution settings for ${agent.name}`);
  if (refused) throw new ArgError(refused);
}

/** Ask the user first when the grants say so: what they approved, if it was needed, or what to tell the agent instead of running. */
async function allowedOrAsked(
  callerId: string, tool: string, args: Record<string, unknown>, grants: ToolGrant, targets: ArgTargets, context: string,
): Promise<{ asked?: McpToolResult; approval?: ConsumedCallApproval }> {
  const check = checkToolGrant(callerId, grants, args, undefined, targets);
  if (check.ok !== false) return {};
  if (check.reason !== 'ask_first') return { asked: errorResult(check.message) };
  const outcome = await askFirst(callerId, tool, args, check.asks, context);
  return outcome.kind === 'asked' ? { asked: errorResult(outcome.text) } : { approval: outcome.approval };
}

/** Right before a write: a fresh refusal beats any approval, and only what the user approved covers Ask first. */
function assertStillAllowed(fresh: GrantCheck, approval: ConsumedCallApproval | undefined, context: string): void {
  if (fresh.ok === false && (fresh.reason !== 'ask_first' || !approval || !approvalCovers(approval, context, fresh.asks))) throw new ArgError(fresh.message);
}

/** Runs `work`, which reads projects, and returns the registry generation it saw. Throws when that changed meanwhile. */
async function inOneProjectGeneration(work: () => Promise<void>): Promise<number> {
  const before = projectStore.projectRegistryMutationState();
  if (before.pending) throw new ArgError('The project registry is changing. Try again.');
  await work();
  const after = projectStore.projectRegistryMutationState();
  if (after.pending || after.generation !== before.generation) throw new ArgError('The project changed during authorization. Try again.');
  return after.generation;
}

/** Exact per-consumer approval, retained through each service write. A preview token is never approval. */
async function authorizePushWrites(
  callerId: string, args: Record<string, unknown>, pinned: PinnedWriteTarget[],
  resolveFresh: () => Promise<PinnedWriteTarget[]>,
  settingsFor: Map<string, ManagedTemplateSettings>,
  disablingTargets: ReadonlySet<string>,
  disablesTemplate: boolean,
): Promise<{ asked: McpToolResult } | { checkTemplateWrite: () => void; guard: (projectPath: string, agentId: string, settings?: ManagedTemplateSettings) => agentConfig.ManagedSetupCommitPrecondition }> {
  const targetMap = async (rows: PinnedWriteTarget[]): Promise<ArgTargets> => new Map([
    [PUSH_AGENT_GRANT, await Promise.all(rows.map((row) => resolvedAgentGrantTarget(callerId, row.config, row.project.path)))],
  ]);
  let targets = await targetMap(pinned);
  const force = disablesTemplate || disablingTargets.size > 0;
  const optOutRows = pinned.filter((row) => disablingTargets.has(JSON.stringify([row.project.path, row.config.id])));
  const reviewed = force ? {
    ...args,
    settings: { ...(args.settings as ManagedTemplateSettings | undefined), isolateMcps: false },
    isolationOptOutAgents: optOutRows.map((row) => ({ name: row.config.name, id: row.config.id, project: row.project.name })),
  } : args;
  const choices = force ? { reviewed, records: optOutRows.map((row) => [row.project.id, row.config.id, row.config.createdAt]) } : reviewed;
  const contextFor = () => grantApprovalContext(callerId, 'push_agent_template', choices, PUSH_GRANTS, targets);
  const version = callApprovalVersion(callerId);
  const allowed = await reviewIsolationChange(callerId, 'push_agent_template', reviewed, contextFor(),
    checkToolGrant(callerId, PUSH_GRANTS, args, undefined, targets), force ? { action: 'template.push', where: 'the reviewed managed template and consumers' } : undefined);
  if ('asked' in allowed) return { asked: errorResult(allowed.asked) };
  const checkTemplateWrite = () => {
    const check = checkToolGrant(callerId, PUSH_LIBRARY_GRANT, args);
    if (force) allowed.assertAllowed(check, contextFor());
    else {
      if (callApprovalVersion(callerId) !== version) throw new ArgError('Permissions changed after authorization. Request approval again.');
      assertStillAllowed(check, allowed.approval, contextFor());
    }
  };
  return { checkTemplateWrite, guard: (projectPath, agentId, settings = {}) => {
    const original = pinned.find((row) => row.project.path === projectPath && row.config.id === agentId);
    if (!original) throw new ArgError('The template consumer was not authorized.');
    let prepared = original;
    let generation = -1;
    const needsConnection = Object.keys(settings).length > 0;
    return {
      prepare: async () => {
        generation = await inOneProjectGeneration(async () => {
          const current = await resolveFresh();
          if (current.length !== pinned.length || current.some((row, i) => row.config.id !== pinned[i].config.id || row.project.path !== pinned[i].project.path)) {
            throw new ArgError('A template consumer changed after authorization. Request approval again.');
          }
          for (const row of current) checkConsumerExecutionPolicy(callerId, row.config, settingsFor.get(JSON.stringify([row.project.path, row.config.id])) ?? {}, row.project.path);
          prepared = current.find((row) => row.project.path === projectPath && row.config.id === agentId)!;
          targets = await targetMap(current);
        });
      },
      check: (agent) => {
        const registry = projectStore.projectRegistryMutationState();
        const rows = targets.get(PUSH_AGENT_GRANT);
        const target = rows?.find((row) => row.agentId === agentId && row.projectPath === projectPath);
        if (!target || rows?.length !== pinned.length || agent.id !== original.config.id || agent.createdAt !== original.config.createdAt || isDisposedAgent(agent)
          || agent.name !== original.config.name || agent.managed?.templateId !== original.config.managed?.templateId
          || JSON.stringify(agent.orchestration) !== JSON.stringify(prepared.config.orchestration)
          || registry.pending || registry.generation !== generation) {
          throw new ArgError('The template consumer or permissions changed after authorization. Request approval again.');
        }
        if (needsConnection && !target.relations?.includes('connected')) {
          throw new ArgError('Template settings, including model and provider, require an existing connection. No settings were applied.');
        }
        if (settings.isolateMcps === false && effectiveIsolateMcps(agent) && !disablingTargets.has(JSON.stringify([projectPath, agentId]))) {
          throw new ArgError('Turning off Isolate MCPs for this consumer needs fresh human approval. Preview the push again.');
        }
        checkConsumerExecutionPolicy(callerId, agent, settings, projectPath);
        allowed.assertAllowed(checkToolGrant(callerId, PUSH_GRANTS, args, undefined, targets), contextFor());
      },
    };
  } };
}

const DELETE_GRANT: ToolGrant = { actions: ['agent.dispose'], target: 'agent_arg', from: { args: ['agent'], project: 'project' } };
const CREATE_GRANTS: readonly ToolGrantDeclaration[] = [
  { actions: ['agent.create'], target: 'project_arg', from: { args: ['project'] } },
  { actions: ['agent.grant'], target: 'project_arg', ifArgs: ['settings', 'templateId'], from: { args: ['project'] } },
  { actions: ['connection.bootstrap'], target: 'created_by_me', ifTrue: ['connectToDispatcher'] },
];
const IMPORT_GRANTS: readonly ToolGrantDeclaration[] = [
  { actions: ['agent.read'], target: 'agent_arg', from: { args: ['agent'], project: 'project' } },
  { actions: ['agent.read'], target: 'project_arg', ifArgs: ['source'], from: { args: ['project'] } },
  { actions: ['library.read', 'library.write'], target: 'library' },
];
const DISCOVER_GRANTS: readonly ToolGrantDeclaration[] = [IMPORT_GRANTS[0], IMPORT_GRANTS[1]];
const READ_AGENT_GRANT: ToolGrantDeclaration = { actions: ['agent.read'], target: 'agent_arg', from: { args: ['agent'], project: 'project' } };
const FORK_GRANTS: readonly ToolGrantDeclaration[] = [
  { actions: ['library.write'], target: 'library' },
  { actions: ['agent.grant'], target: 'agent_arg', ifArgs: ['agent'], from: { args: ['agent'], project: 'project' } },
];
/** A switch to managed makes parts for the agent and gives it a setup. */
const CONVERT_GRANTS: readonly ToolGrantDeclaration[] = [
  { actions: ['agent.grant'], target: 'agent_arg', from: { args: ['agent'], project: 'project' } },
  { actions: ['library.write'], target: 'library' },
];
const RESTART_GRANTS: readonly ToolGrantDeclaration[] = [
  { actions: ['agent.restart'], target: 'agent_arg', from: { args: ['agent'], project: 'project' } },
  { actions: ['agent.sleep'], target: 'agent_arg', ifTrue: ['now'], from: { args: ['agent'], project: 'project' } },
];
const HELPER_CHOICES = ['dispose', 'keep'] as const;
const WORKTREE_CHOICES = ['delete', 'keep'] as const;

/** The line above a delete_agent call's arguments in Needs you: the agent and what happens to its helpers and worktree. */
export function describeDeleteCall(args: Record<string, unknown>): string {
  const agent = typeof args.agent === 'string' ? args.agent : 'an agent';
  const project = typeof args.project === 'string' ? ` in ${args.project}` : '';
  const force = args.force === true;
  const worktree = args.worktree === 'keep'
    ? 'Its files stay on disk.'
    : `Its worktree and branch are removed${force ? ', even with uncommitted or unpushed work' : ', unless it has uncommitted or unpushed work'}.`;
  const helpers = args.helpers === 'dispose'
    ? `Its helpers, and theirs, are disposed with their worktrees and branches${force ? ', even with uncommitted or unpushed work' : ', unless any has uncommitted or unpushed work'}.`
    : args.helpers === 'keep' ? 'Its helpers stay as ordinary agents.' : 'If it has helpers, nothing is deleted.';
  const stop = args.worktree === 'keep'
    ? 'It is stopped if it is running. Quick agents keep running.'
    : 'It is stopped if it is running, and so are quick agents running in its worktree.';
  return `Delete ${agent}${project}. ${stop} ${worktree} ${helpers}`;
}

function deletedFacts(name: string, worktree: string, result: AgentDeleteResult): Record<string, unknown> {
  return {
    status: 'deleted',
    agent: name,
    worktree: worktree === 'keep' || result.folderKept ? 'kept on disk' : 'removed',
    ...(result.helpers && { helpers: {
      message: result.helpers.message, ids: result.helpers.helperIds ?? [],
      ...(result.helpers.folderNotes && { folderNotes: result.helpers.folderNotes }),
    } }),
    ...(result.stoppedQuickAgents && { stoppedQuickAgents: result.stoppedQuickAgents }),
    message: result.message,
  };
}

/** A refusal with what stopped it, for the caller to act on or take to the user. */
function refusalFacts(name: string, result: AgentDeleteResult): Record<string, unknown> {
  const facts: Record<string, unknown> = { status: 'refused', agent: name, message: result.message };
  if (result.needsHelperChoice) {
    facts.helpers = result.needsHelperChoice.helpers;
    facts.next = 'Call again with helpers: dispose or keep.';
  }
  if (result.helpers) {
    if (result.helpers.blocked?.length) {
      facts.blockedHelpers = result.helpers.blocked.map((b) => ({ id: b.agentId, name: b.name, ...b.checks }));
      facts.next = result.helpers.blocked.some((b) => b.checks.error)
        ? 'A helper couldn\'t be checked, which force doesn\'t override. Ask the user, or keep the helpers.'
        : 'Ask the user, save the helpers\' work, keep the helpers, or call again with force: true.';
    }
    if (result.helpers.failed?.length) {
      facts.disposedHelpers = result.helpers.helperIds ?? [];
      facts.failedHelpers = result.helpers.failed;
    }
    // Also when the helpers went and the agent itself then didn't.
    if (result.helpers.folderNotes) facts.helperFolderNotes = result.helpers.folderNotes;
  }
  if (result.worktree) {
    const w = result.worktree;
    facts.worktree = {
      branch: w.branch,
      uncommittedFiles: w.uncommittedFiles.length,
      unpushedCommits: w.unpushedCommits.length,
      ...(w.unfinished && { unfinishedGitOperation: w.unfinished }),
      ...(w.nested && { nestedWorktrees: w.nested }),
      ...(w.checkError && { checkError: w.checkError }),
    };
    facts.next = w.checkError
      ? 'Its worktree couldn\'t be checked, which force doesn\'t override. Call again with worktree: keep to leave its files on disk, or ask the user.'
      : 'Ask the user, call again with worktree: keep to leave its files on disk, or with force: true to lose the work.';
  }
  return facts;
}

const S = { type: 'string' } as const;
const IDS = { type: 'array', items: { type: 'string' } } as const;
const OBJ = { type: 'object' } as const;
const PLUGIN_SELECTIONS = {
  type: 'array',
  description: 'Ordered managed plugin selections: each item has id, enabled (boolean), and excludedConstituents (array of constituent keys). Omit to preserve existing plugin selections; default when creating is empty.',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Managed plugin catalog id.' },
      enabled: { type: 'boolean', description: 'Whether the plugin is active through the canonical projection plan.' },
      excludedConstituents: { type: 'array', items: { type: 'string' }, description: 'Explicit constituent keys to exclude (required for inert scoped rules, hooks, and bundled MCPs before enabling).' },
    },
    required: ['id', 'enabled', 'excludedConstituents'],
  },
} as const;
const PROJECT = { type: 'string', description: 'Project name or path, from list_projects. Use the full path when more than one project matches.' } as const;
const AGENT = { type: 'string', description: 'Agent id or name, from list_agents.' } as const;

function pluginSelectionsArg(args: Record<string, unknown>, fallback?: ManagedPluginSelection[]): ManagedPluginSelection[] | undefined {
  if (args.plugins === undefined) return fallback ? fallback.map((p) => ({ ...p, excludedConstituents: [...p.excludedConstituents] })) : undefined;
  try {
    return managedPluginSelections(args.plugins);
  } catch {
    // telemetry-exempt: structural argument validation error returned to caller
    throw new ArgError('plugins must be an array of { id, enabled, excludedConstituents } plugin selections.');
  }
}

export function registerManagedTools(): void {
  registerDeleteAgentsTool();
  const svc = () => managedAgents();

  tool('list_agent_parts', { actions: ['library.read'], target: 'library' },
    'List the agent part library: instruction blocks, skills or MCP servers. Each part says whether it is built in, a short preview, and which agents and templates use it. Parts are used by reference: an edit reaches every agent using it at its next start. Retired built-ins are left out; agents that use one still get it, and get_agent_part reads it. source "builtin" or "custom" lists only those, as the library\'s source filter does.',
    { kind: { ...S, description: 'block, skill, mcp, rule, hook or plugin' }, source: { ...S, description: 'Optional: builtin or custom. Leave out for both.' } }, ['kind'],
    async (callerId, args) => {
      const selectedKind = requireString(args, 'kind');
      const kind = selectedKind === 'rule' || selectedKind === 'hook' || selectedKind === 'plugin' ? selectedKind : kindArg(args);
      const source = optionalString(args, 'source');
      if (source !== undefined && source !== 'builtin' && source !== 'custom') throw new ArgError('source must be builtin or custom');
      const inScope = await orchestratorScope(callerId);
      const parts = (await (kind === 'rule' || kind === 'hook' || kind === 'plugin' ? svc().listInertParts(kind) : svc().listParts(kind))).filter(isListed)
        .map((p) => (inScope ? { ...p, usedBy: p.usedBy.filter((u) => inScope(u.projectPath)) } : p));
      return jsonResult(source === undefined ? parts : parts.filter((p) => p.builtin === (source === 'builtin')));
    });

  tool('get_agent_part', { actions: ['library.read'], target: 'library' }, 'Read one agent part and revision. Inert plugin constituents return safe projections only; script bodies and environment values are never included.',
    { id: S }, ['id'],
    async (_c, args) => {
      const id = requireString(args, 'id');
      return jsonResult(await svc().getInertPart?.(id) ?? await svc().getPart(id));
    });

  tool('discover_agent_assets', DISCOVER_GRANTS,
    'With includePlugins: true, also discover inert Claude Code, Antigravity native v1 and Clubhouse bundles across formats. source registered-project selects its registered project anchor and requires project read authority; agent is still the authorization context. No path arguments. Discover skill folders and local MCP definitions in a registered agent\'s effective-provider folder, without executing anything or changing files. Plain agents remain plain. Only this agent folder is inspected, not global/inherited configuration. Discovered does not mean configured, desired, running or provider-confirmed loaded. Use import_agent_asset to preview a complete bundle.',
    { project: PROJECT, agent: AGENT, includePlugins: { type: 'boolean', description: 'Include inert managed plugins. Defaults to false.' }, source: { type: 'string', enum: ['registered-project'] } }, ['project', 'agent'],
    async (callerId, args) => {
      if (args.includePlugins !== undefined && typeof args.includePlugins !== 'boolean') throw new ArgError('includePlugins must be boolean.');
      if (args.source !== undefined && (args.source !== 'registered-project' || args.includePlugins !== true)) throw new ArgError('Registered-project discovery requires includePlugins: true.');
      const t = await resolveAgent(callerId, 'discover_agent_assets', DISCOVER_GRANTS, args);
      const agent = await agentConfig.getDurableConfig(t.project.path, t.agentId);
      if (!agent?.worktreePath) throw new ArgError('This agent has no own source folder. Import accepts only a registered agent folder, never an arbitrary path.');
      const provider = await resolveOrchestrator(t.project.path, agent.orchestrator);
      return jsonResult({ agentId: t.agentId, provider: provider.id, ...await discoverManagedAssets({ root: args.source === 'registered-project' ? t.project.path : agent.worktreePath, conventions: provider.conventions, registeredProject: args.source === 'registered-project',
        ...(args.includePlugins === true && { plugins: { root: args.source === 'registered-project' ? t.project.path : agent.worktreePath, sourceKey: t.project.id, projectId: t.project.id } }) }, { includePlugins: args.includePlugins === true }) });
    });

  tool('import_agent_asset', IMPORT_GRANTS,
    'Preview, then explicitly confirm importing one discovered asset into the shared part library. project/agent name the source, not a target to change. candidateId comes from discover_agent_assets. mode copy requires name and makes an independent bundle; reuse requires an exactly matching partId; reimport requires an explicit plugin partId and reviews complete per-consumer compatibility impact before updating the shared immutable snapshot. No assignment, conversion, restart or probe. Supporting/binary files and executable flags are kept; links, unsafe paths, credentials and unsupported fields refuse the whole import. Preview returns no content or source paths. Confirm with identical arguments and the single-use token; source/library changes require a new preview.',
    { project: PROJECT, agent: AGENT, candidateId: S, mode: { type: 'string', enum: ['copy', 'reuse', 'reimport'] }, partId: S, name: S, confirm: S, includePlugins: { type: 'boolean', description: 'Include inert managed plugins. Defaults to false.' }, source: { type: 'string', enum: ['registered-project'] } },
    ['project', 'agent', 'candidateId', 'mode'],
    async (callerId, args) => {
      if (args.includePlugins !== undefined && typeof args.includePlugins !== 'boolean') throw new ArgError('includePlugins must be boolean.');
      if (args.source !== undefined && (args.source !== 'registered-project' || args.includePlugins !== true)) throw new ArgError('Registered-project imports require includePlugins: true.');
      const t = await resolveAgent(callerId, 'import_agent_asset', IMPORT_GRANTS, args);
      let projectChanged = false;
      const releaseProject = projectStore.onProjectsChanged(() => { projectChanged = true; });
      try {
        const agent = await agentConfig.getDurableConfig(t.project.path, t.agentId);
        if (!agent?.worktreePath) throw new ArgError('The source agent has no own folder.');
        const provider = await resolveOrchestrator(t.project.path, agent.orchestrator);
        const mode = requireString(args, 'mode');
        if (mode !== 'copy' && mode !== 'reuse' && mode !== 'reimport') throw new ArgError('mode must be copy or reuse.');
        const request: ManagedAssetImportRequest = { candidateId: requireString(args, 'candidateId'), mode,
          partId: optionalString(args, 'partId'), name: optionalString(args, 'name') };
        const source = { root: args.source === 'registered-project' ? t.project.path : agent.worktreePath, conventions: provider.conventions, registeredProject: args.source === 'registered-project',
          ...(args.includePlugins === true && { plugins: { root: args.source === 'registered-project' ? t.project.path : agent.worktreePath, sourceKey: t.project.id, projectId: t.project.id } }) };
        const sourceOrchestrator = agent.orchestrator;
        const plan = await prepareManagedAssetImport(svc(), source, request, t.project.id, callerId);
        const digest = digestOf('import_agent_asset', t.project.id, t.agentId, provider.id, plan.fingerprint, canonicalHash({ ...args, confirm: undefined }));
        const confirm = optionalString(args, 'confirm');
        if (!confirm) return jsonResult({ status: 'needs_confirmation', confirm: issueConfirm(callerId, digest), ...plan.preview });
        redeemConfirm(callerId, confirm, digest);
        const part = await withAgentActivity<ManagedPartSummary | InertManagedPartSummary>(t.agentId, () => asDispatcher<ManagedPartSummary | InertManagedPartSummary>(callerId, () => plan.commit(ACTOR, async (assertSnapshot) => {
          const stableArgs = { ...args, project: t.project.path, agent: t.agentId };
          const targets = await resolveArgTargets(callerId, IMPORT_GRANTS, stableArgs);
          await assertSnapshot();
          const current = await resolveAgent(callerId, 'import_agent_asset', IMPORT_GRANTS, args, stableArgs);
          const currentAgent = await agentConfig.getDurableConfig(current.project.path, current.agentId);
          const currentProvider = await resolveOrchestrator(current.project.path, currentAgent?.orchestrator);
          return () => {
            if (projectChanged || current.project.id !== t.project.id || (args.source === 'registered-project' ? current.project.path !== source.root : currentAgent?.worktreePath !== source.root) || currentAgent?.orchestrator !== sourceOrchestrator
              || currentProvider.id !== provider.id || digestOf(currentProvider.conventions) !== digestOf(source.conventions)) {
              throw new ManagedError('stale', 'The registered project, source folder or provider changed before import committed. Preview again; nothing was imported.');
            }
            if (!targets.get(IMPORT_GRANTS[0])?.length) throw new ManagedError('not_permitted', 'The source authorization target is no longer available. Preview again; nothing was imported.');
            const check = checkToolGrant(callerId, IMPORT_GRANTS, stableArgs, undefined, targets);
            const context = grantApprovalContext(callerId, 'import_agent_asset', args, IMPORT_GRANTS, targets);
            if (!callGrantIsApproved(callerId, 'import_agent_asset', args, check, context)) {
              throw new ManagedError('not_permitted', 'Import authorization changed before the library write. Nothing was imported; request permission and preview again.');
            }
          };
        })));
        return jsonResult({ status: mode === 'copy' ? 'imported' : mode === 'reimport' ? 'updated' : 'reused', part, assigned: false, providerLoaded: 'not_confirmed' });
      } finally { releaseProject(); }
    });

  tool('create_agent_part', { actions: ['library.write'], target: 'library' },
    'Create a custom agent part in the library. It is not added to any agent; use set_agent_setup for that. content: block {content}, skill {skillName, files: [{path, content, encoding?, executable?}]}, mcp {serverKey, transport: stdio|http|sse, command?, args?, url?, envVars?: names only}. Never put secret values in parts.',
    { kind: S, name: S, description: S, content: OBJ }, ['kind', 'name', 'content'],
    async (callerId, args) => {
      const kind = kindArg(args);
      const content = contentArg(args, kind);
      if (!content || content.kind !== kind) throw new ArgError('content must match kind');
      const input = { name: requireString(args, 'name'), description: optionalString(args, 'description'), content, actor: ACTOR };
      return jsonResult(await asDispatcher(callerId, () => svc().createPart(input)));
    });

  tool('update_agent_part', { actions: ['library.write'], target: 'library' },
    'Edit or rename a custom part for every agent that uses it. Built-ins are read-only: fork them. A rename needs expectedName and a description edit needs expectedDescription: the name and description you read with get_agent_part, since neither changes the revision. When more than one agent uses it, the first call returns the agents and templates it reaches and a confirm token; call again with the same arguments and confirm to save. A token is yours only, works once, and expires after 10 minutes. Running agents keep their current setup until restarted.',
    { id: S, expectedRevision: { type: 'number' }, expectedName: S, expectedDescription: S, name: S, description: S, content: OBJ, confirm: S }, ['id', 'expectedRevision'],
    async (callerId, args) => {
      const id = requireString(args, 'id');
      const expectedRevision = numberArg(args, 'expectedRevision');
      const content = contentArg(args);
      const name = optionalString(args, 'name');
      const description = optionalString(args, 'description');
      // The same rule as the editor: a rename or description edit says what it read (D92).
      const expectedName = typeof args.expectedName === 'string' ? args.expectedName : undefined;
      const expectedDescription = typeof args.expectedDescription === 'string' ? args.expectedDescription : undefined;
      if (name !== undefined && expectedName === undefined) throw new ArgError('A rename needs expectedName: the name you read with get_agent_part.');
      if (description !== undefined && expectedDescription === undefined) throw new ArgError('A description edit needs expectedDescription: the description you read with get_agent_part (empty for none).');
      const part = await svc().getPart(id);
      if (part.builtin) throw new ManagedError('builtin_read_only', 'Built-in parts can\'t be edited. Fork it with fork_agent_part instead.');
      // Never saved over a newer version: say what is there now, so the caller can read it and decide.
      if (part.revision !== expectedRevision
        || (expectedName !== undefined && expectedName.trim() !== part.name)
        || (expectedDescription !== undefined && expectedDescription.trim() !== part.description)) {
        throw new ManagedError('stale', staleText(part));
      }
      // The name and description are in the digest too, so a rename between preview and confirm refuses the token.
      const digest = digestOf('update_agent_part', id, part.revision, part.name, part.description, part.content, expectedRevision, content ?? null, name ?? null, description ?? null,
        part.usedBy.map((c) => c.agentId).sort(), part.templates.map((t) => t.id).sort());
      const given = optionalString(args, 'confirm');
      if (given) redeemConfirm(callerId, given, digest);
      // The UI's rule (needsImpactDialog, D93): agents and templates together, so a template's future agents count (#3100).
      else if (part.usedBy.length + part.templates.length > 1) {
        return jsonResult({ status: 'needs_confirmation', confirm: issueConfirm(callerId, digest),
          reaches: part.usedBy.map((c) => ({ agent: c.agentName, project: c.projectName, running: c.running })),
          templates: part.templates.map((t) => t.name),
          note: 'Call again with the same arguments and this confirm token to save. Each agent gets the change at its next start; running ones keep their setup until restarted. Agents made from these templates later get it too.' });
      }
      return jsonResult(await asDispatcher(callerId, () => svc().updatePart({ id, expectedRevision, expectedName, expectedDescription, name, description, content, actor: ACTOR })));
    });

  tool('fork_agent_part', FORK_GRANTS,
    'Make a custom copy of a part in the library (forking a built-in is how to change one). With project and agent, that agent switches to the copy and the others keep the original.',
    { id: S, project: PROJECT, agent: AGENT, name: S }, ['id'],
    async (callerId, args) => {
      const id = requireString(args, 'id');
      const target = args.agent !== undefined ? await resolveAgent(callerId, 'fork_agent_part', FORK_GRANTS, args) : null;
      const input = { id, ...(target && { agent: { projectPath: target.project.path, agentId: target.agentId } }), name: optionalString(args, 'name'), actor: ACTOR };
      return jsonResult(await asDispatcher(callerId, () => svc().forkPart(input)));
    });

  tool('delete_agent_part', { actions: ['library.write'], target: 'library' },
    'Delete a custom part. mode "copy" gives each agent that uses it its own copy; "remove" takes it out of those agents. Templates drop it either way. When agents or templates use it, the first call returns them and a confirm token; call again with the same arguments and confirm to delete.',
    { id: S, expectedRevision: { type: 'number' }, mode: { ...S, description: 'copy or remove' }, confirm: S }, ['id', 'expectedRevision', 'mode'],
    async (callerId, args) => {
      const id = requireString(args, 'id');
      const expectedRevision = numberArg(args, 'expectedRevision');
      const mode = requireString(args, 'mode');
      if (mode !== 'copy' && mode !== 'remove') throw new ArgError('mode must be copy or remove');
      const part = await svc().getPart(id);
      if (part.builtin) throw new ManagedError('builtin_read_only', 'Built-in parts can\'t be deleted.');
      if (part.revision !== expectedRevision) throw new ManagedError('stale', staleText(part));
      const digest = digestOf('delete_agent_part', id, part.revision, part.content, expectedRevision, mode,
        part.usedBy.map((c) => c.agentId).sort(), part.templates.map((t) => t.id).sort());
      const given = optionalString(args, 'confirm');
      if (given) redeemConfirm(callerId, given, digest);
      else if (part.usedBy.length > 0 || part.templates.length > 0) {
        return jsonResult({ status: 'needs_confirmation', confirm: issueConfirm(callerId, digest),
          reaches: part.usedBy.map((c) => ({ agent: c.agentName, project: c.projectName, running: c.running })),
          templates: part.templates.map((t) => t.name),
          note: `${mode === 'copy' ? 'Each agent gets its own copy of the part.' : 'The part is taken out of each agent.'} The templates drop it. Call again with the same arguments and this confirm token to delete.` });
      }
      await asDispatcher(callerId, () => svc().deletePart({ id, expectedRevision, mode }));
      return jsonResult({ status: 'deleted' });
    });

  tool('get_agent_setup', READ_AGENT_GRANT,
    'Read what a managed agent is built from (block ids in order, skill ids, MCP ids, its template) and whether a running session is behind its setup.',
    { project: PROJECT, agent: AGENT }, ['project', 'agent'],
    async (callerId, args) => {
      const t = await resolveAgent(callerId, 'get_agent_setup', READ_AGENT_GRANT, args);
      return jsonResult({ setup: await svc().getSetup(t.project.path, t.agentId), status: await statusFor(t.project.path, t.agentId), compatibility: (await activationFor(t.project.path, t.agentId)).compatibility });
    });

  tool('get_agent_activation', READ_AGENT_GRANT,
    'Check whether an agent\'s skills and MCP tools reached its running session. Configured references, desired revisions, recorded materialization, the running launch setup and provider-confirmed loading are separate. A part is confirmed only when the provider\'s own report for the current session names it (Claude chat: skills and MCP tools; Copilot chat: skills); anything else stays not_confirmed, never active. verification.status: verified, partial (some parts the provider never reports), not_confirmed, or blocked with a reason and recovery. waitSeconds (up to 45) re-reads while the provider report is still pending. File writes, session creation and MCP handshakes are never proof; runs no prompt or paid probe. Includes the latest restart receipt: a pending/failed restart is not success and must not be blindly retried.',
    { project: PROJECT, agent: AGENT, waitSeconds: { type: 'number', description: 'Wait up to this many seconds (max 45) for the provider to report the current session. Default 0.' } }, ['project', 'agent'],
    async (callerId, args) => {
      const t = await resolveAgent(callerId, 'get_agent_activation', READ_AGENT_GRANT, args);
      const wait = args.waitSeconds ?? 0;
      if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0) throw new ArgError('waitSeconds must be a number, 0 or more.');
      const deadline = Date.now() + Math.min(wait, ACTIVATION_WAIT_MAX_S) * 1000;
      let attempts = 0;
      for (;;) {
        const result = await activationFor(t.project.path, t.agentId);
        attempts += result.verification.attempts;
        // Only a pending provider report can change by waiting; a block needs a fix, not another read.
        if (result.verification.reason !== 'awaiting_provider_report' || Date.now() >= deadline) {
          return jsonResult({ ...result, verification: { ...result.verification, attempts } });
        }
        await new Promise((resolve) => setTimeout(resolve, ACTIVATION_POLL_MS));
      }
    });

  tool('set_agent_setup', { ...SETUP_GRANT, askHandledByTool: true },
    'Replace a managed agent\'s parts: blocks in the order it reads them, skills, MCP servers, and optional ordered managed plugin selections. The Clubhouse MCP part always stays in the setup. Omitting plugins preserves saved plugin selections. Setup edits on unconnected agents ask first by default. This tool does not change model, CLI or context. Applies at its next start; use restart_agent for a running one.',
    { project: PROJECT, agent: AGENT, blocks: IDS, skills: IDS, mcps: IDS, plugins: PLUGIN_SELECTIONS, ...REMOTE_MANAGEMENT_PROPERTIES }, ['project', 'agent', 'blocks', 'skills', 'mcps'],
    async (callerId, args) => {
      if (Object.keys(args).some((key) => !['project', 'agent', 'blocks', 'skills', 'mcps', 'plugins'].includes(key))) {
        throw new ArgError('set_agent_setup changes parts only. Model, CLI and context controls require an existing connection and their separate tools.');
      }
      const resolveTarget = async () => {
        const project = await resolveProject(requireString(args, 'project'));
        const config = oneAgent(await agentConfig.peekDurableConfigs(project.path), requireString(args, 'agent'), project);
        return { project, config: structuredClone(config) };
      };
      const pinned = await resolveTarget();
      const targetMap = async (target: typeof pinned): Promise<ArgTargets> => new Map([
        [SETUP_GRANT, [await resolvedAgentGrantTarget(callerId, target.config, target.project.path)]],
      ]);
      let targets = await targetMap(pinned);
      const context = grantApprovalContext(callerId, 'set_agent_setup', args, SETUP_GRANT, targets);
      const approvalVersion = callApprovalVersion(callerId);
      const allowed = await allowedOrAsked(callerId, 'set_agent_setup', args, SETUP_GRANT, targets, context);
      if (allowed.asked) return allowed.asked;
      let prepared = pinned;
      let projectGeneration = projectStore.projectRegistryMutationState().generation;
      const precondition: agentConfig.ManagedSetupCommitPrecondition = {
        prepare: async () => {
          projectGeneration = await inOneProjectGeneration(async () => {
            prepared = await resolveTarget();
            if (prepared.config.id !== pinned.config.id || prepared.project.path !== pinned.project.path) {
              throw new ArgError('The setup target changed after authorization. Make a new call and request approval again.');
            }
            targets = await targetMap(prepared);
          });
        },
        check: (agent) => {
          const registry = projectStore.projectRegistryMutationState();
          if (agent.id !== pinned.config.id || isDisposedAgent(agent)
            || (args.agent !== pinned.config.id && agent.name !== pinned.config.name)
            || JSON.stringify(agent.orchestration) !== JSON.stringify(prepared.config.orchestration)
            || registry.pending || registry.generation !== projectGeneration
            || callApprovalVersion(callerId) !== approvalVersion
            || grantApprovalContext(callerId, 'set_agent_setup', args, SETUP_GRANT, targets) !== context) {
            throw new ArgError('The setup target or permissions changed after authorization. Request approval again.');
          }
          // Use the SAME declaration object that keys targets. An absent target
          // is never permission to write.
          const checkedTargets = targets.get(SETUP_GRANT);
          if (checkedTargets?.length !== 1 || checkedTargets[0].agentId !== pinned.config.id || checkedTargets[0].projectPath !== pinned.project.path) {
            throw new ArgError('The setup target is unavailable or changed.');
          }
          assertStillAllowed(checkToolGrant(callerId, SETUP_GRANT, args, undefined, targets), allowed.approval, context);
        },
      };
      const current = await svc().getSetup(pinned.project.path, pinned.config.id);
      if (!current) throw new ArgError(`${pinned.config.name} isn't Clubhouse managed.`);
      const plugins = pluginSelectionsArg(args, current.plugins);
      const next = { ...current, ...(plugins !== undefined && { plugins }), blocks: idList(args, 'blocks'), skills: idList(args, 'skills'), mcps: idList(args, 'mcps') };
      const saved = await asDispatcher(callerId, () => svc().saveSetup(pinned.project.path, pinned.config.id, next, { precondition }));
      // Leaving the Clubhouse part out is ignored: saveSetup keeps it, and the result says so.
      return jsonResult(keptClubhousePart(next.mcps, saved));
    });

  tool('switch_agent_to_managed', CONVERT_GRANTS,
    'Switch a plain (unmanaged) agent to Clubhouse managed, keeping what it has: its instructions file becomes a block, and its own skill folders and MCP servers become custom parts for it alone. Its CLI, model, access, conversation and connections stay as they are. The first call previews the parts it would make and a confirm token; show that to the user and ask before calling again with the same arguments and confirm. A token is not user approval. Nothing on disk is deleted. The setup applies at its next start; restart_agent applies it to a running agent.',
    { project: PROJECT, agent: AGENT, confirm: S }, ['project', 'agent'],
    async (callerId, args) => {
      const t = await resolveAgent(callerId, 'switch_agent_to_managed', CONVERT_GRANTS, args);
      const preview = await previewConvert(t.project.path, t.agentId);
      const digest = digestOf('switch_agent_to_managed', t.project.path, t.agentId, preview);
      const given = optionalString(args, 'confirm');
      if (!given) {
        return jsonResult({ status: 'needs_confirmation', confirm: issueConfirm(callerId, digest), agent: t.agentName, ...preview,
          note: 'These parts are made for this agent only. Ask the user, then call again with the same arguments and this confirm token.' });
      }
      redeemConfirm(callerId, given, digest);
      // One switch of an agent at a time: the second finds it managed.
      const setup = await withSwitchLock(t.agentId, () => asDispatcher(callerId, () => convertToManaged(t.project.path, t.agentId, { keep: true })));
      return jsonResult({ status: 'switched', agent: t.agentName, setup: { blocks: setup.blocks, skills: setup.skills, mcps: setup.mcps },
        note: 'It gets this setup at its next start. To give it more parts, use set_agent_setup; restart_agent applies them to a running session.' });
    });

  tool('preview_agent_setup', READ_AGENT_GRANT,
    'The exact result a managed agent gets at its next start: instruction text with each block\'s lines, skills and where they go, MCP servers, canonical plugin projection plan (including inert diagnostics), Antigravity 24,000-byte UTF-8 budget preview, and native executable-input preflight findings.',
    { project: PROJECT, agent: AGENT }, ['project', 'agent'],
    async (callerId, args) => {
      const t = await resolveAgent(callerId, 'preview_agent_setup', READ_AGENT_GRANT, args);
      const agent = await agentConfig.getDurableConfig(t.project.path, t.agentId);
      if (!agent?.managed) throw new ArgError(`${t.agentName} isn't Clubhouse managed.`);
      const provider = await resolveOrchestrator(t.project.path, agent.orchestrator).catch((): undefined => undefined);
      return jsonResult(await previewManagedSetup({ service: svc(), projectPath: t.project.path, agent, provider }));
    });

  /**
   * Template settings as a caller sent them, with the legacy flag derived from the
   * level for older readers (D103). settingsArg already refused a sent
   * freeAgentMode (#3958), so the level the caller names is the level saved.
   */
  const sentSettings = (settings: ManagedTemplateSettings, from: ManagedTemplateSettings | undefined): ManagedTemplateSettings => {
    // Refused as sent (an unknown level), before anything reads it as a level.
    checkTemplateSettings(settings);
    return callerAccess(settings, from ? levelOf(from) : undefined, getPermissionMode());
  };
  const levelOf = (s: ManagedTemplateSettings | undefined): AccessLevel =>
    (s ? withAccess(s, getPermissionMode()).access : undefined) ?? getDefaultAccess();

  tool('list_agent_templates', { actions: ['library.read'], target: 'library' }, 'List templates (built-in and custom) with their parts, settings and how many agents were made from each. Retired built-in templates are left out; agents made from one keep working.',
    {}, [],
    async (callerId) => {
      await orchestratorScope(callerId);
      return jsonResult((await svc().listTemplates()).filter(isListed).map(shownTemplate));
    });

  tool('save_agent_template', { ...PUSH_LIBRARY_GRANT, askHandledByTool: true },
    'Create a custom template (name required), or edit one by id. Editing an id keeps every field you leave out as saved; settings, when given, replaces the template\'s settings as a whole. Editing changes future agents only; use push_agent_template to apply it to agents made from it. settings: orchestrator, model, effort, contextWindow (an exact CLI/model Context choice id from list_models, null for CLI default; saved for next start, not proof of activation), access (plan, ask, auto_edit, auto or full_access), orchestration {...}, idleSleep (minutes or "never"), helperTemplateId, isolateMcps (boolean, defaults to true; false allows the CLI\'s personal and workspace MCPs on future launches), sandbox (read-only, workspace-write, danger-full-access) and approvalPolicy (untrusted, on-request, never) for Codex. These are independent, apply next start and must be supported on the target host; they never grant Clubhouse permissions. Editing while omitting these two axes preserves their saved overrides; explicit null resets an axis.',
    { id: S, name: S, description: S, blocks: IDS, skills: IDS, mcps: IDS, plugins: PLUGIN_SELECTIONS, settings: OBJ }, [],
    async (callerId, args) => {
      const id = optionalString(args, 'id');
      // An edit merges what the call gave into the saved template.
      const current = id ? await svc().getTemplate(id) : undefined;
      const settings = settingsArg(args, current?.settings);
      const plugins = pluginSelectionsArg(args, current?.setup.plugins);
      const expectedTemplateHash = current && canonicalHash(current);
      const input = {
        id,
        expectedTemplateHash,
        name: current ? optionalString(args, 'name') ?? current.name : requireString(args, 'name'),
        description: optionalString(args, 'description') ?? current?.description ?? '',
        setup: {
          ...(plugins !== undefined && { plugins }),
          blocks: idListOr(args, 'blocks', current?.setup.blocks ?? []),
          skills: idListOr(args, 'skills', current?.setup.skills ?? []),
          mcps: idListOr(args, 'mcps', current?.setup.mcps ?? []),
        },
        settings: settings ? sentSettings(settings, current?.settings) : current?.settings ?? {},
      };
      const off = input.settings.isolateMcps === false;
      const reviewed = off ? { ...args, name: input.name, settings: input.settings } : args;
      const targets: ArgTargets = new Map();
      const context = () => grantApprovalContext(callerId, 'save_agent_template', { reviewed, input }, PUSH_LIBRARY_GRANT, targets);
      const grant = () => checkToolGrant(callerId, PUSH_LIBRARY_GRANT, args);
      const approval = await reviewIsolationChange(callerId, 'save_agent_template', reviewed, context(), grant(),
        off ? { action: 'template.write', where: input.name } : undefined);
      if ('asked' in approval) return errorResult(approval.asked);
      const check = () => {
        if (!isDispatcherAgent(callerId)) throw new ArgError('Only the Dispatcher can save this template.');
        approval.assertAllowed(grant(), context());
      };
      check();
      const saved = await asDispatcher(callerId, () => svc().saveTemplate(input, undefined, { prepare: async () => check(), check }));
      return jsonResult(keptClubhousePart(input.setup.mcps, shownTemplate(saved)));
    });

  tool('push_agent_template', PUSH_GRANTS.map((declaration) => ({ ...declaration, askHandledByTool: true })),
    'Save a template edit and apply its changes to agents made from it. Call once without confirm, naming in agents the agent ids to apply to: it returns the changes, every agent made from the template with how many changes apply to each, and a confirm token for that choice. Then call again with the same arguments and confirm. Settings left out stay as the template has them. A token is yours only, works once, expires after 10 minutes including time waiting for Needs you, and is refused if the template changed since the preview. If it expires while waiting for approval, request a new preview and approval. The token is not user approval: setup edits to unconnected consumers ask in Needs you; settings (including model/provider) require an existing connection and are otherwise skipped and reported. Sandbox/approval changes and resets check each consumer’s resulting Access and both axes before any write; a host-owned default that cannot be verified requires authority for its broadest possible policy.',
    { id: S, blocks: IDS, skills: IDS, mcps: IDS, settings: OBJ, agents: IDS, confirm: S }, ['id', 'blocks', 'skills', 'mcps'],
    async (callerId, args) => {
      const id = requireString(args, 'id');
      const current = await svc().getTemplate(id);
      const sent = settingsArg(args, current.settings);
      const next = {
        setup: { blocks: idList(args, 'blocks'), skills: idList(args, 'skills'), mcps: idList(args, 'mcps') },
        settings: sent ? sentSettings(sent, current.settings) : current.settings,
      };
      // A push that changes the template's saved Access sets it on the agents it reaches: never above the
      // caller's own (D126). Dropping the level sends them to the Default access, even one equal to the old level.
      const before = withAccess(current.settings, getPermissionMode()).access;
      const sentLevel = withAccess(next.settings, getPermissionMode()).access;
      if (sentLevel !== before) {
        const refused = accessCeilingRefusal(callerId, sentLevel ?? getDefaultAccess(), 'push a template that sets agents',
          sentLevel ? {} : { from: 'Leaving the level out means the Default access for new agents, which' });
        if (refused) throw new ArgError(refused);
      }
      if (hasExecutionPolicy(next.settings) || hasExecutionPolicy(current.settings)) {
        const refused = accessCeilingRefusal(callerId, accessWithExecutionPolicy(sentLevel ?? getDefaultAccess(), next.settings), 'push sandbox and approval settings');
        if (refused) throw new ArgError(refused);
      }
      // As the Dispatcher, so it only offers again what its own pushes could not apply.
      const preview = await asDispatcher(callerId, () => svc().previewTemplatePush(id, next));
      // A retry can set an Access level the edit itself leaves alone: the same ceiling (D126).
      if (sentLevel === before && preview.changes.some((change) => change.kind === 'setting' && change.key === 'access')) {
        const refused = accessCeilingRefusal(callerId, sentLevel ?? getDefaultAccess(), 'push a template that sets agents');
        if (refused) throw new ArgError(refused);
      }
      const chosen = [...new Set(idList(args, 'agents'))].sort();
      const unknown = chosen.filter((a) => !preview.targets.some((t) => t.agentId === a));
      if (unknown.length > 0) throw new ArgError(`Not made from this template: ${unknown.join(', ')}. Pick agent ids from the preview's agents.`);
      const digest = digestOf('push_agent_template', id, current.setup, current.settings, current.updatedAt ?? null, next, chosen);
      const given = optionalString(args, 'confirm');
      if (!given) {
        return jsonResult({ status: 'needs_confirmation', confirm: issueConfirm(callerId, digest), changes: preview.changes, agents: preview.targets, applyTo: chosen,
          note: 'Call again with the same arguments and this confirm token. To apply to other agents, preview again with them in agents.' });
      }
      // Validate without consuming: an Ask-first retry must retain this exact preview token.
      redeemConfirm(callerId, given, digest, false);
      const selected = chosen.map((agentId) => {
        const matches = preview.targets.filter((target) => target.agentId === agentId);
        if (matches.length !== 1) throw new ArgError('Each template consumer must resolve to exactly one project and agent.');
        return matches[0];
      });
      const resolveConsumers = async (consumers: typeof selected): Promise<PinnedWriteTarget[]> => Promise.all(consumers.map(async (target) => {
        const project = await resolveProject(target.projectPath);
        const matches = (await agentConfig.peekDurableConfigs(project.path)).filter((agent) => agent.id === target.agentId && !isDisposedAgent(agent));
        if (matches.length !== 1 || matches[0].managed?.templateId !== id) throw new ArgError('The template consumer is unavailable or changed. Preview again.');
        return { project, config: structuredClone(matches[0]) };
      }));
      const resolved = await resolveConsumers(selected);
      const failed: Array<{ agentId: string; message: string }> = [];
      const allowed: typeof selected = [];
      const deferred: Array<{ projectPath: string; agentId: string }> = [];
      const changesFor = await asDispatcher(callerId, () => svc().pushChangesFor(id, next));
      for (let i = 0; i < selected.length; i++) {
        const target = await resolvedAgentGrantTarget(callerId, resolved[i].config, resolved[i].project.path);
        // ANY configure authorizes parts only. A bulk preview cannot authorize settings controls.
        if (selected[i].applicable > 0 && changesFor(resolved[i].config, resolved[i].project.path).changes.some((change) => change.kind === 'setting') && !target.relations?.includes('connected')) {
          failed.push({ agentId: selected[i].agentId, message: 'Template settings, including model and provider, require an existing connection. This consumer was skipped.' });
          deferred.push({ projectPath: selected[i].projectPath, agentId: selected[i].agentId });
        } else allowed.push(selected[i]);
      }
      const writing = allowed.filter((target) => target.applicable > 0);
      const pinned = resolved.filter((row) => writing.some((target) => target.agentId === row.config.id && target.projectPath === row.project.path));
      const settingsFor = new Map<string, ManagedTemplateSettings>();
      const disablingTargets = new Set(pinned.filter(({ config, project }) =>
        effectiveIsolateMcps(config) && changesFor(config, project.path).settings.isolateMcps === false)
        .map(({ config, project }) => JSON.stringify([project.path, config.id])));
      const disablesTemplate = !current.builtin && current.settings.isolateMcps !== false && next.settings.isolateMcps === false;
      const authorization = await authorizePushWrites(callerId, args, pinned, () => resolveConsumers(writing), settingsFor, disablingTargets, disablesTemplate);
      if ('asked' in authorization) return authorization.asked;
      redeemConfirm(callerId, given, digest);
      const targets = allowed.map((target) => ({ projectPath: target.projectPath, agentId: target.agentId }));
      const results = await asDispatcher(callerId, () => svc().pushTemplate(id, next, targets, {
        precondition: (target, settings) => authorization.guard(target.projectPath, target.agentId, settings),
        expectedTemplateHash: canonicalHash(current),
        deferred,
        checkTemplateWrite: authorization.checkTemplateWrite,
        checkSettingsAccess: (target, agent, settings) => {
          checkConsumerExecutionPolicy(callerId, agent, settings, target.projectPath);
          settingsFor.set(JSON.stringify([target.projectPath, agent.id]), settings);
        },
      }));
      const { failed: notApplied, settled, applied } = await applyPushedSettings(results, (r) =>
        asDispatcher(callerId, () => applyManagedSettings(r.projectPath, r.agentId, r.settings, undefined, authorization.guard(r.projectPath, r.agentId, r.settings))));
      failed.push(...notApplied);
      await asDispatcher(callerId, () => svc().settleTemplatePush(id, settled));
      const skipped = results.filter((r) => !r.failed && !r.changed).map((r) => r.agentId);
      return jsonResult({ status: 'pushed', applied, ...(skipped.length > 0 && { skipped }), failed,
        ...(failed.length > 0 && { note: 'What a failed agent missed is kept. To retry, call push_agent_template again with this template and those agents.' }) });
    });

  tool('delete_agent_template', { actions: ['template.write'], target: 'library' },
    'Delete a custom template. Built-in templates can\'t be deleted. Agents made from it keep their setup; new agents and helpers can\'t start from it, and if it was the default helper template, helpers go back to the built-in Helper template. The first call returns the agents made from it and a confirm token; call again with the same id and confirm to delete.',
    { id: S, confirm: S }, ['id'],
    async (callerId, args) => {
      const id = requireString(args, 'id');
      const template = await svc().getTemplate(id);
      if (template.builtin) throw new ManagedError('builtin_read_only', 'Built-in templates can\'t be deleted.');
      const agents = await svc().templateConsumers(id);
      const isDefaultHelper = (await svc().defaultHelperTemplateId()) === id;
      const digest = digestOf('delete_agent_template', id, template.updatedAt ?? null, agents.map((a) => a.agentId).sort(), isDefaultHelper);
      const given = optionalString(args, 'confirm');
      if (!given) {
        return jsonResult({ status: 'needs_confirmation', confirm: issueConfirm(callerId, digest),
          madeFromIt: agents.map((c) => ({ agent: c.agentName, project: c.projectName, running: c.running })),
          ...(isDefaultHelper && { defaultHelperTemplate: true }),
          note: `Agents made from ${template.name} keep their setup. New agents can't start from it.${isDefaultHelper ? ' It is the default helper template, so new helpers use the built-in Helper template instead.' : ''} Call again with the same id and this confirm token to delete.` });
      }
      redeemConfirm(callerId, given, digest);
      await asDispatcher(callerId, () => svc().deleteTemplate(id));
      return jsonResult({ status: 'deleted' });
    });

  // The call names its project by path; the person is shown the project's name, and the path among the arguments.
  const projectLabel = async (ref: string) => {
    const project = matchProjects(await projectStore.peekProjects(), ref)[0];
    return project ? project.displayName || project.name : ref;
  };
  describeCallsForAsk('create_managed_agent', async (args) => `Create ${String(args.name)} in ${await projectLabel(String(args.project))}.${args.connectToDispatcher === true ? ' Connect only that new agent to the Dispatcher controller in both directions. Each direction can read, message and wake, with clear and compact off. Existing user switches stay as they are.' : ''}`);
  tool('create_managed_agent', CREATE_GRANTS.map((g) => ({ ...g, askHandledByTool: true })),
    'Create a durable agent, asleep. connectToDispatcher: true asks for the separate connection.bootstrap permission on only this new agent, Ask first by default. Once connected, its generated wake_agent and send_message tools become available. Without it, ask the user to enable Connect to Dispatcher; an unconnected agent cannot be woken or messaged here. Both connection directions start with read, message and wake on, clear and compact off. Retrying the same connected creation in this app session returns its receipt, not another agent. By default it is Clubhouse managed, from a template or a full setup, in its own worktree (or folder). Explicit settings override the template field by field; omitted settings inherit it. The CLI is settings.orchestrator and its model is settings.model, not top-level arguments or settings.provider. With no CLI in either, the project CLI then the app default applies. managed: false makes a plain agent instead, in its own worktree, that reads its own files; it takes settings but no template or parts. settings.orchestration.connectToDispatcher is not accepted. An explicit sandbox or approval policy is checked with the resulting other axis; an unverified host default requires authority for its broadest possible policy.',
    { ...REMOTE_MANAGEMENT_PROPERTIES, project: PROJECT, importId: { type: 'string', description: 'Optional. The owned import receipt id, only to create or retry the initial agent of that repository import without duplicating it: its exact effective choices get a separate human review and a persistent creation/recovery link. Omit for a normal or additional durable agent on any registered project, including an imported one.' }, name: S, color: S, connectToDispatcher: { type: 'boolean', description: 'Connect only the agent created by this call, with separate approval. Default false.' }, managed: { type: 'boolean', description: 'false for a plain (unmanaged) agent. Default true.' }, templateId: S, blocks: IDS, skills: IDS, mcps: IDS, plugins: PLUGIN_SELECTIONS, settings: {
      type: 'object',
      description: 'Explicit settings override the template field by field. Confirm the CLI, model, access and orchestration with the user before creation.',
      properties: {
        orchestrator: { type: 'string', description: 'CLI id, for example copilot-cli, codex-cli or claude-code. Overrides the template CLI.' },
        model: { type: 'string', description: 'Model id for the chosen CLI, or "default" for its default model. Overrides the template model.' },
        effort: { type: ['string', 'null'] },
        contextWindow: { type: ['string', 'null'], description: 'Exact Context choice id offered by list_models for this CLI/model, e.g. long_context. Validated before creation and saved for first start; no activation claim. Unavailable catalogs refuse the request. Null uses the CLI default.' }, access: { type: 'string', enum: ['plan', 'ask', 'auto_edit', 'auto', 'full_access'] },
        sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Explicit Codex sandbox, independent of approval policy. Omit to keep the existing level default. Never changes Clubhouse grants.' },
        approvalPolicy: { type: 'string', enum: ['untrusted', 'on-request', 'never'], description: 'Codex approvals, independent of sandbox. Never ask cannot escalate failures. Target runtime/version must support the choice.' },
        isolateMcps: { type: 'boolean', description: 'On by default for managed agents. Off allows the CLI to load personal connectors and ambient MCPs next start.' },
        orchestration: OBJ, idleSleep: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'string', enum: ['never'] }, { type: 'null' }] },
        helperTemplateId: { type: ['string', 'null'] },
      },
    } }, ['project', 'name'],
    async (callerId, args) => {
      if (['provider', 'orchestrator', 'model'].some((key) => key in args)) {
        throw new ArgError('Set the CLI with settings.orchestrator and its model with settings.model, not top-level provider, orchestrator or model. Nothing was created.');
      }
      const settings = settingsArg(args);
      if (settings && 'provider' in settings) {
        throw new ArgError('settings.provider is not accepted. Use settings.orchestrator for the CLI and settings.model for its model. Nothing was created.');
      }
      // Validate without normalizing: creation merges these over the template itself.
      checkTemplateSettings(settings);
      const project = await resolveProject(requireString(args, 'project'));
      // From here on the call names the resolved project, so its check, its approval and the new agent stay on that one.
      const pinnedArgs: Record<string, unknown> = { ...args, project: project.path };
      const importId = optionalString(args, 'importId');
      if (importId) {
        const imported = await projectImportService.projectForAgent(callerId, importId);
        if (imported.id !== project.id || imported.path !== project.path) throw new ImportError('project_changed', 'Use the real project registered by your import receipt. No agent was created.');
      }
      const hasSetup = ['blocks', 'skills', 'mcps', 'plugins'].some((k) => args[k] !== undefined);
      const plain = optionalBoolean(args, 'managed') === false;
      if (importId && plain) throw new ArgError('Imported-agent creation uses the managed builder so repository setup is not adopted. Choose a managed template or build from scratch.');
      if (plain && settings?.isolateMcps !== undefined) throw new ArgError('Isolate MCPs applies to managed agents. Leave it out for a plain agent.');
      if (plain && (hasSetup || args.templateId !== undefined)) throw new ArgError('A plain agent has no template or parts. Leave out templateId, blocks, skills, mcps and plugins, or leave out managed: false.');
      const plugins = pluginSelectionsArg(args);
      const input = {
        name: requireString(args, 'name'),
        color: optionalString(args, 'color') ?? 'indigo',
        deferDispatcherConnection: true as const,
        ...(plain && { managed: false as const }),
        templateId: optionalString(args, 'templateId'),
        ...(hasSetup && { setup: { ...(plugins !== undefined && { plugins }), blocks: idList(args, 'blocks'), skills: idList(args, 'skills'), mcps: idList(args, 'mcps') } }),
        settings,
      };
      // A template's Clubhouse permissions pass only as far as the caller holds them (#2971, fixed rule 2),
      // checked here and again as they are saved.
      const elsewhere = agentRegistry.get(callerId)?.projectPath !== project.path;
      const capGrants = (grants: readonly TemplateGrant[]) => capToHolder(callerId, grants, { elsewhere });
      if (input.templateId) {
        const template = await svc().getTemplate(input.templateId);
        input.settings = { ...input.settings, isolateMcps: input.settings?.isolateMcps ?? template.settings.isolateMcps ?? true };
        if (template.settings.grants?.length) {
          input.settings = { ...(input.settings ?? {}), grants: capGrants(template.settings.grants) };
        }
      }
      if (!plain) input.settings = { ...input.settings, isolateMcps: input.settings?.isolateMcps ?? true };
      // No agent makes another with more Access than it runs at (D126).
      const checkAccess = (level: AccessLevel, from: 'settings' | 'template' | 'default') => {
        const refused = from === 'settings'
          ? accessCeilingRefusal(callerId, level, 'create an agent')
          : accessCeilingRefusal(callerId, level, 'create an agent', {
            from: from === 'template' ? 'The template' : 'The Default access for new agents',
            fix: 'Pass settings.access at or below your level, or ask the user to create it.',
          });
        if (refused) throw new ArgError(refused);
      };
      // Templates and orchestration defaults cannot implicitly bootstrap a connection.
      input.settings = { ...input.settings, orchestration: { ...input.settings?.orchestration, connectToDispatcher: false } };
      if (importId) {
        const creationCall = callKey(callerId, 'create_managed_agent', pinnedArgs).split('\0');
        const creationKey = creationCall[creationCall.length - 1];
        const existing = await projectImportService.agentCreationFor(callerId, importId, creationKey, agentConfig.listDurable);
        if (existing) return jsonResult({
          status: 'already_created', importId, projectId: project.id, id: existing.id, name: existing.name,
          agentCreated: true, agentStarted: false,
          message: 'This import already created its agent. Reuse this id; no agent or connection was recreated. Starting it is a separate requested and authorized wake.',
        });
        const prepare = async () => {
          const prepared = await prepareManagedAgentCreation(project.path, input, checkAccess);
          const access = accessForNewAgent(prepared.settings, project.path);
          const { sources: _sources, ...orchestration } = resolveOrchestrationPolicy(prepared.settings.orchestration);
          prepared.settings = {
            ...prepared.settings, access, freeAgentMode: legacyFreeAgentMode(access),
            model: prepared.settings.model ?? 'default', orchestration: { ...orchestration, connectToDispatcher: false },
          };
          const template = input.templateId ? await svc().getTemplate(input.templateId) : undefined;
          const review: ImportedAgentReview = {
            importId, projectId: project.id, projectPath: project.path, name: input.name,
            ...(template && { templateId: template.id, templateName: template.name }),
            settings: prepared.settings, setup: prepared.setup, connectToDispatcher: args.connectToDispatcher === true,
            effects: [
              'Create one managed durable agent in its own new worktree using the existing builder. Preserve existing agents and files.',
              'Save only the reviewed template/parts and effective settings. Do not execute repository hooks, filters, setup, install scripts or agent/provider code.',
              'Leave the agent asleep. No prompt is sent; first start and managed runtime delivery require a separate requested and authorized wake.',
              args.connectToDispatcher === true
                ? 'Separately authorize connection.bootstrap for only this newly created agent. Both directions read, message and wake; clear and compact stay off.'
                : 'Do not connect the agent to the Dispatcher.',
            ],
          };
          return { prepared, review, template };
        };
        const original = await prepare();
        const { prepared, review } = original;
        const assertFilesystem = await projectImportService.agentFilesystemGuard(callerId, importId);
        const approvalArgs = { ...pinnedArgs, review, template: original.template };
        const approval = await approveImportCall(callerId, 'create_managed_agent', approvalArgs, CREATE_GRANTS, { agentReview: review });
        if (approval.kind === 'asked') return jsonResult({ status: 'needs_approval', importId, projectId: project.id, agentCreated: false, agentStarted: false, message: approval.text });
        const assertCurrent = async () => {
          const current = await prepare();
          if (JSON.stringify(current) !== JSON.stringify(original)) throw new ImportError('agent_choice_changed', 'Template, effective settings or setup changed since human review. Choose and approve again; no further agent effect is authorized.');
          await projectImportService.projectForAgent(callerId, importId);
          await approval.assertCurrent();
          assertFilesystem();
        };
        await assertCurrent();
        const inImportScope = <T>(creation: NonNullable<DurableAgentConfig['repositoryImportCreation']>, operation: () => Promise<T>) => withDurableCreationGit({
          assertCurrent, assertConsent: approval.assertConsent, assertFilesystem, preserveOnFailure: true,
          operation: creation,
          run: (gitArgs, cwd, signal) => projectImportService.runAgentGit(callerId, importId, gitArgs, cwd, signal, assertCurrent),
        }, operation);
        return createDispatcherManagedAgent(callerId, pinnedArgs, project, CREATE_GRANTS,
          () => projectImportService.createAgentOnce(callerId, importId, creationKey, agentConfig.listDurable,
            async (_importedProject, requestId) => inImportScope({ importId, requestId, key: creationKey, state: 'creating' },
              () => asDispatcher(callerId, () => createManagedAgent(project.path, { ...input, creationRequestId: requestId, preserveOnFailure: true }, checkAccess, prepared)))),
          { importId, projectId: project.id, agentCreated: true, agentStarted: false },
          {
            assertCurrent, assertConsent: approval.assertConsent, assertFilesystem, preserveOnFailure: true,
            withCommitScope: (config, operation) => {
              const creation = config.repositoryImportCreation;
              if (!creation || creation.importId !== importId || creation.key !== creationKey || creation.state !== 'completed') {
                throw new ImportError('agent_creation_changed', 'The completed imported agent association changed. No connection was attempted; inspect its existing outcome.');
              }
              return inImportScope(creation, operation);
            },
          });
      }
      const prepared = input.settings.isolateMcps === false ? await prepareManagedAgentCreation(project.path, input, checkAccess) : undefined;
      return createDispatcherManagedAgent(callerId, pinnedArgs, project, CREATE_GRANTS,
        (writePrecondition) => asDispatcher(callerId, () => createManagedAgent(project.path, input, checkAccess, prepared, { capGrants, writePrecondition })),
        undefined, undefined, prepared ? { settings: { ...prepared.settings }, choices: canonicalHash(prepared) } : undefined);
    });

  tool('restart_agent', RESTART_GRANTS,
    'Restart a running managed agent so it picks up its setup. By default it waits for the agent\'s current turn to end first; now: true restarts it at once, cutting the turn off, and separately requires agent.sleep permission. Authorization is checked again after waiting. It resumes the same conversation unless fresh is true, or the CLI changed. Only running managed agents, and never yourself: a sleeping agent gets its setup when it next starts (wake_agent). A persisted lifecycle receipt is available with get_agent_activation; restart completion is not provider-loaded proof.',
    { project: PROJECT, agent: AGENT, fresh: { type: 'boolean' }, now: { type: 'boolean', description: 'Restart at once instead of after the current turn.' }, ...REMOTE_MANAGEMENT_PROPERTIES }, ['project', 'agent'],
    async (callerId, args) => {
      const originalCaller = agentRegistry.get(callerId);
      if (!originalCaller) throw new ManagedError('not_permitted', 'The original restart caller is no longer registered.');
      const callerScope = { ...originalCaller };
      let callerChanged = false;
      const stopListening = agentRegistry.onAuthChange((id) => { if (id === callerId) callerChanged = true; });
      const assertOriginalCaller = () => {
        const current = agentRegistry.get(callerId);
        if (callerChanged || current !== originalCaller || current.nonce !== callerScope.nonce
          || current.runtime !== callerScope.runtime || current.orchestrator !== callerScope.orchestrator
          || current.projectPath !== callerScope.projectPath || current.cwd !== callerScope.cwd) {
          throw new ManagedError('not_permitted', 'The original restart caller changed. Request permission again from its current runtime.');
        }
      };
      let delegated = false;
      try {
        const t = await resolveAgent(callerId, 'restart_agent', RESTART_GRANTS, args);
        const refusal = checkSelfTarget('restart', callerId, t.agentId);
        if (refusal) throw new ArgError(refusal);
        const status = await statusFor(t.project.path, t.agentId);
        if (!status.managed) throw new ArgError(`${t.agentName} isn't Clubhouse managed. restart_agent only restarts managed agents.`);
        if (!status.running) throw new ArgError(`${t.agentName} isn't running. It gets its setup when it next starts; restart_agent never wakes an agent.`);
        const now = optionalBoolean(args, 'now') === true;
        // No catalog grant: a restart writes no parts, and the spawn must not inherit one.
        const restart = withRemoteManagementContinuation(() => restartManagedAgent(t.project.path, t.agentId, {
          fresh: optionalBoolean(args, 'fresh'), whenTurnEnds: !now,
          authorize: async () => {
            const stableArgs = { ...args, project: t.project.path, agent: t.agentId };
            let targets: ArgTargets = new Map();
            let projectVersion = projectStore.projectRegistryMutationState();
            let registeredProject = false;
            const refresh = async () => {
              assertOriginalCaller();
              const before = projectStore.projectRegistryMutationState();
              if (before.pending) throw new ManagedError('not_permitted', 'The restart project is changing. No lifecycle effect was authorized.');
              const freshTargets = await resolveArgTargets(callerId, RESTART_GRANTS, stableArgs);
              const projects = await projectStore.peekProjects();
              const after = projectStore.projectRegistryMutationState();
              assertOriginalCaller();
              if (after.pending || before.generation !== after.generation) throw new ManagedError('not_permitted', 'The restart project changed during authorization.');
              targets = freshTargets;
              registeredProject = projects.some((project) => project.id === t.project.id && path.resolve(project.path) === path.resolve(t.project.path));
              projectVersion = after;
            };
            await refresh();
            return Object.assign(() => {
              assertOriginalCaller();
              const currentProject = projectStore.projectRegistryMutationState();
              const required = now ? RESTART_GRANTS : [RESTART_GRANTS[0]];
              if (!registeredProject || currentProject.pending || currentProject.generation !== projectVersion.generation
                || required.some((declaration) => !targets.get(declaration)?.some((target) =>
                  target.kind === 'agent' && target.agentId === t.agentId && target.projectPath
                    && path.resolve(target.projectPath) === path.resolve(t.project.path)))) {
                throw new ManagedError('not_permitted', 'The restart authorization target is no longer available. Inspect the lifecycle receipt and current target state before retrying.');
              }
              const grant = checkToolGrant(callerId, RESTART_GRANTS, stableArgs, undefined, targets);
              const context = grantApprovalContext(callerId, 'restart_agent', args, RESTART_GRANTS, targets);
              if (!callGrantIsApproved(callerId, 'restart_agent', args, grant, context)) {
                throw new ManagedError('not_permitted', 'Restart authorization changed before a lifecycle effect. Inspect the lifecycle receipt and current target state before requesting permission and retrying.');
              }
            }, { refresh });
          },
        })).finally(stopListening);
        delegated = true;
        const answer = (r: { resumed: boolean; noSession?: boolean }) => jsonResult({ status: 'restarted', resumed: r.resumed,
          ...(r.noSession && { note: 'There was no conversation to resume, so it started a new one.' }) });
        if (now) return answer(await restart);
        // Waiting for a turn can take long: answer after a short wait, and let the restart finish behind it.
        const done = await settleWithin(restart, RESTART_ANSWER_MS, null);
        if (done) return answer(done);
        restart.catch((err: unknown) => {
          // telemetry-exempt: the persisted lifecycle receipt exposes failure after the tool answered.
          appLog('core:mcp', 'warn', 'restart_agent: restart after the turn failed', { meta: { callerId, agentId: t.agentId, code: err instanceof ManagedError ? err.code : 'restart_failed' } });
        });
        return jsonResult({ status: 'waiting_for_turn_end', note: `${t.agentName} is mid-turn. It restarts when the turn ends, or not at all if it is still working after 30 minutes. Check the lifecycle outcome with get_agent_activation; waiting is not completion or activation proof.` });
      } finally { if (!delegated) stopListening(); }
    });

  describeCallsForAsk('delete_agent', describeDeleteCall);

  tool('delete_agent', DELETE_GRANT,
    'Delete a durable agent. Nothing is shown to the user to confirm: the call says what happens, and a refusal changes nothing and says why. '
      + 'helpers (needed when it has any, in any project): dispose removes their worktrees and branches, helpers of helpers too, and stops if any has uncommitted or unpushed work; keep makes them ordinary agents. '
      + 'worktree: delete removes its worktree and branch, and stops if it has uncommitted or unpushed work; keep only removes it from Clubhouse and leaves its files on disk. '
      + 'force: true goes ahead despite uncommitted or unpushed work in its worktree and its helpers\' worktrees; the folder is always moved to the Trash whole, files Git ignores included, and never erased; it is kept if it can\'t be moved; a checked-out commit that is on no branch is kept, with its history, on a clubhouse-kept branch; a check that couldn\'t run still stops it. Quick agents running in its worktree are stopped only when the worktree is removed. Never yourself or the Dispatcher.',
    {
      project: PROJECT,
      agent: AGENT,
      helpers: { type: 'string', enum: [...HELPER_CHOICES], description: 'What happens to its helpers: dispose or keep. Needed when it has any.' },
      worktree: { type: 'string', enum: [...WORKTREE_CHOICES], description: 'delete: remove its worktree and branch. keep: leave its files on disk.' },
      force: { type: 'boolean', description: 'Delete despite uncommitted or unpushed work. Default false.' },
      ...REMOTE_MANAGEMENT_PROPERTIES,
    },
    ['project', 'agent', 'worktree'],
    async (callerId, args) => {
      const helpers = optionalString(args, 'helpers');
      if (helpers !== undefined && !(HELPER_CHOICES as readonly string[]).includes(helpers)) throw new ArgError(`helpers must be one of ${HELPER_CHOICES.join(', ')}`);
      const worktree = requireString(args, 'worktree');
      if (!(WORKTREE_CHOICES as readonly string[]).includes(worktree)) throw new ArgError(`worktree must be one of ${WORKTREE_CHOICES.join(', ')}`);
      const force = optionalBoolean(args, 'force') === true;
      const t = await resolveAgent(callerId, 'delete_agent', DELETE_GRANT, args);
      const refusal = checkSelfTarget('delete', callerId, t.agentId);
      if (refusal) throw new ArgError(refusal);
      // Windows drop the deleted agent and disposed helpers on the agents.json change (syncDurableMembership).
      const result = await deleteAgent(t.project.path, t.agentId, {
        mode: worktree === 'keep' ? 'unregister' : 'force',
        helpers: helpers as HelperDeleteChoice | undefined,
        forceHelpers: force,
        checkWorktree: true,
        forceWorktree: force,
      });
      appLog('core:mcp', 'info', result.ok ? 'delete_agent deleted an agent' : 'delete_agent refused', {
        meta: { callerId, agentId: t.agentId, worktree, helpers, force, ok: result.ok },
      });
      return result.ok ? jsonResult(deletedFacts(t.agentName, worktree, result)) : jsonResult(refusalFacts(t.agentName, result), true);
    });
}

/** How long restart_agent waits for a restart after the turn before it answers. */
const RESTART_ANSWER_MS = 10_000;

/** get_agent_activation's bounded wait for a pending provider report: under the shortest CLI tool-call timeout (Codex, 60s), and how often it re-reads. */
const ACTIVATION_WAIT_MAX_S = 45;
const ACTIVATION_POLL_MS = 1_000;
