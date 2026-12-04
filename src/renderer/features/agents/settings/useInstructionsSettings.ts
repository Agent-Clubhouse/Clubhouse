import { useEffect, useRef, useState } from 'react';
import { isLocalInstructionsView } from '../../../../shared/local-agent-instructions';
import type { Agent } from '../../../../shared/types';
import { isDispatcherAgent } from '../../dispatcher/dispatcherStore';
import { useDraft } from './useDraft';

/** The instructions of the folder the selected agent works in, edited behind the save bar (#4352). */
export function useInstructionsSettings({ agent, orchestrator, worktreePath, projectPath, refreshKey }: {
  agent: Agent;
  orchestrator: string;
  worktreePath: string;
  projectPath: string | undefined;
  refreshKey: number;
}) {
  // The draft belongs to the selected agent, its folder and its effective provider.
  const draft = useDraft(JSON.stringify([worktreePath, projectPath, agent.id, orchestrator]), '', Object.is);
  const [token, setToken] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    const readPath = worktreePath || projectPath;
    if (!readPath || !projectPath) return;
    let current = true;
    ++generation.current; setSaving(false);
    (async () => {
      try {
        const content = await (isDispatcherAgent(agent)
          ? window.clubhouse.agentSettings.readInstructions(readPath, projectPath)
          : window.clubhouse.agentSettings.readInstructions(readPath, projectPath, agent.id));
        if (!current) return;
        if (!isLocalInstructionsView(content)) throw new Error('Unsupported instructions read.');
        setToken(content.token); setSaveError(undefined); setReadError(null);
        draft.load(content.text);
      } catch (error) {
        // telemetry-exempt: read failure is shown inline and cannot enable an empty-file edit.
        if (!current) return;
        setToken(undefined); setSaveError(undefined);
        setReadError(error instanceof Error ? error.message : 'Read failed.');
        draft.fail();
      }
    })();
    return () => { current = false; ++generation.current; };
  }, [worktreePath, projectPath, agent.id, orchestrator, refreshKey, readAttempt]);

  const save = async () => {
    const writePath = worktreePath || projectPath;
    if (!writePath || !projectPath) return;
    if (draft.source !== 'ready' || !token) throw new Error('Read instructions successfully before saving.');
    const started = generation.current;
    const sent = draft.value;
    setSaving(true);
    try {
      const result = await window.clubhouse.agentSettings.saveInstructions(token, sent).catch(() => {
        // telemetry-exempt: a lost IPC response cannot confirm whether the native effect happened.
        return { status: 'unknown' as const };
      });
      if (started !== generation.current) return;
      // Main reads the file back after writing it; what it read is compared here too.
      if (result.status !== 'saved' || result.view.text !== sent) {
        setToken(undefined);
        const message = result.status === 'unknown' || result.status === 'saved'
          ? 'The instructions outcome is unknown. Your draft is still here. Read current instructions before choosing again.'
          : result.status === 'directory_created'
            ? 'A directory was created, but instructions were not written. Your draft is still here. Read current instructions before choosing again.'
            : 'Instructions were not saved. Your draft is still here. Read current instructions before choosing again.';
        setSaveError(message);
        throw new Error(message);
      }
      setToken(result.view.token); setSaveError(undefined);
      draft.commit(sent);
    } finally {
      if (started === generation.current) setSaving(false);
    }
  };

  return {
    source: draft.source,
    value: draft.value,
    dirty: draft.dirty,
    saving,
    saveError,
    readError,
    edit: (text: string) => draft.edit(text),
    discard: draft.discard,
    save,
    readAgain: () => setReadAttempt((n) => n + 1),
    openFolder: () => {
      const root = worktreePath || projectPath;
      if (root) window.clubhouse.file.showInFolder(root);
    },
  };
}

export type InstructionsSettings = ReturnType<typeof useInstructionsSettings>;
