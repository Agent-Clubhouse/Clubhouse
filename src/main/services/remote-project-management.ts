import { AGENT_COLORS } from '../../shared/name-generator';
import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { evaluateGrant, type GrantAction } from '../../shared/agent-grants';
import { GRANT_REQUEST_DETAILS_MAX } from '../../shared/grant-requests';
import type { ProjectManagementOperation, ProjectManagementResult } from '../../shared/remote-project-management';
import * as projects from './project-store';
import { checkProjectFolder, describeFolderGit, registerProjectFolder } from './project-add';
import { awakeCloseRefusal, closeRefusesAwake, closeRefusesRisk, previewCloseProject } from './clubhouse-mcp/tools/project-close-tools';
import { grantsFromFacts } from './agent-grants-service';
import { getDispatcherAgentId, getDispatcherState } from './dispatcher/dispatcher-service';
import { getDispatcherPath } from './dispatcher/dispatcher-paths';
import { callKey, consumeCallApprovalScope, recordGrantRequest, peekGrantRequest } from './grant-requests';
import type { AnnexPrincipal } from './annex-authorizer';
import { getAllProviders } from '../orchestrators';

const computer = hostname();
const refused = (reason: string, message: string, preview?: unknown): ProjectManagementResult => ({ status: 'refused', computer, reason, message, ...(preview !== undefined ? { preview } : {}) });
const locks = new Set<string>();
const receipts = new Map<string, { at: number; result: ProjectManagementResult }>();
const requests = new Map<string, { requestId: string; context: string }>();

/** Human REST requests use the receiver's saved policy without requiring a running model. */
export async function manageRemoteProject(principal: AnnexPrincipal, operation: ProjectManagementOperation, projectId: string | undefined, input: Record<string, unknown>, authorized: () => boolean): Promise<ProjectManagementResult> {
  const allowed = operation === 'add' ? ['path', 'displayName', 'operationId'] : operation === 'close' ? ['force', 'operationId'] : operation === 'update' ? ['displayName', 'color', 'icon', 'orchestrator', 'operationId'] : [];
  if (Object.keys(input).some(k => !allowed.includes(k))) return refused('invalid_arguments', 'Unexpected project fields.');
  if (!authorized()) return refused('authorization_revoked', 'This device is no longer authorized.');
  const receiptKey = callKey(principal.fingerprint, operation, { principal, projectId, input });
  for (const [key, value] of receipts) if (Date.now() - value.at > 24 * 60 * 60 * 1000) receipts.delete(key);
  const receipt = receipts.get(receiptKey);
  if (receipt) return receipt.result;
  const project = projectId ? (await projects.peekProjectsChecked({ strict: true })).projects.find(p => p.id === projectId) : undefined;
  if (operation !== 'add' && !project) return refused('project_not_found', 'The project is no longer registered.');
  if (operation === 'settings') return { status: 'completed', computer, project: { ...project!, ...(project?.icon && { icon: await projects.readIconData(project.icon) ?? undefined }) }, orchestrators: getAllProviders().map(p => ({ id: p.id, name: p.displayName })) };
  if (operation === 'preview') return { status: 'completed', computer, preview: await previewCloseProject(projectId!) };
  if (typeof input.operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.operationId)) return refused('invalid_operation_id', 'Give a stable operationId for retries.');
  if (input.force !== undefined && typeof input.force !== 'boolean') return refused('invalid_force', 'force must be a boolean.');
  if (input.displayName !== undefined && (typeof input.displayName !== 'string' || input.displayName.trim().length > 200)) return refused('invalid_name', 'Name must be at most 200 characters.');
  let preview: unknown;
  let targetPath = project?.path;
  if (operation === 'add') {
    const folder = await checkProjectFolder(typeof input.path === 'string' ? input.path.trim() : '');
    if (folder.ok === false) return refused(folder.reason, folder.message);
    targetPath = folder.path;
    const existing = await projects.findByPath(targetPath);
    if (existing) targetPath = existing.path;
    preview = { ...folder, ...(existing && { alreadyRegistered: existing.id }), ...await describeFolderGit(targetPath), displayName: input.displayName, gitignore: 'Clubhouse adds its own .gitignore lines if needed.' };
  } else if (operation === 'close') {
    const close = await previewCloseProject(projectId!);
    preview = close;
    if (closeRefusesAwake(close.agents)) return refused('agents_awake', 'Stop the running agents before closing this project.', awakeCloseRefusal(close));
    if (closeRefusesRisk(close.worktrees.some(w => !!(w.uncommittedFiles || w.unpushedCommits || w.inspectionError)), input.force === true)) return refused('work_at_risk', 'Work at risk: review the warning and request force approval to close.', close);
  } else {
    for (const field of ['color', 'orchestrator'] as const) if (input[field] !== undefined && !(field === 'orchestrator' && input[field] === null) && typeof input[field] !== 'string') return refused('invalid_settings', `${field} must be a string.`);
    if (input.color !== undefined && !AGENT_COLORS.some(color => color.id === input.color)) return refused('invalid_color', 'Choose a project palette color.');
    if (input.orchestrator && !getAllProviders().some(p => p.id === input.orchestrator)) return refused('unknown_orchestrator', 'Choose an available CLI.');
    if (input.icon !== undefined && input.icon !== null && (typeof input.icon !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(input.icon) || input.icon.length > 2 * 1024 * 1024)) return refused('invalid_icon', 'Use a PNG, JPEG or WebP icon up to 2 MB.');
    preview = { project, changes: { ...input, operationId: undefined, ...(typeof input.icon === 'string' && { icon: { bytes: input.icon.length, digest: createHash('sha256').update(input.icon).digest('hex') } }) } };
  }
  const actor = getDispatcherAgentId() ?? 'annex-project-management';
  const grants = grantsFromFacts(actor, { dispatcher: true, helper: false, orchestrates: false, crossProject: false });
  const actions: GrantAction[] = operation === 'add' ? ['project.add'] : operation === 'close' ? ['project.remove'] : [ ...(Object.keys(input).some(k => ['displayName', 'color', 'icon'].includes(k)) ? ['project.display' as const] : []), ...(input.orchestrator !== undefined ? ['project.configure' as const] : []) ];
  const asks: GrantAction[] = [];
  for (const action of actions) {
    const decision = evaluateGrant({ caller: { kind: 'agent', agentId: actor, projectPath: getDispatcherPath() }, action, target: { kind: 'project', projectPath: targetPath } }, grants);
    if (decision.outcome === 'refuse') return refused('no_grant', `The receiving computer has ${action} turned off.`);
    if (decision.outcome === 'ask') asks.push(action);
  }
  if (operation === 'close' && input.force === true && !asks.includes('project.remove')) asks.push('project.remove');
  const toolName = `annex_project_${operation}`;
  const args = { principal: principal.fingerprint, operation, projectId, input };
  const key = callKey(actor, toolName, args);
  if (locks.has(key)) return refused('operation_running', 'This operation is already running. Wait for its result.');
  const context = createHash('sha256').update(JSON.stringify({ principal, preview, grants, input })).digest('hex');
  if (asks.length) {
    const approval = consumeCallApprovalScope(key);
    if (approval?.scope.context !== context) {
      const previous = requests.get(receiptKey);
      if (!approval && previous?.context === context && !peekGrantRequest(previous.requestId)) return refused('approval_not_allowed_or_expired', 'The request was declined or expired. Start a new request if you want to ask again.');
      const details = `Requested from paired device ${principal.fingerprint} on ${computer}. ${input.force === true ? 'WARNING: force permits the work at risk below. ' : ''}Closing keeps agents and files; re-adding restores settings and icon.\n${JSON.stringify(preview, null, 2)}`;
      if (details.length > GRANT_REQUEST_DETAILS_MAX) return refused('review_too_large', 'The preview is too large for an approval card. Resolve the reported work first.', preview);
      const registered = (await projects.peekProjectsChecked({ strict: true })).projects;
      const state = getDispatcherState();
      const visibleDispatcher = (state.enabled || state.running) && !!state.chatAgentId;
      const reviewPath = visibleDispatcher ? getDispatcherPath() : project?.path ?? registered[0]?.path ?? getDispatcherPath();
      if (!authorized()) return refused('authorization_revoked', 'This device is no longer authorized.');
      const recorded = recordGrantRequest(key, { kind: 'call', agentId: actor, agentName: 'Project management', projectPath: reviewPath, toolName, actions: asks, where: computer, details, detail: details }, Date.now(), { context, asks: asks.map(action => ({ action, where: computer })) });
      if (!recorded.ok) return refused('too_many_requests', 'Resolve pending approvals before requesting another.');
      if (requests.size >= 1000) requests.delete(requests.keys().next().value!);
      requests.set(receiptKey, { requestId: recorded.request.requestId, context });
      if (!visibleDispatcher && registered.length === 0) return { status: 'queued', computer, requestId: recorded.request.requestId, preview, message: 'The review is queued but has no Needs you placement on this empty host while the Dispatcher is off. App-owned placement is pending (#3990). Nothing has changed.' };
      return { status: 'needs_approval', computer, requestId: recorded.request.requestId, preview, message: `Review this request in Needs you on ${computer} or any paired desktop or phone, then retry this same operation.` };
    }
  }
  if (!authorized()) return refused('authorization_revoked', 'This device is no longer authorized.');
  locks.add(key);
  const completed = (result: ProjectManagementResult) => {
    if (receipts.size >= 1000) receipts.delete(receipts.keys().next().value!);
    receipts.set(receiptKey, { at: Date.now(), result }); requests.delete(receiptKey); return result;
  };
  try {
    if (operation === 'add') {
      const result = await registerProjectFolder(targetPath!);
      if (result.created && input.displayName) await projects.update(result.project.id, { displayName: String(input.displayName).trim() });
      return completed({ status: 'completed', computer, project: (await projects.list()).find(p => p.id === result.project.id), message: !result.created ? 'Already registered.' : result.gitignore === 'failed' ? 'Project added; .gitignore update failed.' : 'Project added.' });
    }
    if (operation === 'close') { await projects.remove(projectId!); return completed({ status: 'completed', computer, message: 'Project closed. Files and agents are untouched; re-add the folder to restore it.' }); }
    const changes: Record<string, string | undefined> = {};
    for (const field of ['displayName', 'color', 'orchestrator']) if (input[field] !== undefined) changes[field] = input[field] === null ? undefined : String(input[field]).trim();
    if (typeof input.icon === 'string') changes.icon = await projects.saveCroppedIcon(projectId!, input.icon);
    if (input.icon === null) { await projects.removeIconFile(projectId!); changes.icon = undefined; }
    const updated = await projects.update(projectId!, changes as Parameters<typeof projects.update>[1]);
    return completed({ status: 'completed', computer, project: updated.find(p => p.id === projectId), message: 'Project settings saved.' });
  } finally { locks.delete(key); }
}
