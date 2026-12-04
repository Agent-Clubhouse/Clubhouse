import { useEffect, useRef, useState } from 'react';
import type { DurableAgentConfig } from '../../../../shared/types';

/** The line for a save main refused. */
export const SAVE_REFUSED = "Couldn't save that setting, so it wasn't changed. Try again.";
/** The line for a save that reading the config back didn't confirm. */
export const SAVE_UNCONFIRMED = 'Save failed or was not confirmed. The last confirmed choice is shown. Choose again to retry or refresh to read the saved value.';

export interface SettingSave<T> {
  value: T;
  /** What the control showed when this was chosen. */
  previous: T;
  /** Shows the choice before it's saved. Without it the control waits for the read-back. */
  show?: () => void;
  write: (value: T) => Promise<unknown>;
  /** Whether the config read back after the write holds the choice. */
  isSaved: (config: DurableAgentConfig, value: T) => boolean;
  /**
   * Called once, when the field has nothing left to write. `value` is the last
   * confirmed one; on `failed` the control goes back to it. `saved` says some
   * write was confirmed. `current` is false once the view moved to another agent.
   */
  settle: (value: T, result: { failed: boolean; saved: boolean; current: boolean }) => void;
  /** A choice made while one is saving is written next, and the latest wins. Otherwise it's ignored. */
  queue?: boolean;
  /** The line for a refused write, instead of SAVE_REFUSED. */
  refusedText?: (error: unknown) => string;
  pendingText?: string;
  savedText?: string;
}

export interface SettingStatus {
  pending: boolean;
  failed: boolean;
  /** The line to show under the control; empty for none. */
  text: string;
}

/**
 * The one way a settings row saves (#4352): write, read the config back,
 * compare, and on failure show the last confirmed value with a line to retry.
 * One write per field at a time, and each field's status belongs to the agent
 * it was saved for.
 */
export function useConfirmedSave(projectPath: string | undefined, agentId: string) {
  const owner = `${projectPath ?? ''}\n${agentId}`;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  /** The fields being written, each with the choice waiting for its turn. */
  const writes = useRef(new Map<string, { next?: unknown }>());
  /** Moves when a field's write starts and ends, so a read from before either is known. */
  const versions = useRef(new Map<string, number>());
  const [statuses, setStatuses] = useState<Record<string, SettingStatus>>({});

  // A finished save's line doesn't follow the view away and back.
  useEffect(() => {
    setStatuses((all) => (Object.values(all).every((s) => s.pending) ? all
      : Object.fromEntries(Object.entries(all).filter(([, s]) => s.pending))));
  }, [owner]);

  const keyFor = (field: string) => `${owner}\n${field}`;
  const bump = (key: string) => versions.current.set(key, (versions.current.get(key) ?? 0) + 1);
  const setStatus = (key: string, status: SettingStatus | null) => setStatuses((all) => {
    const next = { ...all };
    if (status) next[key] = status;
    else delete next[key];
    return next;
  });

  /** Null once confirmed, else the line to show. */
  const attempt = async <T,>(path: string, request: SettingSave<T>): Promise<string | null> => {
    try {
      await request.write(request.value);
    } catch (error) {
      // telemetry-exempt: shown inline, with the last confirmed value restored.
      return request.refusedText?.(error) ?? SAVE_REFUSED;
    }
    try {
      const config = await window.clubhouse.agent.getDurableConfig(path, agentId);
      return config && config.id === agentId && request.isSaved(config, request.value) ? null : SAVE_UNCONFIRMED;
    } catch {
      // telemetry-exempt: an unread save is shown inline as unconfirmed.
      return SAVE_UNCONFIRMED;
    }
  };

  const save = <T,>(field: string, request: SettingSave<T>): void => {
    const key = keyFor(field);
    if (!projectPath) {
      // Nowhere to save it: the control goes back, and the row says so.
      request.settle(request.previous, { failed: true, saved: false, current: true });
      setStatus(key, { pending: false, failed: true, text: SAVE_REFUSED });
      return;
    }
    const running = writes.current.get(key);
    if (running) {
      if (request.queue) { running.next = request; request.show?.(); }
      return;
    }
    const chain: { next?: SettingSave<T> } = {};
    writes.current.set(key, chain);
    bump(key);
    request.show?.();
    setStatus(key, { pending: true, failed: false, text: request.pendingText ?? '' });
    void (async () => {
      let latest = request;
      let confirmed = request.previous;
      let saved = false;
      let line: string | null;
      for (;;) {
        line = await attempt(projectPath, latest);
        if (line === null) { confirmed = latest.value; saved = true; }
        if (!chain.next) break;
        latest = chain.next;
        chain.next = undefined;
      }
      writes.current.delete(key);
      bump(key);
      const current = ownerRef.current === owner;
      latest.settle(confirmed, { failed: line !== null, saved, current });
      setStatus(key, current ? { pending: false, failed: line !== null, text: line ?? latest.savedText ?? '' } : null);
    })();
  };

  /**
   * Call before a read. The returned check says whether the answer may still be
   * applied to a field: not while it's being written, nor if a write started or
   * ended since, nor once the view moved to another agent.
   */
  const watch = () => {
    const readOwner = ownerRef.current;
    const at = new Map(versions.current);
    return (field: string) => {
      const key = `${readOwner}\n${field}`;
      return ownerRef.current === readOwner && !writes.current.has(key) && versions.current.get(key) === at.get(key);
    };
  };

  return {
    save,
    watch,
    status: (field: string): SettingStatus | undefined => statuses[keyFor(field)],
    isSaving: (field: string) => writes.current.has(keyFor(field)),
  };
}
