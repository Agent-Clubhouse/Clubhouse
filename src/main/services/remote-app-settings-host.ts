/** Human settings and local IPC share the same runtime effects; this is not an agent tool. */
import type { AnnexSettings } from '../../shared/types';
import type { SettingsCommitPrecondition } from './settings-store';
interface AnnexHost {
  serverListening?(): boolean;
  save(change: (current: AnnexSettings) => AnnexSettings, precondition?: SettingsCommitPrecondition): Promise<AnnexSettings>;
  reset(precondition?: SettingsCommitPrecondition): Promise<void>;
}
let annex: AnnexHost | undefined;
let restart: (() => Promise<void>) | undefined;
export function setRemoteAnnexSettingsHost(host: AnnexHost): void { annex = host; }
export function setRemoteAppRestartHost(run: () => Promise<void>): void { restart = run; }
export function getRemoteAnnexSettingsHost(): AnnexHost {
  if (!annex) throw new Error('Annex settings are not ready');
  return annex;
}
export function restartFromSettings(): Promise<void> {
  if (!restart) throw new Error('App restart is not ready');
  return restart();
}

export function remoteAnnexServerListening(): boolean | undefined { return annex?.serverListening?.(); }
