/** Settings > Dispatcher > Scribe: the switch, and what a person does with a running Scribe. */
import { shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { existingScribeNotes } from '../services/scribe/scribe-notes';
import { scribeOverview, stopScribe, switchScribes } from '../services/scribe/scribe-service';
import { handle, handleNoArgs } from './handle';
import { booleanArg, stringArg } from './validation';

export function registerScribeHandlers(): void {
  const scribeId = stringArg({ minLength: 1, maxLength: 200 });

  handleNoArgs(IPC.SCRIBE.GET_OVERVIEW, () => scribeOverview());

  handle(IPC.SCRIBE.SET_ENABLED, [booleanArg()], (enabled) => switchScribes(enabled));

  handle(IPC.SCRIBE.STOP, [scribeId], async (id): Promise<void> => { await stopScribe(id); });

  // Main finds the file from the id: the window can't name one.
  handle(IPC.SCRIBE.OPEN_NOTES, [scribeId], async (id): Promise<void> => {
    const file = await existingScribeNotes(id);
    if (!file) throw new Error('This Scribe has no notes yet.');
    const failed = await shell.openPath(file);
    if (failed) throw new Error(failed);
  });
}
