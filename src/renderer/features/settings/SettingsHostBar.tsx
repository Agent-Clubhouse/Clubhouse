import { useAnnexClientStore } from '../../stores/annexClientStore';
import { settingsInput } from './SettingsLayout';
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
      <label htmlFor="settings-computer-select" className="text-xs text-ctp-subtext0">
        Computer
      </label>
      <select
        id="settings-computer-select"
        aria-label="Settings computer"
        data-testid="settings-computer-select"
        value={hostId ?? ''}
        onChange={(e) => setHostId(e.target.value || null)}
        className={`${settingsInput} min-w-[180px] max-w-[260px]`}
      >
        <option value="">This computer</option>
        {satellites.map((sat) => (
          <option key={sat.id} value={sat.id}>
            {settingsComputerOptionLabel(sat, satellites)}
          </option>
        ))}
      </select>
      <span
        data-testid="settings-editing-label"
        className={satellite ? 'text-[13px] font-medium text-ctp-text' : 'text-xs text-ctp-overlay1'}
      >
        {satellite ? `Editing ${hostName}` : 'Editing this computer'}
      </span>
      {satellite && !connected && (
        <span data-testid="settings-host-status" className="text-xs text-ctp-overlay1">
          {satellite.needsPairing ? 'Needs pairing' : 'Offline'}
        </span>
      )}
    </div>
  );
}
