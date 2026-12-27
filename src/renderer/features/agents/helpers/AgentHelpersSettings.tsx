/**
 * The agent's Helpers settings page (#2232, mockup "Settings"): the same
 * orchestration switches as the Orchestration card beside the chat. Each control
 * saves on its own, like the card, so this page never joins the save bar.
 */

import { useId, type ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { textRole } from '../../../components/typography';
import { Toggle } from '../../../components/Toggle';
import { Field, SectionHeading, inputClass, selectClass } from '../agentSettingsUi';
import { controlHelp } from './helper-model';
import { useOrchestration } from './orchestration-hooks';
import { AutoHelpersHelp, CROSS_PROJECT_HELP, usePolicyControls } from './OrchestrationFields';

export function AgentHelpersSettings({ agent, projectPath, helperDefaults }: {
  agent: Agent;
  projectPath: string | undefined;
  /** More rows under "Defaults for new helpers" (a managed agent's helper template). */
  helperDefaults?: ReactNode;
}) {
  const orch = useOrchestration(projectPath, agent);
  const toggleId = useId();
  // Connecting to the Dispatcher is the Dispatcher card in Details now (#3049).
  const { policy, saving } = orch;
  const { ids, countError, ceiling, accessHelp, fields, turnOffDialog } = usePolicyControls({
    agent, projectPath, orch, testId: 'settings-orchestrate', selectClass, countClass: `${inputClass} w-[70px]`,
  });

  if (!projectPath || !policy) {
    return <p className={`mt-3 ${textRole.body} text-ctp-subtext1`} data-testid="agent-helpers-settings-unavailable">Couldn’t read {agent.name}’s orchestration settings.</p>;
  }

  return (
    <div data-testid="agent-helpers-settings">
      <SectionHeading title="Orchestrating" />
      <Field
        label="Let this agent orchestrate"
        htmlFor={toggleId}
        help="Adds the helper and connection tools to its Clubhouse MCP. Turning it off while it has helpers asks what to do with them."
      >
        <Toggle
          id={toggleId}
          checked={policy.orchestrate}
          disabled={saving}
          onChange={(on) => void orch.setOrchestrate(on)}
          aria-label={`Let ${agent.name} orchestrate`}
          data-testid="settings-orchestrate-toggle"
        />
      </Field>
      {orch.note && <p className={`py-1.5 ${textRole.help}`} data-testid="settings-orchestrate-note">{orch.note}</p>}
      <Field label="Approvals" htmlFor={ids.control} help={controlHelp(policy.control, agent.name)}>
        {fields?.control}
      </Field>
      <Field
        label="Helpers at once"
        htmlFor={ids.count}
        help={<span className={countError ? 'text-ctp-error' : undefined}>{countError ?? `Running helpers count against your plan limits. Up to ${ceiling}, the app-wide limit.`}</span>}
      >
        {fields?.count}
      </Field>
      {policy.orchestrate && (
        <Field label="Cross-project helpers" htmlFor={ids.crossProject} help={CROSS_PROJECT_HELP}>
          {fields?.crossProject}
        </Field>
      )}
      {policy.orchestrate && (
        <Field label="Smart routing" htmlFor={ids.auto} help={<AutoHelpersHelp />}>
          {fields?.auto}
        </Field>
      )}
      <SectionHeading title="Defaults for new helpers" />
      <Field
        label="Access"
        htmlFor={ids.access}
        help={`Never more than ${agent.name}. Same as ${agent.name} includes Full access when ${agent.name} has it. ${accessHelp}`}
      >
        {fields?.access}
      </Field>
      {helperDefaults}
      {orch.error && <p className={`py-1.5 ${textRole.error}`} role="alert" data-testid="settings-orchestrate-error">{orch.error}</p>}

      {turnOffDialog}
    </div>
  );
}
