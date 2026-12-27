/**
 * The Orchestration card in Agent details (#2232, decided 18 October): the
 * "Let this agent orchestrate" switch in its header, and the policy beside
 * the chat. The same controls are on the agent's Helpers settings page. Off
 * with helpers opens the keep / dispose / cancel dialog.
 */

import type { ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { textRole } from '../../../components/typography';
import { Toggle } from '../../../components/Toggle';
import { SELECT_CLASS } from '../details/AutoSleepRow';
import { CardNote, CardRow, DetailsCard } from '../details/DetailsCard';
import { CONTROL_LABELS, controlHelp } from './helper-model';
import { openHelpersSettings, type OrchestrationState } from './orchestration-hooks';
import { AutoHelpersHelp, CROSS_PROJECT_HELP, usePolicyControls } from './OrchestrationFields';

const NUMBER_CLASS = `h-6 w-14 px-1.5 rounded-md border border-surface-1 bg-ctp-crust ${textRole.control} focus-ring disabled:opacity-50`;
const LINK_CLASS = 'text-ctp-link hover:underline cursor-pointer focus-ring rounded-sm';

/** The card's one-line answer. */
export function orchestrateSummary(orch: Pick<OrchestrationState, 'policy'>): string {
  const p = orch.policy;
  if (!p) return '';
  if (!p.orchestrate) return 'off';
  return `${CONTROL_LABELS[p.control].toLowerCase()} · up to ${p.maxHelpers}`;
}

/** A control with its note under it. `id` names the control for a hidden label; the switches carry their own. */
function PolicyRow({ label, id, note, children }: { label: string; id?: string; note: ReactNode; children: ReactNode }) {
  return (
    <CardRow label={label}>
      <span className="flex flex-col items-start gap-1">
        {id && <label htmlFor={id} className="sr-only">{label}</label>}
        {children}
        {note}
      </span>
    </CardRow>
  );
}

export function OrchestrateCard({ agent, projectPath, orch, open, onToggle, children }: {
  agent: Agent;
  projectPath: string;
  orch: OrchestrationState;
  open: boolean;
  onToggle: () => void;
  children?: ReactNode;
}) {
  // Connecting to the Dispatcher is its own Details card now (#3049).
  const { policy, saving } = orch;
  const { ids, countError, ceiling, running, accessHelp, fields, turnOffDialog } = usePolicyControls({
    agent, projectPath, orch, testId: 'orchestrate', selectClass: SELECT_CLASS, countClass: NUMBER_CLASS,
  });

  return (
    <>
      <DetailsCard
        id="orchestrate"
        title="Orchestration"
        summary={orchestrateSummary(orch)}
        open={open}
        onToggle={onToggle}
        action={policy ? (
          <Toggle
            checked={policy.orchestrate}
            disabled={saving}
            onChange={(on) => void orch.setOrchestrate(on)}
            aria-label={`Let ${agent.name} orchestrate`}
            data-testid="orchestrate-toggle"
          />
        ) : undefined}
      >
        {!policy ? (
          <CardNote>Couldn’t read this agent’s orchestration settings.</CardNote>
        ) : !policy.orchestrate ? (
          <CardNote>Turn this on to give {agent.name} the tools to start, message and delete helper agents.</CardNote>
        ) : (
          <>
            <PolicyRow label="Helper access" id={ids.access} note={<span className="text-ctp-overlay1" data-testid="orchestrate-access-note">{accessHelp}</span>}>
              {fields?.access}
            </PolicyRow>
            <PolicyRow label="Approvals" id={ids.control} note={<span className="text-ctp-overlay1">{controlHelp(policy.control, agent.name)}</span>}>
              {fields?.control}
            </PolicyRow>
            <PolicyRow label="Helpers at once" id={ids.count} note={(
              <span className={countError ? 'text-ctp-error' : 'text-ctp-overlay1'} data-testid="orchestrate-max-helpers-note">
                {countError ?? (
                  <>
                    Up to {ceiling}, your app-wide limit. Change it in{' '}
                    <button type="button" className={LINK_CLASS} onClick={openHelpersSettings} data-testid="orchestrate-open-helpers-settings">
                      Settings → Helpers
                    </button>.
                  </>
                )}
              </span>
            )}>
              {fields?.count}
            </PolicyRow>
            <PolicyRow label="Cross-project helpers" note={<span className="text-ctp-overlay1">{CROSS_PROJECT_HELP}</span>}>{fields?.crossProject}</PolicyRow>
            <PolicyRow label="Smart routing" note={<span className="text-ctp-overlay1"><AutoHelpersHelp /></span>}>{fields?.auto}</PolicyRow>
          </>
        )}
        {orch.note
          ? <CardNote><span data-testid="orchestrate-note">{orch.note}</span></CardNote>
          : policy?.orchestrate && !running && (
            <CardNote><span data-testid="orchestrate-note">The helper tools appear the next time {agent.name} starts.</span></CardNote>
          )}
        {orch.error && <p className={`pr-3.5 pl-[33px] pb-1.5 ${textRole.error}`} role="alert" data-testid="orchestrate-error">{orch.error}</p>}
        {children}
      </DetailsCard>
      {turnOffDialog}
    </>
  );
}
