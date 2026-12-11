import { useEffect, useRef, useState } from 'react';
import type { MobileDispatcherSettings } from '../../../main/services/mobile-dispatcher-settings';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { remoteCommand, remoteRead } from '../../services/remote-commands';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { RemoteDispatcherUsage } from '../annex/RemoteDispatcherUsage';
import {
  SettingsBlock,
  SettingsField,
  SettingsPage,
  SettingsSection,
  settingsError,
  settingsHelp,
  settingsInput,
  settingsTextArea,
} from './SettingsLayout';
import { remoteControlReason } from './remoteCapabilityReasons';
import { RemoteVoiceSettingsSection } from './RemoteVoiceSettingsSection';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

type DispatcherDraft = { name: string; color: string; emoji: string; behavior: string; personality: string };
const draftOf = (value: MobileDispatcherSettings): DispatcherDraft => ({
  name: value.identity.name.value,
  color: value.identity.color.value,
  emoji: value.identity.emoji.value ?? '',
  behavior: value.behavior.value,
  personality: value.personality.value.text,
});

const validDispatcher = (value: unknown): value is MobileDispatcherSettings => {
  const v = value as MobileDispatcherSettings | null;
  return !!v && typeof v.agentId === 'string' && typeof v.identity?.name?.value === 'string'
    && typeof v.identity?.color?.value === 'string' && (v.identity?.emoji?.value === null || typeof v.identity?.emoji?.value === 'string')
    && typeof v.behavior?.value === 'string' && Array.isArray(v.behavior?.choices)
    && typeof v.personality?.value?.text === 'string' && typeof v.models?.byHand === 'boolean' && Array.isArray(v.models.roles)
    && v.behavior.choices.every((choice) => typeof choice?.id === 'string' && typeof choice.label === 'string')
    && v.models.roles.every((item) => typeof item?.id === 'string' && typeof item.label === 'string'
      && (item.pick === null || (typeof item.pick?.provider === 'string' && typeof item.pick.model === 'string'
        && (item.pick.effort === null || typeof item.pick.effort === 'string')
        && (item.pick.contextWindow === null || typeof item.pick.contextWindow === 'string'))))
    && !!v.clearChat && !!v.forgetEverything
    && (v.clearChat.expectedState === null || typeof v.clearChat.expectedState === 'string')
    && (v.forgetEverything.expectedState === null || typeof v.forgetEverything.expectedState === 'string');
};

type DispatcherOffRead = { error: 'dispatcher_off'; forgetEverything?: { expectedState: string | null } };
const dispatcherOff = (value: unknown): value is DispatcherOffRead => {
  const v = value as DispatcherOffRead | null;
  return !!v && v.error === 'dispatcher_off' && (v.forgetEverything === undefined
    || (!!v.forgetEverything && (v.forgetEverything.expectedState === null || typeof v.forgetEverything.expectedState === 'string')));
};

export function RemoteDispatcherSettingsView({ satelliteId, hostName }: { satelliteId: string; hostName: string }) {
  const satellite = useAnnexClientStore((state) => state.satellites.find((item) => item.id === satelliteId));
  const connected = satellite?.state === 'connected' && !satellite?.needsPairing;
  const usageContext = JSON.stringify([satelliteId, satellite?.id, satellite?.fingerprint, satellite?.state, satellite?.connectionGeneration, satellite?.needsPairing === true]);
  const usageOwner = useRef({ context: usageContext, token: Symbol() });
  if (usageOwner.current.context !== usageContext) usageOwner.current = { context: usageContext, token: Symbol() };
  const attemptRef = useRef(0);

  const [usageRead, setUsageRead] = useState<{ owner: symbol; value?: unknown; loading: boolean }>();
  const [enabled, setEnabled] = useState(satellite?.snapshot?.dispatcher?.enabled === true);
  const [settings, setSettings] = useState<MobileDispatcherSettings | null>(null);
  const [offForget, setOffForget] = useState<{ expectedState: string | null } | null>(null);
  const [draft, setDraft] = useState<DispatcherDraft | null>(null);
  const [dispatcherDirty, setDispatcherDirty] = useState(false);
  const [changedFields, setChangedFields] = useState<Set<keyof DispatcherDraft>>(new Set());
  const [byHand, setByHand] = useState(false);
  const [role, setRole] = useState('chat');
  const [roleDraft, setRoleDraft] = useState({ provider: '', model: 'default', effort: '', contextWindow: '' });
  const [modelDirty, setModelDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'clearChat' | 'forgetEverything' | null>(null);

  const pickRole = (value: MobileDispatcherSettings, id: string) => {
    const pick = value.models.roles.find((item) => item.id === id)?.pick;
    setRole(id);
    setRoleDraft({
      provider: pick?.provider ?? '',
      model: pick?.model ?? 'default',
      effort: pick?.effort ?? '',
      contextWindow: pick?.contextWindow ?? '',
    });
    setModelDirty(false);
  };

  const load = async () => {
    const attempt = ++attemptRef.current;
    const owner = usageOwner.current.token;
    setUsageRead({ owner, loading: true });
    setReadError(null);
    try {
      const value = await remoteRead(satelliteId, 'dispatcher-settings');
      if (attempt !== attemptRef.current) return;
      if (dispatcherOff(value)) {
        setUsageRead({ owner, loading: false });
        setEnabled(false);
        setSettings(null);
        setOffForget(value.forgetEverything ?? null);
        return;
      }
      if (!validDispatcher(value)) {
        throw new Error('The host did not share editable Dispatcher settings.');
      }
      setUsageRead({ owner, value: value.usage, loading: false });
      setEnabled(true);
      setSettings(value);
      setOffForget(null);
      const fresh = draftOf(value);
      setDraft((previous) => previous
        ? Object.fromEntries(Object.entries(fresh).map(([field, text]) => [
          field,
          changedFields.has(field as keyof DispatcherDraft) ? previous[field as keyof DispatcherDraft] : text,
        ])) as DispatcherDraft
        : fresh);
      if (!modelDirty) {
        setByHand(value.models.byHand);
        pickRole(value, role);
      }
    } catch (e) {
      if (attempt === attemptRef.current) {
        setReadError(messageOf(e));
        setUsageRead({ owner, loading: false });
      }
    }
  };

  useEffect(() => {
    if (connected) void load();
  }, [satelliteId, connected]);

  const act = async (label: string, action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(label);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const switchEnabled = (next: boolean): void => void act('Host confirmed the Dispatcher setting.', async () => {
    const result = await remoteCommand<{ enabled?: boolean }>(satelliteId, { type: 'dispatcher.setEnabled', enabled: next });
    if (typeof result?.enabled !== 'boolean') {
      throw new Error('The host did not return the Dispatcher state. Refresh before trying again.');
    }
    setEnabled(result.enabled);
    setOffForget(null);
    await load();
  });

  const saveDispatcher = (): void => void act('Host confirmed the Dispatcher settings.', async () => {
    if (!draft) return;
    const fields = Object.fromEntries([...changedFields].map((field) => [
      field,
      field === 'personality' ? { text: draft.personality } : field === 'emoji' ? draft.emoji || null : draft[field],
    ]));
    const value = await remoteCommand(satelliteId, { type: 'dispatcher.update', ...fields });
    if (!validDispatcher(value)) {
      throw new Error('The host confirmed the change but its settings could not be refreshed. Reload to verify saved values.');
    }
    setSettings(value);
    setDraft(draftOf(value));
    setDispatcherDirty(false);
    setChangedFields(new Set());
  });

  const saveModels = (): void => void act('Host confirmed the model choices.', async () => {
    if (!settings) throw new Error('Read the host model choices first.');
    const value = await remoteCommand(
      satelliteId,
      byHand !== settings.models.byHand
        ? { type: 'dispatcher.setModels', byHand }
        : {
          type: 'dispatcher.setModels',
          role,
          provider: roleDraft.provider,
          model: roleDraft.model,
          effort: roleDraft.effort || null,
          contextWindow: roleDraft.contextWindow || null,
        },
    );
    if (!validDispatcher(value)) {
      throw new Error('The host confirmed the change but its model settings could not be refreshed. Reload to verify.');
    }
    setSettings(value);
    setByHand(value.models.byHand);
    pickRole(value, role);
  });

  const runConfirmed = () => {
    const selected = confirm;
    setConfirm(null);
    if (!selected) return;
    const expectedState = settings ? settings[selected].expectedState : selected === 'forgetEverything' ? offForget?.expectedState : null;
    if (!expectedState) {
      setError('Reload the host settings before confirming this action.');
      return;
    }
    void act(
      selected === 'clearChat' ? 'Host confirmed the chat was cleared.' : 'Host confirmed its memory was forgotten.',
      async () => {
        await remoteCommand(satelliteId, { type: `dispatcher.${selected}`, expectedState });
        await load();
      },
    );
  };

  const locked = busy || !connected;

  return (
    <SettingsPage
      title="Dispatcher"
      description="One agent for the whole app. It remembers what you decided, checks in on your agents and gets work going across projects."
      actions={<Button kind="ghost" disabled={locked} onClick={() => void load()}>Refresh host settings</Button>}
      testId="remote-dispatcher-settings"
    >
      {!connected && <p role="status" className={`${settingsHelp} mt-3`}>Reconnect to {hostName} to change its Dispatcher settings.</p>}
      {error && <p role="alert" className={`${settingsError} mt-3`}>{error}</p>}
      {notice && <p role="status" className={`${settingsHelp} mt-3`}>{notice}</p>}
      {readError && <p role="status" className={`${settingsHelp} mt-3`}>{readError}</p>}

      <div className="mt-[22px]">
        <SettingsField
          label="Dispatcher"
          help={`Controls whether the Dispatcher is turned on for ${hostName}.`}
        >
          <Toggle
            aria-label="Dispatcher"
            checked={enabled}
            disabled={locked}
            onChange={(next) => switchEnabled(next)}
          />
        </SettingsField>
      </div>

      {enabled && settings && draft && (
        <>
          <SettingsSection
            title="Identity"
            actions={
              <Button disabled={locked || !dispatcherDirty} onClick={saveDispatcher}>
                Save Dispatcher settings
              </Button>
            }
          >
            <SettingsField label="Name" htmlFor="remote-dispatcher-name">
              <input
                id="remote-dispatcher-name"
                aria-label="Dispatcher name"
                className={`${settingsInput} w-[220px]`}
                value={draft.name}
                disabled={locked}
                maxLength={settings.identity.name.maxLength}
                onChange={(e) => {
                  setDraft({ ...draft, name: e.target.value });
                  setDispatcherDirty(true);
                  setChangedFields((prev) => new Set([...prev, 'name']));
                }}
              />
            </SettingsField>
            <SettingsField label="Color" htmlFor="remote-dispatcher-color">
              <input
                id="remote-dispatcher-color"
                aria-label="Dispatcher color"
                className={`${settingsInput} w-[180px]`}
                value={draft.color}
                disabled={locked}
                onChange={(e) => {
                  setDraft({ ...draft, color: e.target.value });
                  setDispatcherDirty(true);
                  setChangedFields((prev) => new Set([...prev, 'color']));
                }}
              />
            </SettingsField>
            <SettingsField label="Emoji" htmlFor="remote-dispatcher-emoji">
              <input
                id="remote-dispatcher-emoji"
                aria-label="Dispatcher emoji"
                className={`${settingsInput} w-[140px]`}
                value={draft.emoji}
                disabled={locked}
                onChange={(e) => {
                  setDraft({ ...draft, emoji: e.target.value });
                  setDispatcherDirty(true);
                  setChangedFields((prev) => new Set([...prev, 'emoji']));
                }}
              />
            </SettingsField>
            <SettingsBlock>
              <label htmlFor="remote-dispatcher-personality" className="block text-[13px] text-ctp-text mb-1">
                Personality
              </label>
              <textarea
                id="remote-dispatcher-personality"
                aria-label="Dispatcher personality"
                className={settingsTextArea}
                rows={4}
                value={draft.personality}
                disabled={locked}
                maxLength={settings.personality.maxLength}
                onChange={(e) => {
                  setDraft({ ...draft, personality: e.target.value });
                  setDispatcherDirty(true);
                  setChangedFields((prev) => new Set([...prev, 'personality']));
                }}
              />
              <p className={`${settingsHelp} mt-1`}>Personality changes apply at its next start.</p>
            </SettingsBlock>
          </SettingsSection>

          <SettingsSection title="Behavior">
            <SettingsField label="Behavior" htmlFor="remote-dispatcher-behavior">
              <select
                id="remote-dispatcher-behavior"
                aria-label="Dispatcher behavior"
                className={`${settingsInput} w-[200px]`}
                value={draft.behavior}
                disabled={locked}
                onChange={(e) => {
                  setDraft({ ...draft, behavior: e.target.value });
                  setDispatcherDirty(true);
                  setChangedFields((prev) => new Set([...prev, 'behavior']));
                }}
              >
                {settings.behavior.choices.map((choice) => (
                  <option key={choice.id} value={choice.id}>{choice.label}</option>
                ))}
              </select>
            </SettingsField>
            <SettingsField label="Choose models yourself" help={settings.models.note}>
              <Toggle
                aria-label="Choose models yourself"
                checked={byHand}
                disabled={locked}
                onChange={(checked) => { setByHand(checked); setModelDirty(true); }}
              />
            </SettingsField>
            {byHand && settings.models.byHand && (
              <>
                <SettingsField label="Job" htmlFor="remote-dispatcher-job">
                  <select
                    id="remote-dispatcher-job"
                    aria-label="Dispatcher job"
                    disabled={locked || modelDirty}
                    className={`${settingsInput} w-[220px]`}
                    value={role}
                    onChange={(e) => pickRole(settings, e.target.value)}
                  >
                    {settings.models.roles.map((item) => (
                      <option key={item.id} value={item.id}>{item.label}</option>
                    ))}
                  </select>
                </SettingsField>
                {(['provider', 'model', 'effort', 'contextWindow'] as const).map((field) => (
                  <SettingsField
                    key={field}
                    label={field === 'provider' ? 'CLI' : field === 'contextWindow' ? 'Context' : field === 'model' ? 'Model' : 'Effort'}
                    htmlFor={`remote-dispatcher-${field}`}
                  >
                    <input
                      id={`remote-dispatcher-${field}`}
                      aria-label={`Dispatcher ${field}`}
                      className={`${settingsInput} w-[220px]`}
                      value={roleDraft[field]}
                      disabled={locked}
                      onChange={(e) => { setRoleDraft({ ...roleDraft, [field]: e.target.value }); setModelDirty(true); }}
                    />
                  </SettingsField>
                ))}
                <SettingsBlock>
                  <p className={settingsHelp}>
                    Use the host CLI and model identifiers. Blank effort and context use that CLI&apos;s defaults. The host validates each choice.
                  </p>
                </SettingsBlock>
              </>
            )}
            <SettingsBlock className="flex items-center gap-2">
              <Button disabled={locked || !modelDirty} onClick={saveModels}>Save model choices</Button>
              {modelDirty && (
                <Button kind="ghost" disabled={locked} onClick={() => { setByHand(settings.models.byHand); pickRole(settings, role); }}>
                  Discard model edit
                </Button>
              )}
            </SettingsBlock>
          </SettingsSection>
          <RemoteVoiceSettingsSection
            fingerprint={satellite?.fingerprint || satelliteId}
            hostName={hostName}
            connected={connected}
            generation={satellite?.connectionGeneration ?? 0}
          />
        </>
      )}

      <SettingsSection title="Usage">
        <SettingsBlock>
          <RemoteDispatcherUsage
            host={hostName}
            connected={connected}
            loading={usageRead?.owner === usageOwner.current.token && usageRead.loading}
            value={usageRead?.owner === usageOwner.current.token ? usageRead.value : undefined}
          />
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Connected agents">
        <SettingsField
          label="Connected agents"
          help={remoteControlReason('app.dispatcher.open-card', hostName)}
          disabled
        />
      </SettingsSection>

      <SettingsSection title="Lead">
        <SettingsField
          label="Network lead"
          help={remoteControlReason('app.dispatcher.lead', hostName)}
          disabled
        />
      </SettingsSection>

      <SettingsSection title="Reset">
        {enabled && settings && (
          <SettingsField
            label="Clear chat"
            help="Starts a fresh Dispatcher conversation while keeping its memory and agents."
          >
            <Button disabled={locked || !settings.clearChat.expectedState} onClick={() => setConfirm('clearChat')}>
              Clear chat
            </Button>
          </SettingsField>
        )}
        {(enabled && settings) || (!enabled && !settings && offForget) ? (
          <SettingsField
            label="Forget everything"
            help="Removes remembered Dispatcher notes and memory on this computer. This cannot be undone."
          >
            <Button
              kind="danger"
              disabled={locked || !(settings ? settings.forgetEverything.expectedState : offForget?.expectedState)}
              onClick={() => setConfirm('forgetEverything')}
            >
              Forget everything
            </Button>
          </SettingsField>
        ) : null}
      </SettingsSection>

      <ConfirmDestructiveAction
        open={confirm !== null}
        title={confirm === 'clearChat' ? 'Clear this Dispatcher chat?' : 'Forget this Dispatcher memory?'}
        description={confirm === 'clearChat'
          ? 'The host starts a new chat. Its memory and agents stay.'
          : 'The host removes its remembered Dispatcher information. This cannot be undone.'}
        confirmLabel={confirm === 'clearChat' ? 'Clear chat' : 'Forget everything'}
        onCancel={() => setConfirm(null)}
        onConfirm={runConfirmed}
      />
    </SettingsPage>
  );
}
