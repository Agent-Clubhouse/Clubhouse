import { useEffect, useRef, useState } from 'react';
import { RemoteDispatcherUsage } from './RemoteDispatcherUsage';
import type { MobileDispatcherSettings } from '../../../main/services/mobile-dispatcher-settings';
import type { AutoLevel, HelperRoutingSettings } from '../../../shared/helper-routing';
import type { AppUpdateRequest, AppUpdateStatus } from '../../../shared/app-update';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { satelliteName, useSatelliteName } from '../../hooks/useSatelliteName';
import { remoteCommand, remoteRead } from '../../services/remote-commands';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { RemoteHelperRequests } from './RemoteHelperRequests';
import { RemoteAutoBudget } from './RemoteAutoBudget';
import { RemoteHelperQuota, useHelperQuotaObservation } from './RemoteHelperQuota';
import { RemoteHelperRules } from './RemoteHelperRules';

const inputClass = 'w-full rounded border border-surface-1 bg-ctp-base px-2 py-1 text-sm text-ctp-text';
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
type DispatcherDraft = { name: string; color: string; emoji: string; behavior: string; personality: string };
const draftOf = (value: MobileDispatcherSettings): DispatcherDraft => ({ name: value.identity.name.value, color: value.identity.color.value, emoji: value.identity.emoji.value ?? '', behavior: value.behavior.value, personality: value.personality.value.text });
const validDispatcher = (value: unknown): value is MobileDispatcherSettings => {
  const v = value as MobileDispatcherSettings | null;
  return !!v && typeof v.agentId === 'string' && typeof v.identity?.name?.value === 'string'
    && typeof v.identity?.color?.value === 'string' && (v.identity?.emoji?.value === null || typeof v.identity?.emoji?.value === 'string') && typeof v.behavior?.value === 'string'
    && Array.isArray(v.behavior?.choices) && typeof v.personality?.value?.text === 'string'
    && typeof v.models?.byHand === 'boolean' && Array.isArray(v.models.roles)
    && v.behavior.choices.every((choice) => typeof choice?.id === 'string' && typeof choice.label === 'string')
    && v.models.roles.every((item) => typeof item?.id === 'string' && typeof item.label === 'string' && (item.pick === null || typeof item.pick?.provider === 'string' && typeof item.pick.model === 'string' && (item.pick.effort === null || typeof item.pick.effort === 'string') && (item.pick.contextWindow === null || typeof item.pick.contextWindow === 'string')))
    && !!v.clearChat && !!v.forgetEverything
    && (v.clearChat.expectedState === null || typeof v.clearChat.expectedState === 'string')
    && (v.forgetEverything.expectedState === null || typeof v.forgetEverything.expectedState === 'string');
};
type DispatcherOffRead = { error: 'dispatcher_off'; forgetEverything?: { expectedState: string | null } };
/** The host's answer while its Dispatcher is off: Forget everything's confirmation, as its Settings offers it then (#4663). */
const dispatcherOff = (value: unknown): value is DispatcherOffRead => {
  const v = value as DispatcherOffRead | null;
  return !!v && v.error === 'dispatcher_off' && (v.forgetEverything === undefined
    || (!!v.forgetEverything && (v.forgetEverything.expectedState === null || typeof v.forgetEverything.expectedState === 'string')));
};
const validRouting = (value: unknown): value is HelperRoutingSettings => {
  const v = value as HelperRoutingSettings | null;
  if (!v || typeof v.revision !== 'string' || !v.providers || typeof v.providers !== 'object' || Array.isArray(v.providers)
    || typeof v.auto?.scopes?.app?.value !== 'boolean' || typeof v.auto.scopes.app.editable !== 'boolean') return false;
  return Object.values(v.providers).every((item) => {
    if (!item || typeof item.autoEligible !== 'boolean') return false;
    if (!item.autoEligible) return true;
    if (!item.cells || typeof item.cells !== 'object' || Array.isArray(item.cells) || !Array.isArray(item.choices?.models)) return false;
    if (!item.choices.models.every((choice) => typeof choice?.id === 'string' && typeof choice.label === 'string'
      && Array.isArray(choice.efforts) && choice.efforts.every((effort) => typeof effort === 'string'))) return false;
    return Object.values(item.cells).every((cell) => !!cell && typeof cell.editable === 'boolean' && (cell.effective === null
      || typeof cell.effective?.model === 'string' && (cell.effective.effort === null || typeof cell.effective.effort === 'string')));
  });
};

/** The selected host is captured by this modal, so a sidebar host switch cannot retarget a draft. */
export function RemoteHostControls({ satelliteId }: { satelliteId: string }) {
  const [openHost, setOpenHost] = useState<string | null>(null);
  const host = useSatelliteName(openHost ?? satelliteId) || 'Other computer';
  const target = useAnnexClientStore(state => state.satellites.find(item => item.id === satelliteId));
  const targetLabel = target ? `Settings on ${satelliteName(target) || 'Other computer'}${target.state === 'connected' && !target.needsPairing ? '' : ' (unavailable)'}` : 'Remote computer unavailable';
  return <>
    <Button kind="ghost" className="max-w-full" disabled={!target} title={targetLabel} aria-label={targetLabel} onClick={() => setOpenHost(satelliteId)} data-testid="remote-host-controls"><span className="truncate">{targetLabel}</span></Button>
    {openHost && <RemoteHostForm key={openHost} satelliteId={openHost} host={host} onClose={() => setOpenHost(null)} />}
  </>;
}

function RemoteHostForm({ satelliteId, host, onClose }: { satelliteId: string; host: string; onClose: () => void }) {
  const satellite = useAnnexClientStore((state) => state.satellites.find((item) => item.id === satelliteId));
  const connected = satellite?.state === 'connected';
  const usageContext = JSON.stringify([satelliteId, satellite?.id, satellite?.fingerprint, satellite?.state, satellite?.connectionGeneration, satellite?.needsPairing === true]);
  const usageOwner = useRef({ context: usageContext, token: Symbol() });
  if (usageOwner.current.context !== usageContext) usageOwner.current = { context: usageContext, token: Symbol() };
  const usageAttempt = useRef(0);
  const [usageRead, setUsageRead] = useState<{ owner: symbol; value?: unknown; loading: boolean }>();
  const [rulesRead, setRulesRead] = useState<{ owner: symbol; value?: unknown; loading: boolean }>();
  const [budgetRead, setBudgetRead] = useState<{ owner: symbol; value?: unknown; loading: boolean }>();
  const [enabled, setEnabled] = useState(satellite?.snapshot?.dispatcher?.enabled === true);
  const [settings, setSettings] = useState<MobileDispatcherSettings | null>(null);
  /** Forget everything's confirmation while the host's Dispatcher is off; null while on or never created. */
  const [offForget, setOffForget] = useState<{ expectedState: string | null } | null>(null);
  const [draft, setDraft] = useState<DispatcherDraft | null>(null);
  const [dispatcherDirty, setDispatcherDirty] = useState(false);
  const [changedFields, setChangedFields] = useState<Set<keyof DispatcherDraft>>(new Set());
  const [byHand, setByHand] = useState(false);
  const [role, setRole] = useState('chat');
  const [roleDraft, setRoleDraft] = useState({ provider: '', model: 'default', effort: '', contextWindow: '' });
  const [modelDirty, setModelDirty] = useState(false);
  const [routing, setRouting] = useState<HelperRoutingSettings | null>(null);
  const [auto, setAuto] = useState(false);
  const [copilotAuto, setCopilotAuto] = useState(true);
  const [routingDirty, setRoutingDirty] = useState(false);
  const [routingChanges, setRoutingChanges] = useState({ auto: false, copilotAuto: false });
  const [provider, setProvider] = useState('');
  const [level, setLevel] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [cellDirty, setCellDirty] = useState(false);
  const [update, setUpdate] = useState<AppUpdateStatus | null>((satellite?.snapshot as unknown as { appUpdate?: AppUpdateStatus })?.appUpdate ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dispatcherError, setDispatcherError] = useState<string | null>(null);
  const [routingError, setRoutingError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'clearChat' | 'forgetEverything' | 'resetPresets' | null>(null);
  const quota = useHelperQuotaObservation(JSON.stringify([satelliteId, satellite?.id, satellite?.fingerprint, satellite?.state, satellite?.connectionGeneration, satellite?.needsPairing === true]));

  const pickRole = (value: MobileDispatcherSettings, id: string) => {
    const pick = value.models.roles.find((item) => item.id === id)?.pick;
    setRole(id);
    setRoleDraft({ provider: pick?.provider ?? '', model: pick?.model ?? 'default', effort: pick?.effort ?? '', contextWindow: pick?.contextWindow ?? '' });
    setModelDirty(false);
  };
  const takeRouting = (value: HelperRoutingSettings) => {
    setRouting(value); setAuto(value.auto.scopes.app.value); setCopilotAuto(value.copilotAuto ?? true); setRoutingDirty(false); setRoutingChanges({ auto: false, copilotAuto: false });
  };
  const readRouting = () => {
    const observation = quota.begin();
    return remoteRead(satelliteId, 'helper-routing').then(value => { observation.accept(value); return value; }, error => { observation.reject(); throw error; });
  };
  const load = async () => {
    const attempt = ++usageAttempt.current, owner = usageOwner.current.token;
    setUsageRead({ owner, loading: true });
    setRulesRead({ owner, loading: true });
    setBudgetRead({ owner, loading: true });
    setDispatcherError(null); setRoutingError(null);
    await Promise.allSettled([
      remoteRead(satelliteId, 'dispatcher-settings').then((value) => {
        if (dispatcherOff(value)) {
          if (attempt === usageAttempt.current) setUsageRead({ owner, loading: false });
          setEnabled(false); setSettings(null); setOffForget(value.forgetEverything ?? null);
          return;
        }
        if (!validDispatcher(value)) throw new Error('The host did not share editable Dispatcher settings.');
        if (attempt === usageAttempt.current) setUsageRead({ owner, value: value.usage, loading: false });
        setEnabled(true); setSettings(value); setOffForget(null);
        const fresh = draftOf(value);
        setDraft((previous) => previous ? Object.fromEntries(Object.entries(fresh).map(([field, text]) => [field, changedFields.has(field as keyof DispatcherDraft) ? previous[field as keyof DispatcherDraft] : text])) as DispatcherDraft : fresh);
        if (!modelDirty) { setByHand(value.models.byHand); pickRole(value, role); }
      }).catch((e) => { setDispatcherError(messageOf(e)); if (attempt === usageAttempt.current) setUsageRead({ owner, loading: false }); }),
      readRouting().then((value) => {
        if (!validRouting(value)) throw new Error('The host did not share editable helper presets.');
        if (attempt === usageAttempt.current) setRulesRead({ owner, value: { serverTime: value.serverTime, autoRules: value.autoRules }, loading: false });
        if (attempt === usageAttempt.current) setBudgetRead({ owner, value: { serverTime: value.serverTime, autoBudget: value.autoBudget, providers: value.providers }, loading: false });
        if (!routingDirty) takeRouting(value); else {
          setRouting(value);
          if (!routingChanges.auto) setAuto(value.auto.scopes.app.value);
          if (!routingChanges.copilotAuto) setCopilotAuto(value.copilotAuto ?? true);
        }
      }).catch((e) => { setRoutingError(messageOf(e)); if (attempt === usageAttempt.current) { setRulesRead({ owner, loading: false }); setBudgetRead({ owner, loading: false }); } }),
    ]);
  };
  useEffect(() => { if (connected) void load(); }, [satelliteId, connected]); // Reads never run against local settings.

  useEffect(() => window.clubhouse.annexClient.onSatelliteEvent((event) => {
    if (event.satelliteId !== satelliteId || event.type !== 'app_update:changed') return;
    const value = event.payload as AppUpdateStatus;
    if (value && typeof value.currentVersion === 'string' && typeof value.state === 'string') setUpdate(value);
  }), [satelliteId]);

  const act = async (label: string, action: () => Promise<void>) => {
    setBusy(true); setError(null); setNotice(null);
    try { await action(); setNotice(label); }
    catch (e) { setError(messageOf(e)); }
    finally { setBusy(false); }
  };
  const switchEnabled = (): void => void act('Host confirmed the Dispatcher setting.', async () => {
    const result = await remoteCommand<{ enabled?: boolean }>(satelliteId, { type: 'dispatcher.setEnabled', enabled: !enabled });
    if (typeof result?.enabled !== 'boolean') throw new Error('The host did not return the Dispatcher state. Refresh before trying again.');
    setEnabled(result.enabled);
    // Off, the host still offers Forget everything: read its confirmation again.
    setOffForget(null);
    await load();
  });
  const saveDispatcher = (): void => void act('Host confirmed the Dispatcher settings.', async () => {
    if (!draft) return;
    const fields = Object.fromEntries([...changedFields].map((field) => [field, field === 'personality' ? { text: draft.personality } : field === 'emoji' ? draft.emoji || null : draft[field]]));
    const value = await remoteCommand(satelliteId, { type: 'dispatcher.update', ...fields });
    if (!validDispatcher(value)) throw new Error('The host confirmed the change but its settings could not be refreshed. Reload to verify saved values.');
    setSettings(value); setDraft(draftOf(value)); setDispatcherDirty(false); setChangedFields(new Set());
  });
  const saveModels = (): void => void act('Host confirmed the model choices.', async () => {
    if (!settings) throw new Error('Read the host model choices first.');
    const value = await remoteCommand(satelliteId, byHand !== settings.models.byHand
      ? { type: 'dispatcher.setModels', byHand }
      : { type: 'dispatcher.setModels', role, provider: roleDraft.provider, model: roleDraft.model, effort: roleDraft.effort || null, contextWindow: roleDraft.contextWindow || null });
    if (!validDispatcher(value)) throw new Error('The host confirmed the change but its model settings could not be refreshed. Reload to verify.');
    setSettings(value); setByHand(value.models.byHand); pickRole(value, role);
  });
  const saveRouting = (cell = false, reset = false): void => void act('Host confirmed the helper presets.', async () => {
    if (!routing) throw new Error('Read helper presets before changing them.');
    const value = await remoteCommand(satelliteId, { type: 'helperRouting.update', scope: 'app', revision: routing.revision, ...(reset ? { reset: {} } : cell ? { cells: [{ provider, difficulty: level, model, effort: effort || null }] } : { ...(routingChanges.auto && { auto }), ...(routingChanges.copilotAuto && { copilotAuto }) }) });
    if (!validRouting(value)) throw new Error('The host confirmed the change but its helper presets could not be refreshed. Reload to verify.');
    takeRouting(value);
    if (cell || reset) {
      const selected = value.providers[provider];
      const saved = selected?.autoEligible ? selected.cells[level as AutoLevel]?.effective : null;
      setModel(saved?.model ?? ''); setEffort(saved?.effort ?? ''); setCellDirty(false);
    }
  });
  const runConfirmed = () => {
    const selected = confirm; setConfirm(null);
    if (selected === 'resetPresets') { saveRouting(false, true); return; }
    if (!selected) return;
    // Only Forget everything is offered while the host's Dispatcher is off, as on its own Settings.
    const expectedState = settings ? settings[selected].expectedState : selected === 'forgetEverything' ? offForget?.expectedState : null;
    if (!expectedState) { setError('Reload the host settings before confirming this action.'); return; }
    void act(selected === 'clearChat' ? 'Host confirmed the chat was cleared.' : 'Host confirmed its memory was forgotten.', async () => {
      await remoteCommand(satelliteId, { type: `dispatcher.${selected}`, expectedState });
      await load();
    });
  };
  const providerView = routing?.providers[provider];
  const eligible = providerView?.autoEligible ? providerView : null;
  const levels = eligible ? Object.keys(eligible.cells) : [];
  const selectedCell = eligible?.cells[level as AutoLevel];
  const chooseCell = (nextProvider: string, nextLevel: string) => {
    setProvider(nextProvider); setLevel(nextLevel);
    const item = routing?.providers[nextProvider];
    const cell = item?.autoEligible ? item.cells[nextLevel as AutoLevel] : null;
    setModel(cell?.effective?.model ?? ''); setEffort(cell?.effective?.effort ?? ''); setCellDirty(false);
  };
  return <Modal open onClose={onClose} title={`${host} settings`} width="w-[620px]" height="h-[80vh]" busy={busy} dirty={dispatcherDirty || modelDirty || routingDirty || cellDirty}>
    <div className="space-y-5">
      {!connected && <p role="status">Reconnect to {host} to change its settings.</p>}
      {error && <p role="alert" className="text-sm text-ctp-error">{error}</p>}
      {notice && <p role="status" className="text-sm text-ctp-subtext1">{notice}</p>}
      <fieldset disabled={busy || !connected} className="space-y-3">
        <legend className="font-medium">Dispatcher</legend>
        <Button onClick={switchEnabled}>{enabled ? 'Turn off Dispatcher' : 'Turn on Dispatcher'}</Button>
        {dispatcherError && <p role="status" className="text-sm text-ctp-subtext1">{dispatcherError}</p>}
        {enabled && settings && draft && <>
          <label className="block text-sm">Name<input aria-label="Dispatcher name" className={inputClass} value={draft.name} maxLength={settings.identity.name.maxLength} onChange={(e) => { setDraft({ ...draft, name: e.target.value }); setDispatcherDirty(true); setChangedFields((previous) => new Set([...previous, 'name'])); }} /></label>
          <label className="block text-sm">Color<input aria-label="Dispatcher color" className={inputClass} value={draft.color} onChange={(e) => { setDraft({ ...draft, color: e.target.value }); setDispatcherDirty(true); setChangedFields((previous) => new Set([...previous, 'color'])); }} /></label>
          <label className="block text-sm">Emoji<input aria-label="Dispatcher emoji" className={inputClass} value={draft.emoji} onChange={(e) => { setDraft({ ...draft, emoji: e.target.value }); setDispatcherDirty(true); setChangedFields((previous) => new Set([...previous, 'emoji'])); }} /></label>
          <label className="block text-sm">Behavior<select aria-label="Dispatcher behavior" className={inputClass} value={draft.behavior} onChange={(e) => { setDraft({ ...draft, behavior: e.target.value }); setDispatcherDirty(true); setChangedFields((previous) => new Set([...previous, 'behavior'])); }}>{settings.behavior.choices.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}</select></label>
          <label className="block text-sm">Personality<textarea aria-label="Dispatcher personality" className={inputClass} value={draft.personality} maxLength={settings.personality.maxLength} onChange={(e) => { setDraft({ ...draft, personality: e.target.value }); setDispatcherDirty(true); setChangedFields((previous) => new Set([...previous, 'personality'])); }} /></label>
          <Button onClick={saveDispatcher} disabled={!dispatcherDirty}>Save Dispatcher settings</Button>
          <p className="text-xs text-ctp-subtext0">Personality changes apply at its next start.</p>
          <label className="block text-sm"><input type="checkbox" checked={byHand} onChange={(e) => { setByHand(e.target.checked); setModelDirty(true); }} /> Choose models yourself</label>
          {byHand && settings.models.byHand && <>
            <label className="block text-sm">Job<select aria-label="Dispatcher job" disabled={modelDirty} className={inputClass} value={role} onChange={(e) => pickRole(settings, e.target.value)}>{settings.models.roles.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
            {(['provider', 'model', 'effort', 'contextWindow'] as const).map((field) => <label key={field} className="block text-sm">{field === 'provider' ? 'CLI' : field === 'contextWindow' ? 'Context' : field === 'model' ? 'Model' : 'Effort'}<input aria-label={`Dispatcher ${field}`} className={inputClass} value={roleDraft[field]} onChange={(e) => { setRoleDraft({ ...roleDraft, [field]: e.target.value }); setModelDirty(true); }} /></label>)}
            <p className="text-xs text-ctp-subtext0">Use the host CLI and model identifiers. Blank effort and context use that CLI's defaults. The host validates each choice.</p>
          </>}
          <Button onClick={saveModels} disabled={!modelDirty}>Save model choices</Button>
          {modelDirty && <Button kind="ghost" onClick={() => { setByHand(settings.models.byHand); pickRole(settings, role); }}>Discard model edit</Button>}
          <p className="text-xs text-ctp-subtext0">{settings.models.note}</p>
          <div className="flex gap-2"><Button onClick={() => setConfirm('clearChat')} disabled={!settings.clearChat.expectedState}>Clear chat</Button><Button kind="danger" onClick={() => setConfirm('forgetEverything')} disabled={!settings.forgetEverything.expectedState}>Forget everything</Button></div>
        </>}
        {!enabled && !settings && offForget && <Button kind="danger" onClick={() => setConfirm('forgetEverything')} disabled={!offForget.expectedState}>Forget everything</Button>}
      </fieldset>
      <RemoteDispatcherUsage host={host} connected={connected && !satellite?.needsPairing}
        loading={usageRead?.owner === usageOwner.current.token && usageRead.loading} value={usageRead?.owner === usageOwner.current.token ? usageRead.value : undefined} />
      <fieldset disabled={busy || !connected} className="space-y-3">
        <legend className="font-medium">Helper presets</legend>
        {routingError && <p role="status" className="text-sm text-ctp-subtext1">{routingError}</p>}
        {routing && <>
          <label className="block text-sm"><input type="checkbox" checked={auto} disabled={!routing.auto.scopes.app.editable} onChange={(e) => { setAuto(e.target.checked); setRoutingDirty(true); setRoutingChanges((previous) => ({ ...previous, auto: true })); }} /> Allow automatic CLI selection</label>
          {routing.copilotAuto !== undefined && <label className="block text-sm"><input type="checkbox" checked={copilotAuto} onChange={(e) => { setCopilotAuto(e.target.checked); setRoutingDirty(true); setRoutingChanges((previous) => ({ ...previous, copilotAuto: true })); }} /> Allow Copilot as a last resort</label>}
          <Button onClick={() => saveRouting()} disabled={!routingDirty}>Save helper options</Button>
          <label className="block text-sm">CLI<select aria-label="Helper CLI" disabled={cellDirty} className={inputClass} value={provider} onChange={(e) => { const item = routing.providers[e.target.value]; chooseCell(e.target.value, item?.autoEligible ? Object.keys(item.cells)[0] : ''); }}><option value="">Choose CLI</option>{Object.entries(routing.providers).filter(([, item]) => item.autoEligible).map(([id]) => <option key={id} value={id}>{id}</option>)}</select></label>
          {eligible && <>
            <label className="block text-sm">Level<select aria-label="Helper level" disabled={cellDirty} className={inputClass} value={level} onChange={(e) => chooseCell(provider, e.target.value)}>{levels.map((id) => <option key={id} value={id}>{id}</option>)}</select></label>
            <label className="block text-sm">Model<select aria-label="Helper model" disabled={!selectedCell?.editable} className={inputClass} value={model} onChange={(e) => { setModel(e.target.value); setEffort(''); setCellDirty(true); }}><option value="">Choose model</option>{eligible.choices.models.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}</select></label>
            <label className="block text-sm">Effort<select aria-label="Helper effort" disabled={!selectedCell?.editable} className={inputClass} value={effort} onChange={(e) => { setEffort(e.target.value); setCellDirty(true); }}><option value="">CLI default</option>{eligible.choices.models.find((item) => item.id === model)?.efforts.map((id) => <option key={id} value={id}>{id}</option>)}</select></label>
            <Button onClick={() => saveRouting(true)} disabled={!cellDirty || !model || !selectedCell?.editable}>Save helper preset</Button>
            {cellDirty && <Button kind="ghost" onClick={() => chooseCell(provider, level)}>Discard preset edit</Button>}
          </>}
          <Button kind="ghost" onClick={() => setConfirm('resetPresets')}>Reset helper presets</Button>
        </>}
      </fieldset>
      <RemoteHelperQuota host={host} connected={connected && !satellite?.needsPairing} loading={quota.loading} value={quota.value} />
      <RemoteHelperRules host={host} connected={connected && !satellite?.needsPairing} loading={rulesRead?.owner === usageOwner.current.token && rulesRead.loading} value={rulesRead?.owner === usageOwner.current.token ? rulesRead.value : undefined} />
      <RemoteAutoBudget host={host} connected={connected && !satellite?.needsPairing} loading={budgetRead?.owner === usageOwner.current.token && budgetRead.loading} value={budgetRead?.owner === usageOwner.current.token ? budgetRead.value : undefined} />
      <fieldset disabled={busy || !connected} className="space-y-3">
        <legend className="font-medium">Clubhouse update</legend>
        {update && <p className="text-sm">Current {update.currentVersion}{update.availableVersion ? `; available ${update.availableVersion}` : ''}. {update.reason}</p>}
        <Button onClick={() => void act('Host completed the update check.', async () => setUpdate(await remoteCommand<AppUpdateStatus>(satelliteId, { type: 'app.update.check' })))}>Check for update</Button>
        {update?.state === 'ready' && <Button onClick={() => void act('Host created the update request. Its approval still needs a human answer.', async () => { const request = await remoteCommand<AppUpdateRequest>(satelliteId, { type: 'app.update.request' }); setUpdate({ ...update, request }); })}>Request update</Button>}
        {update?.request && <>
          <p role="status" className="text-sm">Update request: {update.request.state}{update.request.error ? `. ${update.request.error}` : ''}</p>
          {['pending_approval', 'waiting_for_idle', 'failed'].includes(update.request.state) && <Button onClick={() => void act('Host confirmed the update request was cancelled.', async () => { const request = await remoteCommand<AppUpdateRequest>(satelliteId, { type: 'app.update.cancel', requestId: update.request!.requestId }); setUpdate({ ...update, request }); })}>Cancel update request</Button>}
        </>}
      </fieldset>
      <RemoteHelperRequests satelliteId={satelliteId} />
      <Button kind="ghost" disabled={busy || !connected} onClick={() => void load()}>Refresh host settings</Button>
    </div>
    <ConfirmDestructiveAction open={confirm !== null} title={confirm === 'clearChat' ? 'Clear this Dispatcher chat?' : confirm === 'forgetEverything' ? 'Forget this Dispatcher memory?' : 'Reset helper presets?'} description={confirm === 'clearChat' ? 'The host starts a new chat. Its memory and agents stay.' : confirm === 'forgetEverything' ? 'The host removes its remembered Dispatcher information. This cannot be undone.' : 'The host replaces its helper presets with the built-in values.'} confirmLabel={confirm === 'clearChat' ? 'Clear chat' : confirm === 'forgetEverything' ? 'Forget everything' : 'Reset presets'} onCancel={() => setConfirm(null)} onConfirm={runConfirmed} />
  </Modal>;
}
