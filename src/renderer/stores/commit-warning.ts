import { useToastStore } from './toastStore';

/** Tell the person who confirmed a delete about a commit it could not make sure of. Stays until they dismiss it. */
export function warnAboutCommit(name: string, commitWarning: string | undefined): void {
  if (commitWarning) useToastStore.getState().addToast(`${name} was deleted. ${commitWarning}`, 'error', undefined, undefined, true);
}
