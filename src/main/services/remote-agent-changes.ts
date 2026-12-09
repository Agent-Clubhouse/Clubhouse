/** Selected-agent Changes under the existing Details read authority. No caller path/ref/session. */
import type { RemoteAgentChanges, RemoteChangesQuery } from '../../shared/remote-agent-changes';
import { isRemoteAgentChanges, isRemoteChangesQuery, REMOTE_CHANGES_MAX_BYTES } from '../../shared/remote-agent-changes';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { resolveAgentConfigTarget } from './agent-config-reader';
import { AgentConfigTargetNotFoundError } from './agent-config-target-error';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { isAgentRunning } from './agent-system';
import { isDispatcherIdentityAgentId } from './dispatcher/dispatcher-service';
import { readOnlyGit, ReadOnlyGitError, readOnlyRepositoryScope, readOnlyRepositoryChanges, type ReadOnlyComparison } from './read-only-repository-changes';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { captureReadOnlyAgentTargetWitness } from './read-only-agent-target-witness';
import { resolveReadOnlyQuickTarget } from './read-only-quick-target';
import { quickRuntimeDisplay, quickRuntimeIsCurrent } from './quick-agent-events';
import { replaceAsciiControl } from '../../shared/ascii-control';

const safeText = (s: string) => replaceAsciiControl(redactSecretValues(s)).slice(0, 2048);
const inFlight = new Set<string>();
export async function readRemoteAgentChanges(agentId: string, query: RemoteChangesQuery, authorized: () => boolean): Promise<{ status: number; body: unknown }> {
  const refused = () => ({ status: 403, body: { error: 'details_read_refused' } });
  if (!authorized()) return refused();
  if (!isRemoteChangesQuery(query)) return { status: 400, body: { error: 'invalid_changes_query' } };
  if (inFlight.size >= 2 || inFlight.has(agentId)) return { status: 429, body: { error: 'changes_read_busy' } };
  inFlight.add(agentId);
  const checked = async <T>(work: Promise<T>): Promise<T> => { const value = await work; if (!authorized()) throw new Error('revoked'); return value; };
  try {
    const quick = await checked(resolveReadOnlyQuickTarget(agentId, authorized));
    const target = quick ? null : await checked(resolveAgentConfigTarget(agentId, undefined, { strict: true }));
    if (target && (target.agent.id !== agentId || isDisposedAgent(target.agent))) return { status: 404, body: { error: 'agent_not_found' } };
    const targetWitness = quick ? quick : isDispatcherIdentityAgentId(agentId) ? null : captureReadOnlyAgentTargetWitness(target!);
    const registration = agentRegistry.get(agentId);
    const nonce = registration?.nonce;
    const runtimeKind = registration?.runtime;
    const quickBound = !!quick && quickRuntimeIsCurrent(quick.run, registration);
    const runtime = quick && !quickBound ? undefined : getAgentRuntime(agentId);
    const running = isAgentRunning(agentId);
    if (quick && running && !quickBound) return { status: 409, body: { error: 'quick_runtime_unconfirmed' } };
    const sessionId = runtime?.kind === 'chat' ? runtime.getSessionId?.() ?? null : null;
    const nativeSessionId = runtime?.kind === 'chat' ? runtime.getNativeSessionId?.() ?? null : null;
    const quickFolder = quick ? quickRuntimeDisplay(quick.run)?.cwd : undefined;
    const projectPath = quick?.project.path || target!.project.path;
    const cwd = (quick ? quickBound ? registration?.cwd : quickFolder : registration?.cwd)
      || quick?.run.display?.cwd || target?.agent.worktreePath || projectPath;
    const result: RemoteAgentChanges = { version: 1, readOnly: true, agentId, observedAt: Date.now(), scope: query.scope, state: 'ok', branch: null, base: null, sessionId, turnId: null, live: true, shared: false,
      files: [], totalFiles: 0, offset: query.offset ?? 0, nextOffset: null, uncompared: 0, skippedLarge: [], skippedRepos: [], skippedOmitted: 0 };
    // A failed/pending launch's requested cwd is display metadata, not a new
    // filesystem read authority. Only its created-runtime observation can bind it.
    const folderUnconfirmed = !!quick && !quickFolder;
    const scope = isDispatcherIdentityAgentId(agentId) || folderUnconfirmed ? null : await checked(readOnlyRepositoryScope(cwd, projectPath));
    const root = scope?.root ?? null;
    const scopePrefix = scope?.prefix || undefined;
    let head: string | null = null;
    let comparison: ReadOnlyComparison | undefined;
    const git = async (args: string[]) => (await checked(readOnlyGit(root!, args))).toString().trim();
    const probe = async (args: string[]) => {
      try { return await git(args); }
      catch (error) { if (error instanceof ReadOnlyGitError && error.code === 1) return null; throw error; }
    };
    if (isDispatcherIdentityAgentId(agentId) || folderUnconfirmed) result.state = 'unsupported';
    else if (!root) result.state = 'not-git';
    else {
      head = await probe(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
      result.branch = await probe(['symbolic-ref', '--quiet', '--short', 'HEAD']) || head?.slice(0, 8) || null;
      if (query.scope === 'branch') {
        const defaultRef = await probe(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
        const names = defaultRef ? [defaultRef.replace(/^origin\//, '')] : ['main', 'master'];
        let from: string | null = null;
        for (const name of names) {
          const bases: string[] = [];
          for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
            const commit = await probe(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
            if (commit && head) { const base = await probe(['merge-base', head, commit]); if (base) bases.push(base); }
          }
          if (bases.length) {
            from = bases[0];
            if (bases[1] && bases[1] !== from && await probe(['merge-base', '--is-ancestor', from, bases[1]]) !== null) from = bases[1];
            result.base = safeText(name); break;
          }
        }
        if (from) comparison = { root, from, identity: `${agentId}:${nonce ?? ''}:${query.scope}`, ...(scopePrefix && { prefix: scopePrefix }) };
        else result.state = 'no-base';
      } else if (quick && !sessionId || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(agentId) || agentId.includes('..') || agentId.endsWith('.') || agentId.endsWith('.lock')) result.state = 'unsupported';
      else {
        const prefix = `refs/clubhouse/checkpoints/${agentId}/`;
        const rows = (await git(['for-each-ref', '--sort=creatordate', '--count=301', '--format=%(refname)%09%(objectname)', prefix])).split('\n').filter(Boolean);
        if (rows.length > 300) throw new Error('checkpoint_inventory_limit');
        const refs = rows.map((line) => {
          const [name, commit] = line.split('\t');
          const parts = name.slice(prefix.length).split('/');
          if (!name.startsWith(prefix) || parts.length !== 3 || !/^[a-f0-9]{40,64}$/.test(commit)) throw new Error('checkpoint_inventory_invalid');
          return { sessionId: parts[0], turnId: parts[1], phase: parts[2], commit };
        });
        const starts = refs.filter((r) => r.phase === 'start' && (!sessionId || r.sessionId === sessionId));
        const selectedSession = sessionId ?? starts[starts.length - 1]?.sessionId ?? null;
        const turns = starts.filter((r) => r.sessionId === selectedSession);
        const start = query.scope === 'session' ? turns[0] : turns[turns.length - 1];
        if (!start) result.state = 'no-checkpoint';
        else {
          result.sessionId = selectedSession;
          result.turnId = query.scope === 'turn' ? start.turnId : null;
          const end = query.scope === 'turn' ? refs.find((r) => r.sessionId === selectedSession && r.turnId === start.turnId && r.phase === 'end')?.commit : undefined;
          result.live = !end;
          result.shared = refs.some((r) => r.sessionId === selectedSession && (query.scope !== 'turn' || r.turnId === start.turnId) && r.phase === 'shared');
          comparison = { root, from: start.commit, to: end, identity: `${agentId}:${nonce ?? ''}:${query.scope}:${selectedSession}:${result.turnId ?? ''}`, ...(scopePrefix && { prefix: scopePrefix }) };
          for (const commit of [start.commit, ...(end ? [end] : [])]) {
            const message = await git(['show', '-s', '--format=%B', commit]);
            for (const line of message.split('\n')) {
              const list = line.startsWith('Skipped-large: ') ? result.skippedLarge : line.startsWith('Skipped-repo: ') ? result.skippedRepos : null;
              if (!list) continue;
              try {
                const value: unknown = JSON.parse(line.slice(line.indexOf(': ') + 2));
                if (typeof value !== 'string') throw new Error('invalid');
                if (scopePrefix && !value.startsWith(`${scopePrefix}/`)) continue;
                const label = safeText(value);
                if (!list.includes(label)) { if (list.length < 50) list.push(label); else result.skippedOmitted++; }
              }
              catch { throw new Error('checkpoint_skip_evidence_invalid'); }
            }
          }
        }
      }
      if (comparison) Object.assign(result, await checked(readOnlyRepositoryChanges(comparison, query, authorized)));
    }
    if (!authorized()) return refused();
    if (target) {
      const finalTarget = await checked(resolveAgentConfigTarget(agentId, undefined, { strict: true }));
      if (finalTarget.agent.id !== agentId || isDisposedAgent(finalTarget.agent) || finalTarget.project.path !== target.project.path || finalTarget.agent.worktreePath !== target.agent.worktreePath) return { status: 409, body: { error: 'agent_target_changed' } };
    }
    if (scope) {
      const finalScope = await checked(readOnlyRepositoryScope(cwd, projectPath));
      if (!finalScope || finalScope.root !== scope.root || finalScope.prefix !== scope.prefix) return { status: 409, body: { error: 'agent_target_changed' } };
    }
    if (root && await probe(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) !== head) return { status: 409, body: { error: 'agent_run_or_branch_changed' } };
    const current = agentRegistry.get(agentId);
    if (current !== registration || current?.nonce !== nonce || current?.runtime !== runtimeKind || isAgentRunning(agentId) !== running
      || quick && quickRuntimeIsCurrent(quick.run, current) !== quickBound
      || running && !registration && runtime?.kind !== 'chat'
      || runtime?.kind === 'chat' && (getAgentRuntime(agentId) !== runtime || runtime.getSessionId?.() !== sessionId || (runtime.getNativeSessionId?.() ?? null) !== nativeSessionId)) return { status: 409, body: { error: 'agent_run_or_branch_changed' } };
    if (!authorized()) return refused();
    // No awaits after this witness: sleeping agents have no runtime/nonce to attest continued membership.
    if (targetWitness && !targetWitness.current()) return { status: 409, body: { error: 'agent_target_changed' } };
    result.observedAt = Date.now();
    while (Buffer.byteLength(JSON.stringify(result)) > REMOTE_CHANGES_MAX_BYTES && (result.skippedLarge.length || result.skippedRepos.length)) {
      (result.skippedLarge.length >= result.skippedRepos.length ? result.skippedLarge : result.skippedRepos).pop(); result.skippedOmitted++;
    }
    if (!isRemoteAgentChanges(result, agentId, query) || Buffer.byteLength(JSON.stringify(result)) > REMOTE_CHANGES_MAX_BYTES) throw new Error('changes_contract_limit');
    return { status: 200, body: result };
  } catch (error) {
    if (!authorized()) return refused();
    return error instanceof AgentConfigTargetNotFoundError ? { status: 404, body: { error: 'agent_not_found' } }
      : { status: 500, body: { error: 'changes_evidence_unreadable' } };
  } finally { inFlight.delete(agentId); }
}
