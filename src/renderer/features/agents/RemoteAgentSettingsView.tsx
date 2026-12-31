import { isManagedCompatibilityReceipt, isManagedPluginCarryOverDiff } from '../../../shared/managed-compatibility-evidence';
import type { ManagedCompatibilityReceipt, ManagedPluginCarryOverDiff } from '../../../shared/managed-agents-types';
import { RemoteManagedSetup } from './RemoteManagedSetup';
import { RemoteAgentLaunchCatalog } from './RemoteAgentLaunchCatalog';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Agent, HelperInProject } from '../../../shared/types';
import type { ResolvedOrchestrationPolicy } from '../../../shared/orchestration-policy';
import { remoteCommand, remoteRead } from '../../services/remote-commands';
import { useAgentStore } from '../../stores/agentStore';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useRemoteComputerName } from './useRemoteComputerName';
import { textRole } from '../../components/typography';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { requestCloseAgentSettings, useAgentSettingsPages } from './agentSettingsPages';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { Field, inputClass, PageTitle, SectionHeading, selectClass } from './agentSettingsUi';
import { RemoteAgentHelperTemplate } from './RemoteAgentHelperTemplate';
import { IsolateMcpsField } from '../managed/settings-fields';
import { ExecutionPolicyFields } from './ExecutionPolicyFields';
import { SANDBOX_MODES, APPROVAL_POLICIES, type AgentSandbox, type AgentApprovalPolicy } from '../../../shared/execution-policy';
import type { MobileExecutionPolicyCapability, MobileMcpIsolationCapability } from '../../../shared/mobile-control';
import { useRemoteHumanLifetime, remoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { RemoteAgentIcon } from './RemoteAgentIcon';
import { RemoteAgentInstructions } from './RemoteAgentInstructions';
import { RemoteAgentProviderSkills } from './RemoteAgentProviderSkills';
import { RemoteAgentProviderMcp } from './RemoteAgentProviderMcp';
import { RemoteAgentPermissions } from './RemoteAgentPermissions';
import { AgentConfigRecoveryNotice } from './AgentConfigRecoveryNotice';
import { AgentGrantsSettings } from './AgentGrantsSettings';
import { TurnOffOrchestrationDialog } from './helpers/TurnOffOrchestrationDialog';
import { HandshakeRetry } from './HandshakeRetry';
import { isRecord } from '../../../shared/records';
import { errorText } from '../../../shared/error-text';

type Editable = 'always' | 'sleeping' | 'never';
type Setting = { value: string | number | boolean | null; editable: Editable; resolved?: string; choices?: Array<{ id: string; label: string }> };
const helperKeys = ['orchestrate', 'access', 'control', 'maxHelpers', 'crossProjectHelpers', 'connectToDispatcher', 'autoHelpers'] as const;
type HelperValue = string | number | boolean | null;
type Helpers = Record<typeof helperKeys[number], HelperValue> & { maxHelpersCap: number; controls: string[]; accessLevels: string[]; sources?: Record<string, string> };
type HelperDraft = Partial<Record<typeof helperKeys[number], HelperValue>>;
type Settings = { epoch?: string; executionPolicy?: MobileExecutionPolicyCapability; mcpIsolation?: MobileMcpIsolationCapability; agentId: string; sleeping: boolean; settings: Record<string, Setting>; orchestration: Helpers | null };
type Preview = { compatibility?: ManagedCompatibilityReceipt; carryOver?: ManagedPluginCarryOverDiff; agentId: string; provider: string; expectedState: string; canSave: boolean; blocked: string | null; settingsReset: string[]; nextStart: string };
const keys = ['name', 'color', 'emoji', 'model', 'runtime', 'access', 'idleSleep', 'contextWindow'] as const;
const policyKeys = ['sandbox', 'approvalPolicy'] as const;
type Draft = Partial<Record<typeof keys[number] | typeof policyKeys[number] | 'isolateMcps', string>>;
const labels: Record<typeof keys[number], string> = { name: 'Name', color: 'Color', emoji: 'Emoji', model: 'Model', runtime: 'View on next wake', access: 'Access on next wake', idleSleep: 'Auto-sleep', contextWindow: 'Context on next wake' };
function settingsFrom(value: unknown, agentId: string, projectId?: string): Settings {
  if (!isRecord(value) || value.agentId !== agentId || typeof value.sleeping !== 'boolean' || !isRecord(value.settings)) throw new Error('The host did not return editable settings for this agent.');
  const settings: Record<string, Setting> = {};
  for (const key of [...keys, 'orchestrator']) {
    const field = value.settings[key];
    if (!isRecord(field) || !['always', 'sleeping', 'never'].includes(String(field.editable)) || !(field.value === null || typeof field.value === 'string' || typeof field.value === 'number')) throw new Error('The host settings are incomplete. No defaults have been substituted.');
    if (field.resolved !== undefined && typeof field.resolved !== 'string') throw new Error('The host setting resolution is unavailable.');
    if (field.choices !== undefined && (!Array.isArray(field.choices) || !field.choices.every((choice) => isRecord(choice) && typeof choice.id === 'string' && typeof choice.label === 'string'))) throw new Error('The host setting choices are unavailable.');
    settings[key] = field as Setting;
  }
  let executionPolicy: MobileExecutionPolicyCapability | undefined;
  if (value.executionPolicy !== undefined) {
    if (!projectId || value.projectId !== projectId) throw new Error('The host settings do not match the selected registered project. Select the agent again.');
    const capability = value.executionPolicy;
    if (!isRecord(capability) || typeof capability.expectedState !== 'string' || !/^[a-f0-9]{48}$/.test(capability.expectedState) || capability.version !== 1 || typeof capability.provider !== 'string'
      || !['chat', 'terminal', 'headless'].includes(String(capability.runtime))
      || capability.cliVersion !== undefined && typeof capability.cliVersion !== 'string'
      || typeof value.epoch !== 'string' || !value.epoch || value.epoch.length > 128) throw new Error('The host execution-policy capability is incomplete. Reload settings.');
    for (const axis of policyKeys) {
      const field = value.settings[axis], choices = axis === 'sandbox' ? SANDBOX_MODES : APPROVAL_POLICIES;
      if (!isRecord(field) || !['always', 'sleeping', 'never'].includes(String(field.editable))
        || field.value !== null && !(choices as readonly unknown[]).includes(field.value)) throw new Error('The saved execution policy cannot be verified.');
      settings[axis] = field as Setting;
    }
    executionPolicy = capability as unknown as MobileExecutionPolicyCapability;
  }
  let orchestration: Helpers | null = null;
  if (value.orchestration != null) {
    const policy = value.orchestration;
    if (!isRecord(policy) || !['orchestrate', 'crossProjectHelpers', 'connectToDispatcher'].every((key) => typeof policy[key] === 'boolean')
      || !(policy.autoHelpers === null || typeof policy.autoHelpers === 'boolean') || typeof policy.access !== 'string' || typeof policy.control !== 'string'
      || typeof policy.maxHelpers !== 'number' || typeof policy.maxHelpersCap !== 'number'
      || !Array.isArray(policy.controls) || !policy.controls.every((choice) => typeof choice === 'string')
      || !Array.isArray(policy.accessLevels) || !policy.accessLevels.every((choice) => typeof choice === 'string')) throw new Error('The host helper policy is incomplete. No defaults have been substituted.');
    orchestration = policy as unknown as Helpers;
  }
  const isolation = value.settings.isolateMcps;
  if (isolation !== undefined) {
    if (!isRecord(isolation) || typeof isolation.value !== 'boolean' || !['always', 'never', 'sleeping'].includes(String(isolation.editable))) {
      throw new Error('The host MCP isolation setting could not be read.');
    }
    settings.isolateMcps = isolation as Setting;
  }
  let mcpIsolation: MobileMcpIsolationCapability | undefined;
  if (value.mcpIsolation !== undefined) {
    const capability = value.mcpIsolation;
    if (!settings.isolateMcps || !projectId || value.projectId !== projectId || !isRecord(capability) || capability.version !== 1
      || typeof capability.expectedState !== 'string' || !/^[a-f0-9]{48}$/.test(capability.expectedState)
      || typeof value.epoch !== 'string' || !value.epoch || value.epoch.length > 128) throw new Error('The host MCP isolation review is unavailable. Reload settings.');
    mcpIsolation = { version: 1, expectedState: capability.expectedState };
  }
  return { agentId, sleeping: value.sleeping, settings, orchestration, executionPolicy, mcpIsolation, ...(executionPolicy || mcpIsolation ? { epoch: value.epoch as string } : {}) };
}
const draftFrom = (value: Settings): Draft => Object.fromEntries([...keys, ...(value.executionPolicy ? policyKeys : []), ...(value.settings.isolateMcps ? ['isolateMcps'] : [])].map((key) => [key, String(value.settings[key].value ?? '')]));
const helpersFrom = (value: Settings): HelperDraft => value.orchestration ? Object.fromEntries(helperKeys.map((key) => [key, value.orchestration![key]])) : {};

/** Host values and host commands only. Never mount local filesystem/configuration hooks. */
export function RemoteAgentSettingsView({ agent }: { agent: Agent }) {
  const address = parseNamespacedId(agent.id);
  const host = useRemoteComputerName(agent.id) || 'the other computer';
  const [baseline, setBaseline] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [helperDraft, setHelperDraft] = useState<HelperDraft>({});
  const [provider, setProvider] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [turnOffHelpers, setTurnOffHelpers] = useState<HelperInProject[] | null>(null);
  const [instructionsDirty, setInstructionsDirty] = useState(false), [instructionsBusy, setInstructionsBusy] = useState(false);
  const [skillsDirty, setSkillsDirty] = useState(false), [skillsBusy, setSkillsBusy] = useState(false);
  const [mcpDirty, setMcpDirty] = useState(false), [mcpBusy, setMcpBusy] = useState(false);
  const [permissionsDirty, setPermissionsDirty] = useState(false), [permissionsBusy, setPermissionsBusy] = useState(false);
  const [managedDirty, setManagedDirty] = useState(false), [managedBusy, setManagedBusy] = useState(false);
  const sharedBusy = busy || !!turnOffHelpers || instructionsBusy || skillsBusy || mcpBusy || permissionsBusy || managedBusy || managedDirty;
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const satelliteId = address?.satelliteId;
  const agentId = address?.agentId;
  const projectAddress = parseNamespacedId(agent.projectId);
  const projectId = projectAddress?.satelliteId === satelliteId ? projectAddress?.agentId : undefined;
  const humanLifetime = useRemoteHumanLifetime(satelliteId ?? '');
  const humanCurrent = () => remoteHumanLifetime(satelliteId ?? '') === humanLifetime;
  useLayoutEffect(() => {
    const current = ++generation.current;
    setBaseline(null); setDraft({}); setHelperDraft({}); setProvider(''); setBusy(false); setTurnOffHelpers(null); setInstructionsDirty(false); setInstructionsBusy(false); setSkillsDirty(false); setSkillsBusy(false); setMcpDirty(false); setMcpBusy(false); setPermissionsDirty(false); setPermissionsBusy(false); setManagedDirty(false); setManagedBusy(false); setPreview(null); setNotice(null); setError(null);
    if (!satelliteId || !agentId) { setError('This remote agent does not have a valid host address. No changes have been saved.'); return; }
    remoteRead<unknown>(satelliteId, 'agent-settings', agentId).then((raw) => {
      const value = settingsFrom(raw, agentId, projectId);
      if (generation.current !== current || !humanCurrent()) return;
      setBaseline(value); setDraft(draftFrom(value)); setHelperDraft(helpersFrom(value)); setProvider(value.settings.orchestrator.resolved || String(value.settings.orchestrator.value || ''));
    }).catch((reason) => { if (generation.current === current && humanCurrent()) setError(errorText(reason)); });
    return () => { generation.current++; };
  }, [satelliteId, agentId, projectId, retry, humanLifetime]);
  const editable = (key: string) => !!baseline && (baseline.settings[key].editable === 'always' || baseline.settings[key].editable === 'sleeping' && baseline.sleeping);
  const dirty = !!baseline && ([...keys, ...(baseline.executionPolicy ? policyKeys : []), ...(baseline.settings.isolateMcps ? ['isolateMcps' as const] : [])].some((key) => draft[key] !== String(baseline.settings[key].value ?? '')) || !!baseline.orchestration && helperKeys.some((key) => helperDraft[key] !== baseline.orchestration![key]));
  const providerDirty = !!baseline && provider !== (baseline.settings.orchestrator.resolved || String(baseline.settings.orchestrator.value || ''));
  const setDirtyPages = useAgentSettingsPages((state) => state.setDirtyPages);
  const pendingLeave = useAgentSettingsPages((state) => state.pendingLeave);
  const setPendingLeave = useAgentSettingsPages((state) => state.setPendingLeave);
  useLayoutEffect(() => { setDirtyPages([...(dirty || providerDirty || managedDirty ? ['settings' as const] : []), ...(instructionsDirty ? ['instructions' as const] : []), ...(skillsDirty ? ['skills' as const] : []), ...(mcpDirty ? ['mcp' as const] : []), ...(permissionsDirty ? ['permissions' as const] : [])]); }, [dirty, providerDirty, instructionsDirty, skillsDirty, mcpDirty, permissionsDirty, managedDirty, setDirtyPages]);
  const releaseDirtyPages = useAgentSettingsPages((state) => state.releaseDirtyPages);
  useEffect(() => () => releaseDirtyPages(), [releaseDirtyPages]);
  const readBack = async () => settingsFrom(await remoteRead<unknown>(satelliteId!, 'agent-settings', agentId!), agentId!, projectId);
  /** One host request at a time. `live` is false once the agent, host or person this began for has changed. */
  const run = async (work: (live: () => boolean) => Promise<void>, failedHint: string) => {
    const current = generation.current;
    const live = () => current === generation.current && humanCurrent();
    setBusy(true); setError(null); setNotice(null);
    try {
      await work(live);
    } catch (reason) {
      // telemetry-exempt: the draft stays open with the host failure shown in the settings view.
      if (live()) setError(`${errorText(reason)} ${failedHint}`);
    } finally {
      if (live()) setBusy(false);
    }
  };
  const showSaved = (saved: Settings, message: string) => {
    setBaseline(saved); setDraft(draftFrom(saved)); setHelperDraft(helpersFrom(saved)); setPreview(null);
    setNotice(message);
  };
  const save = async () => {
    if (!baseline || !satelliteId || !agentId || sharedBusy || !humanCurrent()) return;
    await run(async (live) => {
      const update: Record<string, unknown> = { type: 'agent.update', agentId };
      for (const key of [...keys, ...(baseline.executionPolicy ? policyKeys : [])]) {
        if (!editable(key) || draft[key] === String(baseline.settings[key].value ?? '')) continue;
        const raw = draft[key] ?? '';
        update[key] = (['emoji', 'contextWindow', ...policyKeys] as readonly string[]).includes(key) && raw === '' ? null : key === 'idleSleep' && /^\d+$/.test(raw) ? Number(raw) : raw;
      }
      if (baseline.settings.isolateMcps && editable('isolateMcps') && draft.isolateMcps !== String(baseline.settings.isolateMcps.value)) {
        update.isolateMcps = draft.isolateMcps === 'true';
      }
      const policy: Record<string, HelperValue> = {};
      if (baseline.orchestration) for (const key of helperKeys) if (helperDraft[key] !== baseline.orchestration[key]) policy[key] = helperDraft[key]!;
      if (Object.keys(policy).length) update.orchestration = policy;
      if (Object.keys(update).length === 2) { setNotice('No changes to save.'); return; }
      if (baseline.orchestration?.orchestrate === true && policy.orchestrate === false && projectId && typeof window.clubhouse.annexClient?.agentListHelpers === 'function') {
        const liveHelpers = await window.clubhouse.annexClient.agentListHelpers(satelliteId, projectId, agentId, true, false).catch((): HelperInProject[] => []);
        if (!live()) return;
        if (Array.isArray(liveHelpers) && liveHelpers.length > 0) {
          const hasOtherChanges =
            Object.keys(update).some((k) => k !== 'type' && k !== 'agentId' && k !== 'orchestration') ||
            Object.keys(policy).some((k) => k !== 'orchestrate');
          if (hasOtherChanges) {
            setError('Save your other settings before turning orchestration off while this agent has live helpers. Nothing was saved and your draft is still here.');
            return;
          }
          setTurnOffHelpers(liveHelpers);
          return;
        }
      }
      if (policyKeys.some(key => key in update)) { update.epoch = baseline.epoch; update.expectedState = baseline.executionPolicy!.expectedState; }
      if (update.isolateMcps === false) {
        if (!baseline.mcpIsolation) throw new Error('The host could not verify this change. Reload settings or turn off Isolate MCPs directly on the host.');
        update.epoch = baseline.epoch;
        update.expectedState = baseline.mcpIsolation.expectedState;
      }
      await remoteCommand(satelliteId, update);
      if (!live()) return;
      const saved = await readBack();
      for (const key of [...keys, ...policyKeys, 'isolateMcps']) if (key in update && saved.settings[key].value !== update[key]) throw new Error('The host readback differs from the requested settings.');
      for (const [key, value] of Object.entries(policy)) if (saved.orchestration?.[key as keyof HelperDraft] !== value) throw new Error('The host helper policy readback differs from the requested settings.');
      if (live()) showSaved(saved, `Saved on ${host}. Values below were read back from that computer.`);
    }, 'Your draft is still here. Check the host before retrying if the connection was interrupted.');
  };
  const finishTurnOff = async (policyResult?: ResolvedOrchestrationPolicy) => {
    setTurnOffHelpers(null);
    if (!policyResult || policyResult.orchestrate || !satelliteId || !agentId || !humanCurrent()) return;
    await run(async (live) => {
      const saved = await readBack();
      if (live()) showSaved(saved, `Saved on ${host}. Values below were read back from that computer.`);
    }, 'Check the host before retrying if the connection was interrupted.');
  };
  const resetHelpers = async () => {
    if (!satelliteId || !agentId || sharedBusy || dirty || !humanCurrent()) return;
    await run(async (live) => {
      await remoteCommand(satelliteId, { type: 'agent.update', agentId, orchestration: null });
      const saved = await readBack();
      if (live()) showSaved(saved, `Helper defaults saved on ${host}. Values below were read back from that computer.`);
    }, 'The host has not confirmed the reset.');
  };
  const providerAction = async (apply: boolean) => {
    if (!satelliteId || !agentId || !baseline || sharedBusy || instructionsDirty || skillsDirty || mcpDirty || permissionsDirty) return;
    await run(async (live) => {
      if (!apply) {
        const result = await remoteCommand<unknown>(satelliteId, { type: 'agent.providerPreview', contractVersion: 2, agentId, provider });
        if (!isRecord(result) || result.agentId !== agentId || result.provider !== provider || typeof result.expectedState !== 'string' || typeof result.canSave !== 'boolean' || !Array.isArray(result.settingsReset) || !result.settingsReset.every((field) => typeof field === 'string')) throw new Error('The host did not return a valid CLI preview.');
        if (result.compatibility !== undefined && !isManagedCompatibilityReceipt(result.compatibility) || result.carryOver !== undefined && !isManagedPluginCarryOverDiff(result.carryOver)) throw new Error('The host returned incomplete plugin compatibility evidence. Preview again on the executing desktop.');
        if (live()) setPreview(result as unknown as Preview);
      } else {
        if (!preview || !preview.canSave || preview.provider !== provider) throw new Error('Preview this CLI selection again before applying it.');
        await remoteCommand(satelliteId, { type: 'agent.providerChange', contractVersion: 2, agentId, provider, expectedState: preview.expectedState });
        const saved = await readBack();
        if ((saved.settings.orchestrator.resolved || saved.settings.orchestrator.value) !== provider) throw new Error('The host did not confirm the selected CLI in readback.');
        if (!live()) return;
        showSaved(saved, `CLI saved on ${host}. It has not been started.`);
        setProvider(saved.settings.orchestrator.resolved || String(saved.settings.orchestrator.value || ''));
      }
    }, 'Your selection is still here.');
  };
  return <div className={`p-6 overflow-y-auto h-full ${textRole.body}`} data-testid="remote-agent-settings">
    <PageTitle title="Agent settings" sub={`Saved settings on ${host}`} right={<Button kind="quiet" disabled={sharedBusy} onClick={requestCloseAgentSettings}>Close</Button>} />
    <AgentConfigRecoveryNotice projectId={agent.projectId} projectPath="" />
    {error && <p role="alert" className={`${textRole.error} my-3`}>{error}</p>}
    {notice && <p role="status" className={`${textRole.caption} my-3`}>{notice}</p>}
    {!baseline ? <><p role="status">{error ? 'Settings could not be loaded. No edits are available.' : 'Reading settings from the host...'}</p><Button disabled={sharedBusy} onClick={() => setRetry((value) => value + 1)}>Read settings again</Button></> : <>
      <p className={`${textRole.caption} my-3`}>Only fields allowed by the host can be edited. Settings marked for next wake do not change the current run.</p>
      {keys.map((key) => {
        const field = baseline.settings[key];
        const disabled = sharedBusy || !editable(key);
        const choices = key === 'runtime' ? [{ id: 'default', label: 'Host default' }, { id: 'chat', label: 'Chat' }, { id: 'terminal', label: 'Terminal' }]
          : key === 'idleSleep' ? [{ id: 'inherit', label: 'Host default' }, { id: 'never', label: 'Never' }, ...[...new Set([15, 30, 60, 240, ...(typeof field.value === 'number' ? [field.value] : [])])].map((minutes) => ({ id: String(minutes), label: `${minutes} minutes` }))]
            : key === 'contextWindow' && field.choices ? [{ id: '', label: 'Host default' }, ...field.choices] : field.choices;
        return <Field key={key} label={labels[key]} htmlFor={`remote-setting-${key}`} help={!editable(key) ? field.editable === 'sleeping' ? 'Sleep the agent to change this setting.' : 'The host does not offer this setting.' : undefined}>
          {choices ? <select id={`remote-setting-${key}`} className={selectClass} value={draft[key]} disabled={disabled} onChange={(event) => setDraft((value) => ({ ...value, [key]: event.target.value }))}>{!choices.some((choice) => choice.id === draft[key]) && <option value={draft[key]}>{draft[key] || 'Not set'}</option>}{choices.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}</select>
            : <input id={`remote-setting-${key}`} className={inputClass} value={draft[key]} disabled={disabled} onChange={(event) => setDraft((value) => ({ ...value, [key]: event.target.value }))} />}
        </Field>;
      })}
      {baseline.settings.isolateMcps && <IsolateMcpsField value={draft.isolateMcps !== 'false'} disabled={sharedBusy || !editable('isolateMcps')}
        onChange={(isolateMcps) => setDraft((value) => ({ ...value, isolateMcps: String(isolateMcps) }))} />}
      {baseline.executionPolicy && <>
        <SectionHeading title="Execution policy" sub="Independent saved overrides; apply on the next start." />
        <ExecutionPolicyFields value={{ sandbox: (draft.sandbox || null) as AgentSandbox | null, approvalPolicy: (draft.approvalPolicy || null) as AgentApprovalPolicy | null }}
          provider={baseline.executionPolicy.provider} runtime={baseline.executionPolicy.runtime} version={baseline.executionPolicy.cliVersion}
          disabled={sharedBusy || !editable('sandbox') || !editable('approvalPolicy')} className={selectClass}
          onChange={patch => setDraft(value => ({ ...value, ...Object.fromEntries(Object.entries(patch).map(([key, next]) => [key, next ?? ''])) }))} />
      </>}
      <RemoteAgentIcon agent={agent} disabled={sharedBusy || dirty || providerDirty || skillsDirty || mcpDirty || permissionsDirty} />
      {baseline.orchestration && <>
        <SectionHeading title="Helpers" sub="Host policy. Editing a field sets an agent override." />
        {(['orchestrate', 'crossProjectHelpers', 'connectToDispatcher'] as const).map((key) => {
          const label = { orchestrate: 'Let this agent manage helpers', crossProjectHelpers: 'Cross-project helpers', connectToDispatcher: 'Connect to Dispatcher' }[key];
          return (
            <Field key={key} label={label} htmlFor={`remote-helper-${key}`}>
              <Toggle
                id={`remote-helper-${key}`}
                checked={helperDraft[key] === true}
                disabled={sharedBusy}
                onChange={(next) => setHelperDraft((value) => ({ ...value, [key]: next }))}
                aria-label={label}
              />
            </Field>
          );
        })}
        <Field label="Helper access" htmlFor="remote-helper-access"><select id="remote-helper-access" className={selectClass} value={String(helperDraft.access)} disabled={sharedBusy} onChange={(event) => setHelperDraft((value) => ({ ...value, access: event.target.value }))}>{baseline.orchestration.accessLevels.map((choice) => <option key={choice} value={choice}>{choice}</option>)}</select></Field>
        <Field label="Helper approvals" htmlFor="remote-helper-control"><select id="remote-helper-control" className={selectClass} value={String(helperDraft.control)} disabled={sharedBusy} onChange={(event) => setHelperDraft((value) => ({ ...value, control: event.target.value }))}>{baseline.orchestration.controls.map((choice) => <option key={choice} value={choice}>{choice}</option>)}</select></Field>
        <Field label="Helpers at once" htmlFor="remote-helper-max"><input type="number" min={1} max={baseline.orchestration.maxHelpersCap} id="remote-helper-max" className={inputClass} value={Number(helperDraft.maxHelpers)} disabled={sharedBusy} onChange={(event) => setHelperDraft((value) => ({ ...value, maxHelpers: Number(event.target.value) }))} /></Field>
        <Field label="Choose helper CLIs automatically" htmlFor="remote-helper-auto"><select id="remote-helper-auto" className={selectClass} value={helperDraft.autoHelpers == null ? '' : String(helperDraft.autoHelpers)} disabled={sharedBusy} onChange={(event) => setHelperDraft((value) => ({ ...value, autoHelpers: event.target.value === '' ? null : event.target.value === 'true' }))}><option value="">Host default</option><option value="true">On</option><option value="false">Off</option></select></Field>
        <Button disabled={sharedBusy || dirty} onClick={() => { void resetHelpers(); }}>Use host helper defaults</Button>
        <RemoteAgentHelperTemplate agent={agent} disabled={sharedBusy || dirty || providerDirty || skillsDirty || mcpDirty || permissionsDirty} />
      </>}
      <div className="mt-3"><Button disabled={sharedBusy} onClick={() => { void save(); }}>Save settings</Button></div>
      {(baseline.settings.runtime.resolved || baseline.settings.runtime.value) === 'chat' && (
        <HandshakeRetry
          projectPath={agent.projectId}
          agentId={agent.id}
          provider={baseline.settings.orchestrator.resolved || String(baseline.settings.orchestrator.value || '')}
          runtime={String(baseline.settings.runtime.resolved || baseline.settings.runtime.value || 'chat')}
        />
      )}
      <SectionHeading title="CLI" />
      <Field label="CLI ID" htmlFor="remote-provider" help={`Saved CLI: ${baseline.settings.orchestrator.resolved || baseline.settings.orchestrator.value}. Preview checks availability and session effects on the host.`}>
        <input id="remote-provider" className={inputClass} disabled={sharedBusy || instructionsDirty || skillsDirty || mcpDirty || permissionsDirty || !editable('orchestrator')} value={provider} onChange={(event) => { setProvider(event.target.value); setPreview(null); }} />
      </Field>
      <Button disabled={sharedBusy || instructionsDirty || skillsDirty || mcpDirty || permissionsDirty || dirty || !editable('orchestrator') || !provider.trim()} onClick={() => { void providerAction(false); }}>Preview CLI change</Button>
      {instructionsDirty && <p className={`${textRole.caption} mt-2`}>Save or discard instructions before changing the CLI.</p>}
      {dirty && <p className={`${textRole.caption} mt-2`}>Save your other settings before changing the CLI.</p>}
      {preview && <div className={`${textRole.caption} my-3`}><p>{preview.canSave ? 'The host allows this selection.' : `The host blocked this selection: ${preview.blocked || 'unavailable'}`}</p>{preview.compatibility?.desired && <div data-testid="provider-move-compatibility">
        <p>Plugin plan: {preview.compatibility.desired.blocked ? 'Blocked' : 'Compatible'} · {preview.compatibility.desired.constituents.length} constituents.</p>
        <ul>{preview.compatibility.desired.constituents.map(item => <li key={`${item.pluginId}:${item.constituentKey}`}>{item.constituentKey}: {item.excluded ? 'Excluded' : item.compatibility} · {item.projection.destination ?? 'Inert'}</li>)}</ul>
        {preview.carryOver && <p>{preview.carryOver.retained.length} retained · {preview.carryOver.destinationChanged.length} destination changes · {preview.carryOver.newlyBlocked.length} newly blocked · {preview.carryOver.newlyInert.length} newly inert.</p>}
        {preview.compatibility.desired.antigravityBudget && <p>Instructions: {preview.compatibility.desired.antigravityBudget.bytes} / {preview.compatibility.desired.antigravityBudget.maxBytes} UTF-8 bytes.</p>}
        <p className="break-all font-mono">{preview.compatibility.desired.executionPlanDigest.sha256}</p>
      </div>}<p>Next start: {preview.nextStart}. Reset by this change: {preview.settingsReset.join(', ') || 'None'}.</p><Button disabled={sharedBusy || instructionsDirty || skillsDirty || mcpDirty || permissionsDirty || dirty || !preview.canSave} onClick={() => { void providerAction(true); }}>Apply CLI change</Button></div>}
    </>}
    {baseline && <RemoteManagedSetup agent={agent} disabled={busy || instructionsBusy || skillsBusy || mcpBusy || permissionsBusy || permissionsDirty || dirty || providerDirty || instructionsDirty || skillsDirty || mcpDirty} onDirty={setManagedDirty} onBusy={setManagedBusy} />}
    {baseline && <RemoteAgentInstructions agent={agent} disabled={sharedBusy || dirty || providerDirty || skillsDirty || mcpDirty || permissionsDirty} onDirty={setInstructionsDirty} onBusy={setInstructionsBusy} />}
    {baseline && <RemoteAgentProviderSkills agent={agent} disabled={managedBusy || managedDirty || busy || instructionsBusy || instructionsDirty || dirty || providerDirty || mcpDirty || mcpBusy || permissionsDirty || permissionsBusy} onDirty={setSkillsDirty} onBusy={setSkillsBusy} />}
    {baseline && <RemoteAgentProviderMcp agent={agent} disabled={managedBusy || managedDirty || busy || instructionsBusy || instructionsDirty || skillsBusy || skillsDirty || dirty || providerDirty || permissionsDirty || permissionsBusy} onDirty={setMcpDirty} onBusy={setMcpBusy} />}
    {baseline && <RemoteAgentPermissions agent={agent} disabled={sharedBusy || instructionsDirty || skillsDirty || mcpDirty || dirty || providerDirty} onDirty={setPermissionsDirty} onBusy={setPermissionsBusy} />}
    {baseline && satelliteId && projectId && agentId && agent.kind === 'durable' && <>
      <SectionHeading title="Clubhouse permissions" />
      <AgentGrantsSettings agent={agent} projectPath={undefined} remoteTarget={{ satelliteId, projectId, agentId }} />
    </>}
    {baseline && <RemoteAgentLaunchCatalog agent={agent} />}
    {turnOffHelpers && satelliteId && projectId && agentId && (
      <TurnOffOrchestrationDialog
        agent={agent}
        projectPath=""
        helperIds={turnOffHelpers.map((h) => h.config.id)}
        remoteTarget={{ satelliteId, projectId, agentId, helpers: turnOffHelpers }}
        onDone={(policyResult) => { void finishTurnOff(policyResult); }}
      />
    )}
    <ConfirmDestructiveAction
      open={pendingLeave !== null}
      title="Leave with unsaved changes?"
      description="Your unsaved changes to these agent settings will be lost."
      confirmLabel="Leave"
      onCancel={() => setPendingLeave(null)}
      onConfirm={() => {
        const next = pendingLeave;
        setPendingLeave(null);
        setDirtyPages([]);
        useAgentStore.getState().closeAgentSettings();
        next?.();
      }}
    />
    <SectionHeading title="Additional setup" />
    <p className={textRole.caption}>Skill creation, deletion and managed tool editing remain unavailable here. Sandbox and approval policy require a host that offers execution-policy editing. These remaining setup fields are unavailable here. <a href="https://github.com/Agent-Clubhouse/Clubhouse/issues/3993" target="_blank" rel="noreferrer">Track the remaining settings in #3993</a></p>
  </div>;
}
