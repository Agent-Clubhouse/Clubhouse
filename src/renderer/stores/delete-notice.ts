import type { AgentDeleteResult } from '../../shared/types';
import { useToastStore } from './toastStore';

/**
 * Tell the person who confirmed a delete what is left to act on, now that its dialog closed: its own folder, Git record
 * or commits, and its helpers' folders. Stays until they dismiss it.
 */
export function showDeleteNotice(name: string, { notice, helpers }: Pick<AgentDeleteResult, 'notice' | 'helpers'>): void {
  const text = [notice, helpers?.folderNotes].filter(Boolean).join(' ');
  if (text) useToastStore.getState().addToast(`${name} was deleted. ${text}`, 'error', undefined, undefined, true);
}
