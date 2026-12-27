import { accessForLegacyToggle, accessFromLegacy, type AccessLevel } from '../../../../shared/agent-access';
import { textRole } from '../../../components/typography';
import { Button } from '../../../components/Button';
import { AccessSelect, accessHelp } from '../AccessSelect';
import { Field, FieldLabel, inputClass, selectClass, textareaClass } from '../agentSettingsUi';
import { pickQuickAccess } from './quickDefaultsDraft';
import type { QuickDefaultsSettings } from './useQuickDefaults';

export function QuickDefaultsPage({ quick, agentName, agentAccess, providerId, cliName, permissionsSupported, models, disabled }: {
  quick: QuickDefaultsSettings;
  agentName: string;
  /** The agent's own Access, which a legacy on/off save follows. */
  agentAccess: AccessLevel;
  providerId: string;
  cliName: string;
  permissionsSupported: boolean;
  models: ReadonlyArray<{ id: string; label: string }>;
  disabled: boolean;
}) {
  if (quick.source === 'failed') {
    return (
      <div className={`mb-2 ${textRole.error}`}>
        <p role="alert">Quick agent defaults are unavailable. Check the settings file and file access, then refresh before editing.</p>
        <Button kind="quiet" onClick={quick.readAgain}>Read defaults again</Button>
      </div>
    );
  }
  if (quick.source !== 'ready') return null;

  // What the picker shows: a level picked here, else the saved one, else the app's Default access,
  // which quick agents start at when nothing is saved. A legacy save with only the flag on starts at the old
  // mode's level: this agent's, when it is on too (main read it with the same mode), else Auto as the shared
  // reading has it.
  const draft = quick.value;
  const legacyOn = accessForLegacyToggle(agentAccess, true, 'auto');
  const notSet = draft.access === undefined && draft.freeAgentMode === undefined;
  const shown: AccessLevel = draft.access ?? (draft.freeAgentMode ? legacyOn : draft.freeAgentMode === false ? accessFromLegacy(false, 'auto') : quick.defaultAccess);

  return (
    <>
      <p className={`${textRole.help} mb-3`}>Used for quick runs launched from the desktop with {agentName} selected as their parent. Helpers use their helper template and orchestration settings instead. Actions have their own launch settings. Remote quick runs may use only some of these defaults.</p>
      <Field label="Model" htmlFor="agent-settings-qad-model">
        {quick.custom && (
          <input
            type="text"
            aria-label="Custom quick agent model"
            value={quick.customText}
            onChange={(e) => quick.edit({ custom: true, customModel: e.target.value })}
            placeholder="e.g. claude-opus-4-6"
            disabled={disabled}
            spellCheck={false}
            className={`${inputClass} w-44`}
          />
        )}
        <select
          id="agent-settings-qad-model"
          value={quick.custom ? 'custom' : draft.model}
          onChange={(e) => quick.chooseModel(e.target.value)}
          disabled={disabled}
          className={selectClass}
        >
          {models.map((opt) => (
            <option key={opt.id} value={opt.id}>{opt.label}</option>
          ))}
          <option value="custom">Custom...</option>
        </select>
      </Field>
      <Field
        label="Access"
        htmlFor="agent-settings-qad-access"
        help={!permissionsSupported ? `Set by ${cliName}.`
          : notSet ? `Not set, so quick agents start at the app's Default access. ${accessHelp(shown)}`
            : `Quick agents start at this level. ${accessHelp(shown)}`}
      >
        <AccessSelect
          id="agent-settings-qad-access"
          aria-label="Quick agent access"
          value={shown}
          onChange={(level) => quick.edit(pickQuickAccess(level))}
          providerId={providerId}
          disabled={disabled || !permissionsSupported}
          className={selectClass}
        />
      </Field>
      <div className="h-2.5" />
      <FieldLabel htmlFor="agent-settings-qad-prompt">Extra instructions</FieldLabel>
      <textarea
        id="agent-settings-qad-prompt"
        value={draft.systemPrompt}
        onChange={(e) => quick.edit({ systemPrompt: e.target.value })}
        disabled={disabled}
        placeholder="Extra instructions for desktop quick runs with this agent as parent"
        className={`${textareaClass} h-[88px]`}
        spellCheck={false}
      />
      <div className="h-3.5" />
      <FieldLabel htmlFor="agent-settings-qad-tools">Allowed tools, one per line</FieldLabel>
      <textarea
        id="agent-settings-qad-tools"
        value={draft.allowedTools}
        onChange={(e) => quick.edit({ allowedTools: e.target.value })}
        disabled={disabled}
        placeholder={'Bash(npm test:*)\nEdit\nWrite'}
        className={`${textareaClass} h-[82px]`}
        spellCheck={false}
      />
      {quick.error && <p role="alert" className={`${textRole.error} mt-1`}>{quick.error}</p>}
    </>
  );
}
