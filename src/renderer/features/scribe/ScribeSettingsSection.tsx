/**
 * Settings > Dispatcher > Scribe: whether the Dispatcher may start Scribes,
 * and the running ones with their notes and a way to stop them (docs/scribe.md).
 * Starting and changing one is asked of the Dispatcher.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScribeOverview } from '../../../shared/scribe';
import { Button } from '../../components/Button';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { formatWhen } from '../agents/chat/MessageBlocks';
import { SettingsBlock, SettingsSection, SettingsToggleField, settingsError, settingsHelp } from '../settings/SettingsLayout';

export function ScribeSettingsSection() {
  const api = window.clubhouse.scribe;
  const [overview, setOverview] = useState<ScribeOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Counts the reads, so an older answer never replaces a newer one. */
  const newest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++newest.current;
    try {
      const next = await api.getOverview();
      if (mine === newest.current) { setOverview(next); setLoadError(null); }
    } catch (err) {
      // telemetry-exempt: shown in the section
      if (mine === newest.current) setLoadError(ipcErrorMessage(err));
    }
  }, [api]);

  useEffect(() => {
    void load();
    const unfollow = api.onChanged(() => { void load(); });
    return () => { newest.current += 1; unfollow(); };
  }, [api, load]);

  const run = async (failed: string, action: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try {
      await action();
      await load();
    } catch (err) {
      // telemetry-exempt: shown in the section
      setActionError(`${failed} ${ipcErrorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="dispatcher-scribe-section">
      <SettingsSection title="Scribe">
        {overview && (
          <>
            <SettingsToggleField
              label="Enable Scribe"
              help="Let the Dispatcher start Scribes: helpers that watch agents for a set time and take notes. Scribes are instructed to observe and report only, and Codex runs them read-only. Turning this off stops the running ones; their notes stay."
              checked={overview.enabled}
              disabled={busy}
              onChange={(on) => void run('Could not change that.', () => api.setEnabled(on))}
              data-testid="scribe-enabled"
            />
            <SettingsBlock>
              {overview.scribes.length === 0 ? (
                <p className={settingsHelp} data-testid="scribe-empty-list">No Scribes are running. Ask the Dispatcher to watch an agent or a project.</p>
              ) : (
                <ul className="flex flex-col gap-2" aria-label="Running Scribes">
                  {overview.scribes.map((scribe) => (
                    <li key={scribe.id} className="flex items-center gap-3" data-testid={`scribe-${scribe.id}`}>
                      <div className="flex-1 min-w-0">
                        <p className="text-[13px] text-ctp-text truncate">{scribe.title}</p>
                        <p className={settingsHelp}>Ends {formatWhen(scribe.endsAt)}</p>
                      </div>
                      <Button kind="ghost" disabled={busy || !scribe.hasNotes} onClick={() => void run('Could not open the notes.', () => api.openNotes(scribe.id))} title={scribe.hasNotes ? undefined : 'No notes yet'} aria-label={`Open notes of ${scribe.title}`}>
                        Open notes
                      </Button>
                      <Button kind="ghost" disabled={busy} onClick={() => void run('Could not stop it.', () => api.stop(scribe.id))} aria-label={`Stop ${scribe.title}`}>
                        Stop
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </SettingsBlock>
          </>
        )}
        {!overview && !loadError && <SettingsBlock><p className={settingsHelp} role="status">Loading Scribe settings</p></SettingsBlock>}
        {loadError && (
          <SettingsBlock className="flex items-center gap-3">
            <p className={settingsError} role="alert">Could not load Scribe settings. {loadError}</p>
            <Button onClick={() => void load()}>Retry</Button>
          </SettingsBlock>
        )}
        {actionError && <p className={`${settingsError} mt-1.5`} role="alert">{actionError}</p>}
      </SettingsSection>
    </div>
  );
}
