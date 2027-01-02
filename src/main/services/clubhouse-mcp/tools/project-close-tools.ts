import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import * as projectStore from '../../project-store';
import { listDurable, isSameProject } from '../../agent-config';
import { agentRegistry } from '../../agent-registry';
import { registerGlobalTool, approvedClosePreview } from '../tool-registry';
import { describeCallsForAsk } from '../ask-first';
import { compactResult } from '../tool-result';

// Maintainer decisions 2026-12-01: keep agents; reviewed force for risk; refuse awake (#3977).
export const closePolicy = { agents: 'keep', workAtRisk: 'refuse_unless_forced', awake: 'refuse' } as const;
export const closeRefusesAwake = (agents: { state: string }[]) => closePolicy.awake === 'refuse' && agents.some(a => a.state === 'running');
export const closeRefusesRisk = (risk: boolean, forceApproved: boolean) => closePolicy.workAtRisk === 'refuse_unless_forced' && risk && !forceApproved;
const exec = promisify(execFile);

export async function previewCloseProject(projectId: string) {
  const project = (await projectStore.peekProjectsChecked({ strict: true })).projects.find(p => p.id === projectId);
  if (!project) throw new Error('Project is not registered.');
  const folderExists = await stat(project.path).then(s => s.isDirectory(), () => false);
  const durable = folderExists ? (await listDurable(project.path)).filter(a => !isDisposedAgent(a)) : [];
  const registrations = [...agentRegistry.getAllRegistrations()];
  const sameProject = await Promise.all(registrations.map(([, registration]) => isSameProject(registration.projectPath, project.path)));
  const running = registrations.filter((_, index) => sameProject[index]);
  const agents = durable.map(a => ({ id: a.id, name: a.name, helper: !!a.parentAgentId, state: running.some(([id]) => id === a.id) ? 'running' : 'sleeping', worktreePath: a.worktreePath }));
  for (const [id] of running) if (!agents.some(a => a.id === id)) agents.push({ id, name: id, helper: false, state: 'running', worktreePath: undefined });
  const git = async (cwd: string, args: string[]) => (await exec(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', cwd, ...args],
    {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C', GIT_TERMINAL_PROMPT: '0' },
    },
  )).stdout.trim();
  const paths = new Set([...(folderExists ? [project.path] : []), ...durable.flatMap(a => a.worktreePath ? [a.worktreePath] : [])]);
  if (folderExists) {
    const trees = await git(project.path, ['worktree', 'list', '--porcelain']).catch(() => '');
    for (const line of trees.split(/\r?\n/)) if (line.startsWith('worktree ')) paths.add(line.slice(9));
  }
  const canonicalPaths = new Set(await Promise.all([...paths].map(projectStore.canonicalProjectPath)));
  const worktrees = await Promise.all([...canonicalPaths].map(async path => {
    try {
      const isGit = await git(path, ['rev-parse', '--git-dir']).then(() => true, (error: unknown) => {
        if (String(error).includes('not a git repository')) return false;
        throw error;
      });
      if (!isGit) return { path, hasRemote: false, uncommittedFiles: '', unpushedCommits: '' };
      const remotes = await git(path, ['remote']);
      const uncommittedFiles = await git(path, ['status', '--porcelain', '--untracked-files=all']);
      const hasHead = await git(path, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false);
      const hasUpstream = await git(path, ['rev-parse', '--verify', '@{upstream}']).then(() => true, () => false);
      const unpushedCommits = hasHead && (remotes || hasUpstream) ? await git(path, ['log', '--format=%H %s', 'HEAD', '--not', '--remotes']) : '';
      return { path, hasRemote: !!remotes, uncommittedFiles, unpushedCommits };
    } catch {
      // telemetry-exempt: surfaced as inspectionError, which the close tool treats as work at risk
      return { path, hasRemote: false, uncommittedFiles: '', unpushedCommits: '', inspectionError: true };
    }
  }));
  return { projectId, path: project.path, folderExists, agents, worktrees };
}

export function awakeCloseRefusal(preview: Awaited<ReturnType<typeof previewCloseProject>>) {
  return {
    status: 'refused', reason: 'agents_awake', preview,
    awakeAgents: preview.agents.filter(a => a.state === 'running').map(({ id, name }) => ({ id, name })),
    offer: { tool: 'sleep_agent', via: 'call_wire_tool', message: 'Offer to put these agents to sleep using the existing sleep_agent tool, with its normal grant or required approval, then retry close_project. Closing never stops agents automatically.' },
  };
}

export function registerProjectCloseTools(): void {
  describeCallsForAsk('close_project', async args => `Close this project registration only. Agents, files, branches and worktrees stay untouched; re-adding restores settings and icon. ${args.force === true ? 'WARNING: force allows the work at risk below.' : ''}\n${JSON.stringify(await previewCloseProject(String(args.projectId)), null, 2)}`);
  for (const name of ['preview_close_project', 'close_project']) registerGlobalTool(name, {
    description: name === 'preview_close_project' ? 'Read-only preview of closing a project: folder, agents and work at risk per worktree.' : 'Close only the project registration. Preview first and tell the user what was found. Refuses running agents and work at risk unless force is approved with its warning. Agents and files stay untouched; re-add the folder to restore the project.',
    inputSchema: { type: 'object', properties: { machine: { type: 'string', description: 'Optional paired computer name or fingerprint; the receiving Dispatcher uses its own permissions and approval.' }, projectId: { type: 'string' }, ...(name === 'close_project' && { force: { type: 'boolean' } }) }, required: ['projectId'] },
  }, async (_agentId, args) => {
    try {
      const preview = await previewCloseProject(String(args.projectId));
      if (name === 'preview_close_project') return compactResult(preview);
      if (closeRefusesAwake(preview.agents)) return compactResult(awakeCloseRefusal(preview), true);
      if (closeRefusesRisk(preview.worktrees.some(w => !!(w.uncommittedFiles || w.unpushedCommits || w.inspectionError)), args.force === true && approvedClosePreview(preview))) return compactResult({ status: 'refused', reason: 'work_at_risk', preview }, true);
      await projectStore.remove(preview.projectId);
      return compactResult({ status: 'closed', preview, agents: closePolicy.agents, message: 'Files and agents are untouched. Re-add the folder to restore the project.' });
    } catch (error) {
      // telemetry-exempt: returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
      return compactResult({ status: 'refused', reason: 'inspection_failed', message: String(error) }, true);
    }
  }, { group: 'dispatcher', grant: { actions: [name === 'close_project' ? 'project.remove' : 'project.read'], target: 'project_arg', from: { args: ['projectId'] } } });
}
