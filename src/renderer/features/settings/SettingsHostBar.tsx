import { textRole } from '../../components/typography';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { SettingsSelect } from './SettingsLayout';
import { settingsComputerOptionLabel, useSettingsHost, useSettingsHostStore } from './settingsHostStore';

/**
 * Persistent top bar inside Settings when Annex has paired computers (#4700).
 * Lets the user switch between this computer and any paired computer, and keeps
 * an unmistakable "Editing <computer>" label visible while scrolling.
 */
export function SettingsHostBar() {
  const satellites = useAnnexClientStore((s) => s.satellites);
  const { satellite, hostId, hostName, connected } = useSettingsHost();
  const setHostId = useSettingsHostStore((s) => s.setHostId);

  if (satellites.length === 0) return null;

  return (
    <div
      data-testid="settings-host-bar"
      className="flex-shrink-0 border-b border-surface-0 bg-ctp-base px-10 py-2.5 flex items-center gap-3"
    >
      <label htmlFor="settings-computer-select" className={textRole.caption}>
        Computer
      </label>
      <SettingsSelect
        id="settings-computer-select"
        aria-label="Settings computer"
        data-testid="settings-computer-select"
        value={hostId ?? ''}
        onChange={(value) => setHostId(value || null)}
        className="min-w-[180px] max-w-[260px]"
        emptyLabel="This computer"
        options={satellites.map((sat) => ({ value: sat.id, label: settingsComputerOptionLabel(sat, satellites) }))}
      />
      <span
        data-testid="settings-editing-label"
        className={satellite ? `${textRole.label} ${textRole.emphasis}` : textRole.help}
      >
        {satellite ? `Editing ${hostName}` : 'Editing this computer'}
      </span>
      {satellite && !connected && (
        <span data-testid="settings-host-status" className={textRole.help}>
          {satellite.needsPairing ? 'Needs pairing' : 'Offline'}
        </span>
      )}
    </div>
  );
}
