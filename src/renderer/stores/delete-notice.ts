import type { AgentDeleteResult } from '../../shared/types';
import { useToastStore } from './toastStore';

/**
 * Tell the person who confirmed a delete what is left to act on: its own folder, Git record or commits, and its
 * helpers' folders. Its dialog closes, and with `ok` false shows only why the agent stayed, although helpers can be
 * gone by then. Stays until they dismiss it.
 */
export function showDeleteNotice(name: string, { ok, notice, helpers }: Pick<AgentDeleteResult, 'ok' | 'notice' | 'helpers'>): void {
  const text = [ok && notice, helpers?.folderNotes].filter(Boolean).join(' ');
  if (!text) return;
  const what = ok ? `${name} was deleted.` : `${name} was not deleted, but some of its helpers were.`;
  useToastStore.getState().addToast(`${what} ${text}`, 'error', undefined, undefined, true);
}
