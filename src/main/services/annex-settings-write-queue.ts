import type { AnnexSettings } from '../../shared/types';
import type { SettingsCommitPrecondition } from './settings-store';
import { settingsChanged } from '../telemetry/feature-events';

/** Serialize persistence and its runtime effect as one operation, for local and remote settings. */
export function createAnnexSettingsWriteQueue(deps: {
  read(): AnnexSettings;
  save(settings: AnnexSettings, precondition?: SettingsCommitPrecondition): Promise<void>;
  apply(settings: AnnexSettings, previous: AnnexSettings): void;
}) {
  let writes: Promise<unknown> = Promise.resolve();
  const run = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writes.then(work, work);
    writes = next;
    return next;
  };
  const save = (change: (current: AnnexSettings) => AnnexSettings, precondition?: SettingsCommitPrecondition): Promise<AnnexSettings> => run(async () => {
    precondition?.check();
    const previous = deps.read();
    const settings = change(previous);
    if (precondition) await deps.save(settings, precondition);
    else await deps.save(settings);
    settingsChanged('annex');
    deps.apply(settings, previous);
    return settings;
  });
  return { run, save };
}
