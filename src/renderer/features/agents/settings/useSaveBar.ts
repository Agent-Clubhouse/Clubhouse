import { useEffect, useMemo, useState } from 'react';
import { reportChromeActionFailed } from '../../../chrome/telemetry';
import { useToastStore } from '../../../stores/toastStore';
import { useAgentSettingsPages, type AgentSettingsPage } from '../agentSettingsPages';
import { joinNames } from '../../../../shared/join-names';

/** A group of text edits that waits for the bar. */
interface BarDraft {
  dirty: boolean;
  saving: boolean;
  save: () => Promise<void>;
  discard: () => void;
}

interface BarItem {
  /** How the bar and its toast name it. */
  name: string;
  save: () => Promise<void>;
  discard: () => void;
}

/** The save bar, for the text edits that wait for it: quick agent defaults. */
export function useSaveBar({ quick }: { quick: BarDraft }) {
  const setDirtyPages = useAgentSettingsPages((s) => s.setDirtyPages);
  const releaseDirtyPages = useAgentSettingsPages((s) => s.releaseDirtyPages);

  const items: BarItem[] = [];
  if (quick.dirty) items.push({ name: 'quick agent defaults', save: quick.save, discard: quick.discard });

  const dirtyPages = useMemo<AgentSettingsPage[]>(() => (quick.dirty ? ['quick'] : []), [quick.dirty]);

  useEffect(() => {
    setDirtyPages(dirtyPages);
  }, [dirtyPages, setDirtyPages]);

  // Nothing here is unsaved once the view is gone.
  useEffect(() => () => releaseDirtyPages(), [releaseDirtyPages]);

  const [savingAll, setSavingAll] = useState(false);

  /** Saves every item; one failure doesn't stop the rest, and the toast says which saved. */
  const saveAll = async () => {
    setSavingAll(true);
    const saved: string[] = [];
    const failed: string[] = [];
    for (const item of items) {
      try {
        await item.save();
        saved.push(item.name);
      } catch (err) {
        failed.push(item.name);
        reportChromeActionFailed('agent_settings_save', err);
      }
    }
    setSavingAll(false);
    if (failed.length > 0) {
      useToastStore.getState().addToast(
        saved.length > 0
          ? `Saved ${joinNames(saved)}. Couldn't save ${joinNames(failed)}.`
          : `Couldn't save ${joinNames(failed)}.`,
        'error',
      );
    }
  };

  return {
    names: items.map((item) => item.name),
    saving: savingAll || quick.saving,
    saveAll,
    discard: () => { for (const item of items) item.discard(); },
    dirtyPages,
  };
}

export type SaveBarState = ReturnType<typeof useSaveBar>;
