import { useEffect, useState } from 'react';
import type { DurableConfigUpdates } from '../../../../shared/types';
import { useDefaultAccess } from '../AccessSelect';
import { NO_QUICK_DRAFT, quickDefaultsFrom, quickDefaultsSaved, quickDraftFrom, sameQuickDraft, type QuickDraft } from './quickDefaultsDraft';
import type { useAgentConfigRead } from './useAgentConfigRead';
import { useDraft } from './useDraft';

/** An agent's quick agent defaults, edited behind the save bar (#4352). */
export function useQuickDefaults({ projectPath, agentId, refreshKey, readConfig, writeConfig, models, modelsLoading }: {
  projectPath: string | undefined;
  agentId: string;
  refreshKey: number;
  readConfig: ReturnType<typeof useAgentConfigRead>;
  writeConfig: (updates: DurableConfigUpdates) => Promise<unknown>;
  models: ReadonlyArray<{ id: string }>;
  modelsLoading: boolean;
}) {
  const draft = useDraft(JSON.stringify([projectPath, agentId]), NO_QUICK_DRAFT, sameQuickDraft);
  const [readAttempt, setReadAttempt] = useState(0);
  // With no level saved, quick agents start at the app's Default access (#2761).
  const defaultAccess = useDefaultAccess();

  useEffect(() => {
    if (!projectPath) return;
    let alive = true;
    const fresh = draft.watch();
    (async () => {
      try {
        const config = await readConfig(projectPath, agentId);
        if (!alive || !fresh()) return;
        // No record is a failed read: an empty form here could save over what is there.
        if (config) draft.load(quickDraftFrom(config.quickAgentDefaults));
        else draft.fail();
      } catch {
        // telemetry-exempt: the defaults show as unavailable, with a way to read again.
        if (alive && fresh()) draft.fail();
      }
    })();
    return () => { alive = false; };
  }, [projectPath, agentId, refreshKey, readAttempt]);

  // A saved model the list doesn't have shows as Custom, once the list has loaded.
  const unlisted = !modelsLoading && !!draft.value.model && !models.some((m) => m.id === draft.value.model);
  const custom = draft.value.custom || unlisted;
  const customText = !draft.value.custom && unlisted ? draft.value.model : draft.value.customModel;

  const save = async () => {
    if (!projectPath) return;
    await draft.save(
      (value) => writeConfig({ quickAgentDefaults: quickDefaultsFrom(value) }),
      async (value) => {
        const config = await window.clubhouse.agent.getDurableConfig(projectPath, agentId);
        return !!config && config.id === agentId && quickDefaultsSaved(config.quickAgentDefaults, quickDefaultsFrom(value));
      },
    );
  };

  return {
    source: draft.source,
    value: draft.value,
    dirty: draft.dirty,
    saving: draft.saving,
    error: draft.error,
    edit: (change: Partial<QuickDraft>) => draft.edit(change),
    discard: draft.discard,
    save,
    /** Moves when the defaults are asked for again after a failed read. */
    readAttempt,
    readAgain: () => setReadAttempt((n) => n + 1),
    custom,
    customText,
    chooseModel: (value: string) => draft.edit(value === 'custom'
      ? { custom: true, customModel: customText }
      : { custom: false, model: value, customModel: customText }),
    defaultAccess,
  };
}

export type QuickDefaultsSettings = ReturnType<typeof useQuickDefaults>;
