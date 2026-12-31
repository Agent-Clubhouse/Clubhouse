import { useToastStore } from './toastStore';

/**
 * Tell the person who confirmed a delete about a commit it could not make sure of, and what is left of its helpers'
 * folders. Stays until they dismiss it.
 */
export function warnAboutCommit(name: string, commitWarning: string | undefined, helperFolderNotes?: string): void {
  const warning = [commitWarning, helperFolderNotes].filter(Boolean).join(' ');
  if (warning) useToastStore.getState().addToast(`${name} was deleted. ${warning}`, 'error', undefined, undefined, true);
}
