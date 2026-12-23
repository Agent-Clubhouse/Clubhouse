/**
 * App settings, Helpers (#2232): the app-wide cap on running helpers across
 * every orchestrator, and the default helper template. Each agent's own
 * switches are in its Orchestration card and on its Helpers settings page.
 * Auto and the difficulty presets are on Smart selection (#3186).
 */

import { useEffect, useState } from 'react';
import { readThen } from '../../hooks/useRead';
import { useBusy } from '../../hooks/useSaving';
import { errorText } from '../../../shared/error-text';
import { MAX_HELPER_LIMIT } from '../../../shared/orchestration-policy';
import { isListed, type ManagedResult } from '../../../shared/managed-agents-types';
import { parseHelperCount, useGlobalHelperCap } from '../agents/helpers/orchestration-hooks';
import { SettingsField, SettingsPage, SettingsSection, SettingsToggleField, settingsInput } from './SettingsLayout';
import { errorText as managedErrorText, managed, unwrap, useManagedTemplates } from '../managed/managedApi';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { reportChromeActionFailed, type ChromeAction } from '../../chrome/telemetry';
import { OrchestrationIntro } from './OrchestrationIntro';
import { RemoteHelpersSettingsView } from './RemoteHelpersSettingsView';

/** One saved choice: read once, shown as soon as it is picked, and put back when the save fails. */
function useManagedChoice<T>(read: () => Promise<ManagedResult<T>>, write: (value: T) => Promise<ManagedResult<unknown>>, action: ChromeAction) {
  const [value, setValue] = useState<T | null>(null);
  const { busy: saving, error, setError, run } = useBusy();
  // A failure is shown under the field.
  useEffect(() => readThen(() => unwrap(read()), setValue, (err) => setError(managedErrorText(err))), []);

  const choose = async (next: T) => {
    const previous = value;
    setValue(next);
    await run(() => unwrap(write(next)), (err) => {
      reportChromeActionFailed(action, err);
      setValue(previous);
      return managedErrorText(err);
    });
  };
  return { value, error, saving, choose };
}

/**
 * Clubhouse-managed agents (#2899): the template a helper gets when its
 * orchestrator names none, and whether an orchestrator may name another one or
 * change parts for one helper (off by default).
 */
function DefaultHelperTemplateSection() {
  const { value: templates, error: listError } = useManagedTemplates();
  const template = useManagedChoice(() => managed().getDefaultHelperTemplate(), (id) => managed().setDefaultHelperTemplate(id), 'helpers_default_template_save');
  const choice = useManagedChoice(() => managed().getHelperTemplateChoice(), (on) => managed().setHelperTemplateChoice(on), 'helpers_template_choice_save');
  const current = template.value;
  const shownError = template.error ?? listError;
  return (
    <SettingsSection title="Template">
      <SettingsField
        label="Default helper template"
        htmlFor="helpers-default-template"
        help={shownError
          ? <span className="text-ctp-error" role="alert">{shownError}</span>
          : 'Used when an orchestrator starts a helper without naming one. Helpers are always Clubhouse managed.'}
      >
        <select
          id="helpers-default-template"
          className={`${settingsInput} w-[200px]`}
          value={current ?? ''}
          disabled={!templates || current === null || template.saving}
          onChange={(e) => void template.choose(e.target.value)}
          data-testid="helpers-default-template"
        >
          {current !== null && templates && !templates.some((t) => t.id === current) && <option value={current}>{current}</option>}
          {/* Retired built-ins (D71) aren't offered, but one already chosen stays shown. */}
          {(templates ?? []).filter((t) => isListed(t) || t.id === current).map((t) => <option key={t.id} value={t.id}>{t.name}{t.builtin ? '' : ' (yours)'}</option>)}
        </select>
      </SettingsField>
      <SettingsToggleField
        label="Let orchestrators choose helper templates"
        help={choice.error
          ? <span className="text-ctp-error" role="alert" data-testid="helpers-template-choice-error">{choice.error}</span>
          : <span id="helpers-template-choice-help">{choice.value
            ? 'An orchestrator can name any template, and add or leave out parts, for one helper. Nothing it picks is saved.'
            : 'Every helper gets the default helper template. An orchestrator that names another template or changes parts is told to ask you.'}</span>}
        aria-describedby={choice.error ? undefined : 'helpers-template-choice-help'}
        checked={choice.value === true}
        disabled={choice.value === null || choice.saving}
        onChange={(on) => void choice.choose(on)}
        data-testid="helpers-template-choice"
      />
    </SettingsSection>
  );
}

export function HelpersSettingsView({ hideComputerSelect = false }: { hideComputerSelect?: boolean } = {}) {
  const [host, setHost] = useState(''), [dirty, setDirty] = useState(false);
  const satellites = useAnnexClientStore(s => s.satellites);
  if (hideComputerSelect) return <LocalHelpersSettingsView onDirty={setDirty} />;
  return <><label>Computer <select aria-label="Helpers computer" value={host} disabled={dirty} onChange={event => setHost(event.target.value)}>
    <option value="">This computer</option>{satellites.filter(s => s.fingerprint).map(s => <option key={s.fingerprint} value={s.fingerprint}>{s.alias || s.fingerprint}{s.state !== 'connected' ? ' (offline)' : ''}</option>)}
  </select></label>{host ? <RemoteHelpersSettingsView key={host} host={host} label={satellites.find(s => s.fingerprint === host)?.alias || 'Selected computer'} onDirty={setDirty} /> : <LocalHelpersSettingsView onDirty={setDirty} />}</>;
}

function LocalHelpersSettingsView({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { cap, loaded } = useGlobalHelperCap();
  const [draft, setDraft] = useState('');
  const { busy: saving, error: capError, setError: setCapError, run } = useBusy();
  useEffect(() => { if (loaded) setDraft(String(cap)); }, [cap, loaded]);
  useEffect(() => { onDirty(loaded && draft !== String(cap)); return () => onDirty(false); }, [draft, cap, loaded, onDirty]);

  const saveCap = async () => {
    const parsed = parseHelperCount(draft, MAX_HELPER_LIMIT);
    if ('error' in parsed) { setCapError(parsed.error); return; }
    setCapError(null);
    if (parsed.value === cap) return;
    await run(() => window.clubhouse.app.saveOrchestrationSettings({ globalHelperCap: parsed.value }), (err) => {
      reportChromeActionFailed('helpers_global_cap_save', err);
      setDraft(String(cap));
      return `Couldn’t save. ${errorText(err)}`;
    });
  };

  return (
    <SettingsPage
      title="Helpers"
      description="Limits for agents that orchestrate helpers. Each agent’s own switches are in its Orchestration card and on its Helpers settings page."
      testId="helpers-settings"
    >
      <OrchestrationIntro />

      <SettingsSection title="Limits">
        <SettingsField
          label="Helpers running at once"
          htmlFor="helpers-global-cap"
          help={capError
            ? <span className="text-ctp-error" data-testid="helpers-global-cap-error">{capError}</span>
            : 'Across every orchestrator in every project. No agent can be set to more than this.'}
        >
          <input
            id="helpers-global-cap"
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_HELPER_LIMIT}
            step={1}
            value={draft}
            disabled={!loaded || saving}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => void saveCap()}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveCap(); } }}
            className={`${settingsInput} w-[70px]`}
            data-testid="helpers-global-cap"
          />
        </SettingsField>
      </SettingsSection>

      <DefaultHelperTemplateSection />
    </SettingsPage>
  );
}
