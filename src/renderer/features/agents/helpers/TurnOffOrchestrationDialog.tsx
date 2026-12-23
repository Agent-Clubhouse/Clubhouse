/**
 * Turning orchestration off while the agent has helpers (#2232, decided 18
 * October): keep them as normal agents, dispose them, or cancel. Disposing
 * runs #2241's checks for every helper first. When work would be lost the
 * dialog lists it and offers "Dispose anyway"; a helper whose checks couldn't
 * run can never be forced, so then only Keep and Cancel remain.
 *
 * Helpers in other projects (#2512) are listed with their project's name,
 * and every project holding one is reloaded after the choice.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Agent, DurableAgentConfig, HelperDisposeBlock } from '../../../../shared/types';
import type {
  HelperProjectGroup,
  OrchestrationOffChoice,
  ResolvedOrchestrationPolicy,
  TurnOffOrchestrationResult,
} from '../../../../shared/orchestration-policy';
import { Modal } from '../../../components/Modal';
import { Button } from '../../../components/Button';
import { useAgentStore } from '../../../stores/agentStore';
import { useProjectStore } from '../../../stores/projectStore';
import { HELPER_STATE_LABEL, checkLines, helperState, plainFailure, plural } from './helper-model';
import { joinNames } from '../../../../shared/join-names';
import { reloadProjectAgents, sameProjectPath } from './orchestration-hooks';
import { CheckList } from './CheckList';

export interface RemoteTurnOffTarget {
  satelliteId: string;
  projectId: string;
  agentId: string;
  helpers?: Array<{ projectId?: string; projectName?: string; config: DurableAgentConfig }>;
}

interface Props {
  agent: Pick<Agent, 'id' | 'name' | 'projectId'>;
  projectPath: string;
  helperIds: string[];
  /** The helpers by the project they're in. Defaults to all of them in `projectPath`. */
  helperProjects?: HelperProjectGroup[];
  remoteTarget?: RemoteTurnOffTarget;
  /** Closed: `policy` is set when orchestration went off. */
  onDone: (policy?: ResolvedOrchestrationPolicy) => void;
}

type Phase =
  | { kind: 'choose' }
  | { kind: 'working'; choice: OrchestrationOffChoice; force: boolean }
  | { kind: 'blocked'; blocked: HelperDisposeBlock[]; message: string }
  | { kind: 'failed'; message: string }
  /** Orchestration went off, but some helpers couldn't be settled. */
  | { kind: 'partial'; policy: ResolvedOrchestrationPolicy; message: string };

/** Main's reason for one helper in words; raw git or file-system output stays in the log. */
function failureReason(reason: string): string {
  return plainFailure(reason, 'an error, details in the log').text;
}

/** "a has", "a and b have", "3 helpers have": names up to two, a count past that. */
function subject(names: string[], one: string, many: string): string {
  if (names.length <= 2) return `${joinNames(names)} ${names.length === 1 ? one : many}`;
  return `${names.length} helpers ${many}`;
}

/**
 * Why nothing was disposed, counting work at risk and checks that couldn't
 * run separately, since only the first can be forced.
 */
export function blockedSummary(blocked: readonly HelperDisposeBlock[]): string {
  const unchecked = blocked.filter((b) => !!b.checks.error).map((b) => b.name);
  const atRisk = blocked.filter((b) => !b.checks.error).map((b) => b.name);
  const parts: string[] = [];
  if (atRisk.length > 0) parts.push(`${subject(atRisk, 'has', 'have')} work that deleting would lose`);
  if (unchecked.length > 0) parts.push(`${subject(unchecked, 'couldn’t be checked', 'couldn’t be checked')}`);
  return `${parts.join(' and ')}, so nothing was deleted and orchestration is still on.`;
}

interface ListedHelper {
  config: DurableAgentConfig;
  /** The project's name when the helper is in another project than the agent. */
  projectName?: string;
}

export function TurnOffOrchestrationDialog({ agent, projectPath, helperIds, helperProjects, remoteTarget, onDone }: Props) {
  const rail = useAgentStore((s) => s.agents);
  const projects = useProjectStore((s) => s.projects);
  const [helpers, setHelpers] = useState<ListedHelper[]>(() =>
    remoteTarget
      ? (remoteTarget.helpers ?? []).map((entry) => ({
          config: entry.config,
          ...(entry.projectId !== remoteTarget.projectId && entry.projectName ? { projectName: entry.projectName } : {}),
        }))
      : [],
  );
  const [phase, setPhase] = useState<Phase>({ kind: 'choose' });
  const groups = useMemo(
    () => (helperProjects && helperProjects.length > 0 ? helperProjects : [{ projectPath, helperIds }]),
    [helperProjects, projectPath, helperIds],
  );
  const projectFor = useCallback(
    (p: string) => projects.find((proj) => sameProjectPath(proj.path, p)),
    [projects],
  );

  useEffect(() => {
    if (remoteTarget) {
      setHelpers((remoteTarget.helpers ?? []).map((entry) => ({
        config: entry.config,
        ...(entry.projectId !== remoteTarget.projectId && entry.projectName ? { projectName: entry.projectName } : {}),
      })));
      return;
    }
    let alive = true;
    Promise.all(groups.map(async (group): Promise<ListedHelper[]> => {
      const home = sameProjectPath(group.projectPath, projectPath);
      const project = home ? undefined : projectFor(group.projectPath);
      try {
        const list: DurableAgentConfig[] = await window.clubhouse.agent.listDurable(group.projectPath);
        return (list ?? [])
          .filter((c) => group.helperIds.includes(c.id))
          .map((config) => ({ config, ...(!home && { projectName: project?.displayName || project?.name || group.projectPath }) }));
      } catch {
        // telemetry-exempt: the dialog still works with the count alone.
        return [];
      }
    })).then((lists) => { if (alive) setHelpers(lists.flat()); });
    return () => { alive = false; };
  }, [groups, projectPath, projectFor, remoteTarget]);

  /** Reload the rail of every project holding one of the helpers, the agent's own first. */
  const reloadAll = async (disposedIds: readonly string[] = []) => {
    if (remoteTarget) return;
    await reloadProjectAgents(agent.projectId, projectPath, disposedIds);
    for (const group of groups) {
      if (sameProjectPath(group.projectPath, projectPath)) continue;
      const project = projectFor(group.projectPath);
      if (project) await reloadProjectAgents(project.id, project.path);
    }
  };

  const working = phase.kind === 'working';
  const count = helperIds.length;

  const cancel = () => {
    if (working) return;
    if (phase.kind === 'partial') { onDone(phase.policy); return; }
    // Nothing changes on cancel; main is told so it can drop anything held for the choice.
    const cancelCall = remoteTarget
      ? () => window.clubhouse.annexClient.agentTurnOffOrchestration(remoteTarget.satelliteId, remoteTarget.projectId, remoteTarget.agentId, 'cancel')
      : () => window.clubhouse.agent.turnOffOrchestration(projectPath, agent.id, 'cancel');
    void Promise.resolve().then(cancelCall).catch(() => {
      // Cancelling changes nothing, so a failed call has nothing to undo.
    });
    onDone();
  };

  const run = async (choice: 'keep' | 'dispose', force = false) => {
    setPhase({ kind: 'working', choice, force });
    let result: TurnOffOrchestrationResult;
    try {
      result = remoteTarget
        ? await window.clubhouse.annexClient.agentTurnOffOrchestration(remoteTarget.satelliteId, remoteTarget.projectId, remoteTarget.agentId, choice, force || undefined)
        : await window.clubhouse.agent.turnOffOrchestration(projectPath, agent.id, choice, force || undefined);
    } catch (err) {
      // telemetry-exempt: the thrown message is shown in the dialog. The outcome may be partial: helper stops or releases can precede the rejection, and a remote request may have applied.
      setPhase({ kind: 'failed', message: `${(err instanceof Error ? err.message : String(err)).replace(/\.$/, '')}. Some helpers may already have been stopped or released.` });
      try {
        await reloadAll();
      } catch {
        // telemetry-exempt: best-effort refresh after a failed turn-off; the failure is already shown.
      }
      return;
    }
    if (result.ok) {
      await reloadAll(choice === 'dispose' ? result.helperIds ?? [] : []);
      onDone(result.policy);
      return;
    }
    // Some helpers may have gone before one failed; the rail drops those.
    if (choice === 'dispose' && (result.helperIds?.length ?? 0) > 0) {
      await reloadAll(result.helperIds);
    }
    // Off even so: main turned orchestration off and only some helpers failed.
    if (result.policy && !result.policy.orchestrate) {
      if (choice !== 'dispose' || !result.helperIds?.length) await reloadAll();
      const names = result.failed?.map((f) => `${f.name} (${failureReason(f.reason)})`);
      setPhase({
        kind: 'partial',
        policy: result.policy,
        message: names?.length
          ? `Orchestration is off, but ${names.join(', ')} couldn’t be settled and ${names.length === 1 ? 'stays as it was' : 'stay as they were'}.`
          // Main's message already starts "Orchestration is off, but".
          : /^Orchestration is off/.test(result.message)
            ? `${result.message.replace(/\.$/, '')}.`
            : `Orchestration is off, but some helpers couldn’t be settled (${result.message}).`,
      });
      return;
    }
    if (result.blocked && result.blocked.length > 0) {
      setPhase({ kind: 'blocked', blocked: result.blocked, message: result.message });
    } else {
      const failed = result.failed?.map((f) => `${f.name} (${failureReason(f.reason)})`).join(', ');
      setPhase({ kind: 'failed', message: failed ? `${result.message}. ${failed} couldn’t be deleted.` : result.message });
    }
  };

  const blocked = phase.kind === 'blocked' ? phase.blocked : [];
  // Force overrides work at risk only, never a check that couldn't run.
  const forceable = blocked.length > 0 && blocked.every((b) => !b.checks.error);

  let footer;
  if (phase.kind === 'partial') {
    footer = <Button kind="primary" onClick={() => onDone(phase.policy)} data-testid="turn-off-close">Close</Button>;
  } else if (phase.kind === 'blocked') {
    footer = (
      <>
        <Button kind="quiet" onClick={cancel} data-testid="turn-off-cancel">Cancel</Button>
        <Button kind="ghost" onClick={() => void run('keep')} data-testid="turn-off-keep">Keep helpers as normal agents</Button>
        {forceable && <Button kind="danger-solid" onClick={() => void run('dispose', true)} data-testid="turn-off-force">Delete anyway</Button>}
      </>
    );
  } else {
    footer = (
      <>
        <Button kind="quiet" onClick={cancel} disabled={working} data-testid="turn-off-cancel">Cancel</Button>
        <Button kind="ghost" onClick={() => void run('dispose')} disabled={working} data-testid="turn-off-dispose">
          {working && phase.choice === 'dispose' ? 'Deleting…' : 'Delete helpers'}
        </Button>
        <Button kind="primary" onClick={() => void run('keep')} disabled={working} data-testid="turn-off-keep">
          {working && phase.choice === 'keep' ? 'Keeping…' : 'Keep helpers as normal agents'}
        </Button>
      </>
    );
  }

  return (
    <Modal open onClose={cancel} title={`Stop ${agent.name} orchestrating?`} width="w-[520px]" testId="turn-off-orchestration" footer={footer}>
      {phase.kind === 'partial' ? (
        <p className="text-[13px] text-ctp-subtext1 leading-normal" role="alert" data-testid="turn-off-partial">{phase.message}</p>
      ) : phase.kind === 'blocked' ? (
        <div className="flex flex-col gap-3 text-[13px] text-ctp-subtext1 leading-normal">
          <p data-testid="turn-off-blocked-summary">{blockedSummary(blocked)}</p>
          <ul className="flex flex-col gap-2" data-testid="turn-off-blocked">
            {blocked.map((b) => (
              <li key={b.agentId}>
                <div className="text-ctp-text font-medium">{b.name}</div>
                <CheckList lines={checkLines(b.checks).filter((l) => l.kind === 'risk' || l.kind === 'failed')} />
              </li>
            ))}
          </ul>
          <p className="text-xs text-ctp-overlay1" data-testid="turn-off-blocked-note">
            {forceable
              ? 'Delete anyway deletes this work along with the helpers’ folders.'
              : 'A helper that couldn’t be checked can’t be deleted. Keep the helpers, or cancel and try again once the check can run.'}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-[13px] text-ctp-subtext1 leading-normal">
          <p>
            {agent.name} has {plural(count, 'helper', 'helpers')}. Turning this off removes its helper and connection tools,
            so it can no longer start, message or delete {count === 1 ? 'it' : 'them'}.
          </p>
          {helpers.length > 0 && (
            <ul className="flex flex-col gap-1 text-xs" data-testid="turn-off-helpers">
              {helpers.map(({ config: h, projectName }) => (
                <li key={h.id} className="flex items-center gap-2">
                  <span className="text-ctp-text">{h.name}</span>
                  <span className="text-ctp-overlay1">
                    {HELPER_STATE_LABEL[helperState(h, remoteTarget ? undefined : rail[h.id])].toLowerCase()}
                    {projectName && <span data-testid="turn-off-helper-project">, in {projectName}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-ctp-overlay1">
            Keeping clears the parent link and leaves {count === 1 ? 'it running or asleep as it is' : 'them running or asleep as they are'}.
            Deleting {count === 1 ? 'stops it and deletes its folder' : 'stops them and deletes their folders'}, after checking that no work would be lost.
          </p>
          {phase.kind === 'failed' && <p className="text-xs text-ctp-error" role="alert" data-testid="turn-off-error">{phase.message}</p>}
        </div>
      )}
    </Modal>
  );
}
