import type { ReactNode } from 'react';
import { accessLabel, type AccessLevel } from '../../../../shared/agent-access';
import { hasExecutionPolicy } from '../../../../shared/execution-policy';
import { providerDescriptor } from '../../../../shared/providers/descriptors';
import { AccessSelect, accessHelp } from '../AccessSelect';
import { Field, inputClass, SectionHeading, selectClass } from '../agentSettingsUi';
import { ContextWindowSelect, contextWindowHelp, formatContextChoice } from '../ContextWindowField';
import { ExecutionPolicyFields } from '../ExecutionPolicyFields';
import { SaveErrorLine } from './SaveErrorLine';
import type { AgentCli } from './useAgentCli';
import type { RuntimeSettings } from './useRuntimeSettings';

/** What the running session reports about itself. */
export interface RuntimeSession {
  level?: AccessLevel | null;
  provider?: string;
  cliVersion?: string | null;
}

export function RuntimeFields({ runtime, cli, isRunning, managed, remote, session, effortField, handshakeRetry }: {
  runtime: RuntimeSettings;
  cli: AgentCli;
  isRunning: boolean;
  managed: boolean;
  /** The agent lives on another machine, whose policy is set there. */
  remote: boolean;
  session?: RuntimeSession;
  /** A managed agent's effort, under its model. */
  effortField?: ReactNode;
  /** The offer to try Chat again, under the view. */
  handshakeRetry?: ReactNode;
}) {
  const stopFirst = isRunning ? 'Put the agent to sleep to change this' : undefined;
  const { locked, access, executionPolicy, contextOptions, contextWindow, contextWindowNotice } = runtime;
  const onlyCli = cli.info || cli.options[0];
  return (
    <>
      <SectionHeading title="Runtime" sub={managed && isRunning ? 'Applies when it restarts' : 'Applied on the next wake'} />
      {cli.options.length > 1 ? (
        <Field label="Runs on" htmlFor="agent-settings-orchestrator">
          <select
            id="agent-settings-orchestrator"
            value={cli.id}
            onChange={(e) => void runtime.requestCliChange(e.target.value)}
            disabled={isRunning}
            title={stopFirst}
            className={selectClass}
          >
            {cli.options.map((o) => (
              <option key={o.id} value={o.id} disabled={cli.availability[o.id]?.available === false}>
                {o.displayName}{cli.availability[o.id]?.available === false ? ' (unavailable)' : ''}
              </option>
            ))}
          </select>
        </Field>
      ) : onlyCli ? (
        <Field label="Runs on">
          <span className="text-xs text-ctp-subtext1">{onlyCli.displayName}</span>
        </Field>
      ) : null}
      <Field label="Model" htmlFor="agent-settings-model">
        {runtime.modelChoice === 'custom' && (
          <input
            type="text"
            aria-label="Custom model"
            value={runtime.customModel}
            onChange={(e) => runtime.editCustomModel(e.target.value)}
            onBlur={runtime.saveCustomModel}
            onKeyDown={(e) => { if (e.key === 'Enter') runtime.saveCustomModel(); }}
            placeholder="e.g. claude-opus-4-6"
            disabled={locked}
            spellCheck={false}
            className={`${inputClass} w-44`}
          />
        )}
        <select
          id="agent-settings-model"
          value={runtime.modelChoice}
          onChange={(e) => runtime.chooseModel(e.target.value)}
          disabled={locked}
          title={locked ? stopFirst : undefined}
          className={selectClass}
        >
          {cli.models.map((opt) => (
            <option key={opt.id} value={opt.id}>{opt.label}</option>
          ))}
          <option value="custom">Custom...</option>
        </select>
        <SaveErrorLine status={runtime.modelStatus} />
      </Field>
      {effortField}
      <Field label={contextOptions?.label ?? 'Context'} help={contextWindowHelp(contextOptions)} htmlFor="agent-settings-context">
        {/* Locked while it runs, the saved choice is enough and the CLI's catalog isn't read. */}
        {locked ? (
          <span title={stopFirst} data-testid="agent-settings-context-saved">
            {contextWindow ? `${formatContextChoice(contextWindow)} on the next start` : 'CLI default'}
          </span>
        ) : (
          <ContextWindowSelect
            id="agent-settings-context"
            options={contextOptions}
            value={contextWindow}
            disabled={runtime.contextWindowStatus?.pending}
            className={selectClass}
            onChange={(v) => void runtime.chooseContextWindow(v)}
          />
        )}
        {runtime.contextWindowStatus && <p role="status" className="mt-1">{runtime.contextWindowStatus.text}</p>}
        {contextWindowNotice && <p className="text-ctp-subtext0 mt-1" data-testid="agent-settings-context-notice">{contextWindowNotice}</p>}
      </Field>
      {runtime.viewOffered && (
        <Field label="View" help="Chat or Terminal for this agent. Overrides the setting for its CLI." htmlFor="agent-settings-runtime">
          <select
            id="agent-settings-runtime"
            aria-label="View"
            value={runtime.view}
            onChange={(e) => runtime.chooseView(e.target.value as RuntimeSettings['view'])}
            disabled={isRunning || runtime.viewStatus?.pending || !runtime.viewReady}
            title={stopFirst}
            className={selectClass}
          >
            <option value="">CLI default</option>
            <option value="chat">Chat</option>
            <option value="terminal">Terminal</option>
          </select>
          {runtime.viewLoadFailed && <p role="alert" className="text-ctp-error mt-1">Couldn't load the saved view. <button type="button" onClick={runtime.reloadView}>Retry loading view</button></p>}
          <SaveErrorLine status={runtime.viewStatus} />
        </Field>
      )}
      {handshakeRetry}
      <Field
        label="Access"
        htmlFor="agent-settings-access"
        help={Boolean(providerDescriptor(cli.id)?.independentExecutionPolicy) && hasExecutionPolicy(executionPolicy)
          ? 'The independent policy choices below override this level’s defaults. Plan prevents changes through its read-only default; a broader sandbox can allow changes.'
          : cli.permissionsSupported ? `${accessHelp(access)} Where it starts. The chat composer offers a saved change or Just this session.` : `Set by ${cli.name}.`}
        testId="agent-settings-access"
      >
        <AccessSelect
          id="agent-settings-access"
          value={access}
          onChange={(level) => void runtime.chooseAccess(level)}
          providerId={cli.id}
          runtime={runtime.accessRuntime}
          disabled={locked || !cli.permissionsSupported || runtime.accessStatus?.pending}
          className={selectClass}
        />
        {isRunning && session && <p className="mt-1">Current session: {session.level ? accessLabel(session.level) : 'Unknown'}. Saved default: {accessLabel(access)}.</p>}
        {runtime.accessStatus && <p role="status" className="mt-1">{runtime.accessStatus.text}</p>}
      </Field>
      <ExecutionPolicyFields value={executionPolicy} provider={cli.id} runtime={runtime.viewOffered ? runtime.accessRuntime : 'terminal'} version={session?.provider === cli.id ? session.cliVersion ?? undefined : undefined}
        disabled={locked || runtime.executionPolicyStatus?.pending || remote} className={selectClass}
        onChange={runtime.changeExecutionPolicy} />
      <SaveErrorLine status={runtime.executionPolicyStatus} />
    </>
  );
}
