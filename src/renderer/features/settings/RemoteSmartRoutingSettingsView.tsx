import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { AUTO_LEVELS, isAutoLevel, type AutoLevel, type HelperRoutingSettings, type ProviderRoutingView } from '../../../shared/helper-routing';
import { autoOptimizeCells } from '../../../shared/helper-benchmarks';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { remoteCommand, remoteRead } from '../../services/remote-commands';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { RemoteHelperQuota, useHelperQuotaObservation } from '../annex/RemoteHelperQuota';
import { RemoteHelperRules } from '../annex/RemoteHelperRules';
import { RemoteAutoBudget } from '../annex/RemoteAutoBudget';
import { AUTO_OPTIMIZE_PENDING, AutoOptimizeControls, focusHelperPreset, HelperParetoChart, useAutoOptimize } from './HelperParetoChart';
import { orderedProviders } from './helper-auto-pick';
import { SettingsBlock, SettingsField, SettingsPage, SettingsSection, settingsError, settingsHelp, settingsInput } from './SettingsLayout';
import { remoteControlReason } from './remoteCapabilityReasons';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function resetPreview(providers: HelperRoutingSettings['providers']): Record<string, Partial<Record<AutoLevel, null>>> {
  const preview: Record<string, Partial<Record<AutoLevel, null>>> = Object.create(null);
  for (const [provider, view] of Object.entries(providers)) {
    if (!view.autoEligible) continue;
    for (const tier of AUTO_LEVELS) {
      if (view.cells[tier]?.custom) (preview[provider] ??= {})[tier] = null;
    }
  }
  return preview;
}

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
      || (typeof cell.effective?.model === 'string' && (cell.effective.effort === null || typeof cell.effective.effort === 'string'))));
  });
};

export function RemoteSmartRoutingSettingsView({ satelliteId, hostName }: { satelliteId: string; hostName: string }) {
  const satellite = useAnnexClientStore((state) => state.satellites.find((item) => item.id === satelliteId));
  const connected = satellite?.state === 'connected' && !satellite?.needsPairing;
  const observationContext = JSON.stringify([satelliteId, satellite?.id, satellite?.fingerprint, satellite?.state, satellite?.connectionGeneration, satellite?.needsPairing === true]);
  const ownerRef = useRef({ context: observationContext, token: Symbol() });
  if (ownerRef.current.context !== observationContext) ownerRef.current = { context: observationContext, token: Symbol() };
  const attemptRef = useRef(0);

  const quota = useHelperQuotaObservation(observationContext);
  const [rulesRead, setRulesRead] = useState<{ owner: symbol; value?: unknown; loading: boolean }>();
  const [budgetRead, setBudgetRead] = useState<{ owner: symbol; value?: unknown; loading: boolean }>();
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
  const [previewMode, setPreviewMode] = useState<'draft' | 'saving' | 'resetting' | 'optimizing'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const modelControl = useRef<HTMLSelectElement>(null);
  /** The CLI whose tab is open on the chart. Auto-optimize suggests and saves changes for only that one. */
  const [focusProvider, setFocusProvider] = useState<string>();
  const optimize = useAutoOptimize(routing?.providers, focusProvider);
  const chartProviders = useMemo((): [string, ProviderRoutingView][] => (routing ? orderedProviders(routing.providers) : []), [routing]);

  const takeRouting = (value: HelperRoutingSettings) => {
    setRouting(value);
    setAuto(value.auto.scopes.app.value);
    setCopilotAuto(value.copilotAuto ?? true);
    setRoutingDirty(false);
    setRoutingChanges({ auto: false, copilotAuto: false });
  };

  const load = async (refresh = false) => {
    const attempt = ++attemptRef.current;
    const owner = ownerRef.current.token;
    setRulesRead({ owner, loading: true });
    setBudgetRead({ owner, loading: true });
    setReadError(null);
    const observation = quota.begin();
    try {
      const value = refresh
        ? await remoteRead(satelliteId, 'helper-routing', undefined, { refresh: true })
        : await remoteRead(satelliteId, 'helper-routing');
      observation.accept(value);
      if (attempt !== attemptRef.current) return;
      if (!validRouting(value)) {
        throw new Error('The host did not share editable helper presets.');
      }
      setRulesRead({ owner, value: { serverTime: value.serverTime, autoRules: value.autoRules }, loading: false });
      setBudgetRead({ owner, value: { serverTime: value.serverTime, autoBudget: value.autoBudget, providers: value.providers }, loading: false });
      if (!routingDirty) {
        takeRouting(value);
      } else {
        setRouting(value);
        if (!routingChanges.auto) setAuto(value.auto.scopes.app.value);
        if (!routingChanges.copilotAuto) setCopilotAuto(value.copilotAuto ?? true);
      }
    } catch (e) {
      // telemetry-exempt: the remote read error is shown in Settings.
      observation.reject();
      if (attempt === attemptRef.current) {
        setReadError(messageOf(e));
        setRulesRead({ owner, loading: false });
        setBudgetRead({ owner, loading: false });
      }
    }
  };

  useEffect(() => {
    // A review of one connection's presets doesn't carry over to the next.
    optimize.setOpen(false);
    setFocusProvider(undefined);
    if (connected) void load();
  }, [satelliteId, connected, satellite?.connectionGeneration]);

  const saveRouting = async (kind: 'options' | 'cell' | 'reset' | 'optimize') => {
    const savesPreset = kind !== 'options';
    setBusy(true);
    setError(null);
    setNotice(null);
    if (savesPreset) setPreviewMode(kind === 'reset' ? 'resetting' : kind === 'optimize' ? 'optimizing' : 'saving');
    try {
      if (!routing) throw new Error('Read helper presets before changing them.');
      if (kind === 'optimize' && !optimize.proposal?.hasChanges) throw new Error('There are no preset changes to apply.');
      const value = await remoteCommand(satelliteId, {
        type: 'helperRouting.update',
        scope: 'app',
        revision: routing.revision,
        ...(kind === 'reset'
          ? { reset: {} }
          : kind === 'cell'
            ? { cells: [{ provider, difficulty: level, model, effort: effort || null }] }
            : kind === 'optimize'
              ? { cells: autoOptimizeCells(optimize.proposal!) }
              : { ...(routingChanges.auto && { auto }), ...(routingChanges.copilotAuto && { copilotAuto }) }),
      });
      if (!validRouting(value)) {
        throw new Error('The host confirmed the change but its helper presets could not be refreshed. Reload to verify.');
      }
      takeRouting(value);
      if (kind === 'optimize') optimize.setOpen(false);
      if (savesPreset) {
        const selected = value.providers[provider];
        const saved = selected?.autoEligible ? selected.cells[level as AutoLevel]?.effective : null;
        setModel(saved?.model ?? '');
        setEffort(saved?.effort ?? '');
        setCellDirty(false);
      }
      setNotice('Host confirmed the helper presets.');
    } catch (e) {
      // telemetry-exempt: the remote command error is shown in Settings.
      setError(messageOf(e));
    } finally {
      if (savesPreset) setPreviewMode(undefined);
      setBusy(false);
    }
  };

  const providerView = routing?.providers[provider];
  const eligible = providerView?.autoEligible ? providerView : null;
  const levels = eligible ? Object.keys(eligible.cells) : [];
  const selectedCell = eligible?.cells[level as AutoLevel];

  const chooseCell = (nextProvider: string, nextLevel: string) => {
    setProvider(nextProvider);
    setLevel(nextLevel);
    const item = routing?.providers[nextProvider];
    const cell = item?.autoEligible ? item.cells[nextLevel as AutoLevel] : null;
    setModel(cell?.effective?.model ?? '');
    setEffort(cell?.effective?.effort ?? '');
    setCellDirty(false);
    setPreviewMode(undefined);
  };

  const previewEdits = () => {
    // The chart previews one thing at a time.
    optimize.setOpen(false);
    setCellDirty(true);
    setPreviewMode('draft');
  };

  const locked = busy || !connected;
  const preview = previewMode === 'resetting' && routing ? resetPreview(routing.providers)
    : optimize.preview ?? (previewMode && selectedCell && isAutoLevel(level) ? { [provider]: { [level]: { model, effort: effort || null } } } : undefined);
  const pendingLabel = previewMode && previewMode !== 'draft' ? 'Saving preview…' : optimize.preview ? AUTO_OPTIMIZE_PENDING : preview ? 'Previewing unsaved change…' : null;

  return (
    <SettingsPage
      title="Smart routing"
      description="How Clubhouse picks a CLI and a model when an agent asks it to, by difficulty or with Auto."
      actions={<Button kind="ghost" disabled={locked} onClick={() => void load(true)}>Refresh host settings</Button>}
      testId="remote-smart-selection-settings"
    >
      {!connected && <p role="status" className={`${settingsHelp} mt-3`}>Reconnect to {hostName} to change its Smart routing settings.</p>}
      {error && !optimize.proposal && <p role="alert" className={`${settingsError} mt-3`}>{error}</p>}
      {notice && <p role="status" className={`${settingsHelp} mt-3`}>{notice}</p>}
      {readError && <p role="status" className={`${settingsHelp} mt-3`}>{readError}</p>}

      {routing && (
        <>
          <SettingsSection
            title="Smart routing"
            actions={<Button disabled={locked || !routingDirty} onClick={() => void saveRouting('options')}>Save helper options</Button>}
          >
            <SettingsField label="Allow automatic CLI selection" help="Let orchestrators use Smart routing for helpers.">
              <Toggle
                aria-label="Allow automatic CLI selection"
                checked={auto}
                disabled={locked || !routing.auto.scopes.app.editable}
                onChange={(checked) => {
                  setAuto(checked);
                  setRoutingDirty(true);
                  setRoutingChanges((prev) => ({ ...prev, auto: true }));
                }}
              />
            </SettingsField>
            {routing.copilotAuto !== undefined && (
              <SettingsField label="Allow Copilot as a last resort" help="Used when other eligible CLIs cannot take the work.">
                <Toggle
                  aria-label="Allow Copilot as a last resort"
                  checked={copilotAuto}
                  disabled={locked}
                  onChange={(checked) => {
                    setCopilotAuto(checked);
                    setRoutingDirty(true);
                    setRoutingChanges((prev) => ({ ...prev, copilotAuto: true }));
                  }}
                />
              </SettingsField>
            )}
          </SettingsSection>

          <SettingsSection
            title="Difficulty presets"
            actions={<Button kind="ghost" disabled={locked} onClick={() => setConfirmReset(true)}>Reset helper presets</Button>}
          >
            {!satellite?.needsPairing && (
              <SettingsBlock>
                <AutoOptimizeControls optimize={optimize} disabled={cellDirty} busy={locked} error={error} onApply={() => void saveRouting('optimize')} />
                <HelperParetoChart providers={chartProviders} preview={preview} remoteHostName={hostName}
                  pendingLabel={pendingLabel} copilotAuto={routing.copilotAuto}
                  benchmarkId={optimize.benchmarkId} onBenchmarkChange={optimize.setBenchmarkId}
                  focusProvider={focusProvider} onFocusProviderChange={setFocusProvider}
                  canJumpToPreset={!locked && !cellDirty}
                  onJumpToPreset={(nextProvider, nextLevel) => {
                    flushSync(() => chooseCell(nextProvider, nextLevel));
                    focusHelperPreset(modelControl.current);
                  }} />
              </SettingsBlock>
            )}
            <SettingsField label="CLI" htmlFor="remote-helper-cli">
              <select
                id="remote-helper-cli"
                aria-label="Helper CLI"
                disabled={locked || cellDirty}
                className={`${settingsInput} w-[220px]`}
                value={provider}
                onChange={(e) => {
                  const item = routing.providers[e.target.value];
                  chooseCell(e.target.value, item?.autoEligible ? Object.keys(item.cells)[0] : '');
                }}
              >
                <option value="">Choose CLI</option>
                {Object.entries(routing.providers)
                  .filter(([, item]) => item.autoEligible)
                  .map(([id]) => <option key={id} value={id}>{id}</option>)}
              </select>
            </SettingsField>
            {eligible && (
              <>
                <SettingsField label="Level" htmlFor="remote-helper-level">
                  <select
                    id="remote-helper-level"
                    aria-label="Helper level"
                    disabled={locked || cellDirty}
                    className={`${settingsInput} w-[220px]`}
                    value={level}
                    onChange={(e) => chooseCell(provider, e.target.value)}
                  >
                    {levels.map((id) => <option key={id} value={id}>{id}</option>)}
                  </select>
                </SettingsField>
                <SettingsField label="Model" htmlFor="remote-helper-model">
                  <select
                    id="remote-helper-model"
                    ref={modelControl}
                    aria-label="Helper model"
                    disabled={locked || !selectedCell?.editable}
                    className={`${settingsInput} w-[220px]`}
                    value={model}
                    onChange={(e) => { setModel(e.target.value); setEffort(''); previewEdits(); }}
                  >
                    <option value="">Choose model</option>
                    {eligible.choices.models.map((choice) => (
                      <option key={choice.id} value={choice.id}>{choice.label}</option>
                    ))}
                  </select>
                </SettingsField>
                <SettingsField label="Effort" htmlFor="remote-helper-effort">
                  <select
                    id="remote-helper-effort"
                    aria-label="Helper effort"
                    disabled={locked || !selectedCell?.editable}
                    className={`${settingsInput} w-[220px]`}
                    value={effort}
                    onChange={(e) => { setEffort(e.target.value); previewEdits(); }}
                  >
                    <option value="">CLI default</option>
                    {eligible.choices.models.find((item) => item.id === model)?.efforts.map((id) => (
                      <option key={id} value={id}>{id}</option>
                    ))}
                  </select>
                </SettingsField>
                <SettingsBlock className="flex items-center gap-2">
                  <Button disabled={locked || !cellDirty || !model || !selectedCell?.editable} onClick={() => void saveRouting('cell')}>
                    Save helper preset
                  </Button>
                  {cellDirty && (
                    <Button kind="ghost" disabled={locked} onClick={() => chooseCell(provider, level)}>
                      Discard preset edit
                    </Button>
                  )}
                </SettingsBlock>
              </>
            )}
          </SettingsSection>
        </>
      )}

      <SettingsSection title="Provider quota">
        <SettingsBlock>
          <RemoteHelperQuota host={hostName} connected={connected} loading={quota.loading} value={quota.value} />
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Routing rules">
        <SettingsBlock>
          <p className={`${settingsHelp} mb-2`}>{remoteControlReason('app.smart-selection.provider-rules', hostName)}</p>
          <RemoteHelperRules
            host={hostName}
            connected={connected}
            loading={rulesRead?.owner === ownerRef.current.token && rulesRead.loading}
            value={rulesRead?.owner === ownerRef.current.token ? rulesRead.value : undefined}
          />
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Auto budget">
        <SettingsBlock>
          <RemoteAutoBudget
            host={hostName}
            connected={connected}
            loading={budgetRead?.owner === ownerRef.current.token && budgetRead.loading}
            value={budgetRead?.owner === ownerRef.current.token ? budgetRead.value : undefined}
          />
        </SettingsBlock>
      </SettingsSection>

      <ConfirmDestructiveAction
        open={confirmReset}
        title="Reset helper presets?"
        description="The host replaces its helper presets with the built-in values."
        confirmLabel="Reset presets"
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => { setConfirmReset(false); void saveRouting('reset'); }}
      />
    </SettingsPage>
  );
}
