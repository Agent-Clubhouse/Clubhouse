/** Settings > Dispatcher > Scribe: the switch, and what a person does with a running Scribe. */
import { shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { handle, handleNoArgs } from './handle';
import { booleanArg, stringArg } from './validation';

const loadScribeService = () => import(/* webpackChunkName: "scribe" */ '../services/scribe/scribe-service');
const loadScribeNotes = () => import(/* webpackChunkName: "scribe" */ '../services/scribe/scribe-notes');

export function registerScribeHandlers(): void {
  const scribeId = stringArg({ minLength: 1, maxLength: 200 });

  handleNoArgs(IPC.SCRIBE.GET_OVERVIEW, async () => (await loadScribeService()).scribeOverview());

  handle(IPC.SCRIBE.SET_ENABLED, [booleanArg()], async (enabled) => (await loadScribeService()).switchScribes(enabled));

  handle(IPC.SCRIBE.STOP, [scribeId], async (id): Promise<void> => { await (await loadScribeService()).stopScribe(id); });

  // Main finds the file from the id: the window can't name one.
  handle(IPC.SCRIBE.OPEN_NOTES, [scribeId], async (id): Promise<void> => {
    const file = await (await loadScribeNotes()).existingScribeNotes(id);
    if (!file) throw new Error('This Scribe has no notes yet.');
    const failed = await shell.openPath(file);
    if (failed) throw new Error(failed);
  });
}
