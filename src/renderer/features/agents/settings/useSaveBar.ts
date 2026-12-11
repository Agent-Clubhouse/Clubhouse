import { useEffect, useMemo, useRef, useState } from 'react';
import { reportChromeActionFailed } from '../../../chrome/telemetry';
import { useToastStore } from '../../../stores/toastStore';
import { AGENT_SETTINGS_PAGES, useAgentSettingsPages, type AgentSettingsPage, type SaveHandle } from '../agentSettingsPages';
import { joinNames } from './joinNames';

/** A group of text edits that waits for the bar. */
interface BarDraft {
  dirty: boolean;
  saving: boolean;
  save: () => Promise<void>;
  discard: () => void;
}

/** Sections that hold their own edits. */
type SectionKey = 'mcp' | 'skills';
/** Sections whose edits the save bar saves. */
type BarSectionKey = 'mcp';
const NO_SECTION_DIRTY: Record<SectionKey, boolean> = { mcp: false, skills: false };

interface BarItem {
  /** How the bar and its toast name it. */
  name: string;
  save: () => Promise<void>;
  discard: () => void;
}

/**
 * The one save bar. Text edits on this view (instructions, permissions, quick
 * agent defaults) and the .mcp.json section save and discard together. The
 * skills editor keeps its own Save and Cancel, but its open edits still mark
 * the page and guard leaving.
 */
export function useSaveBar({ instructions, permissions, quick }: {
  instructions: BarDraft;
  permissions: BarDraft;
  quick: BarDraft;
}) {
  const setDirtyPages = useAgentSettingsPages((s) => s.setDirtyPages);
  const releaseDirtyPages = useAgentSettingsPages((s) => s.releaseDirtyPages);
  const setCount = useAgentSettingsPages((s) => s.setCount);

  const [sectionDirty, setSectionDirty] = useState<Record<SectionKey, boolean>>(NO_SECTION_DIRTY);
  const sectionHandles = useRef<Partial<Record<BarSectionKey, SaveHandle>>>({});
  /** What the sections that hold their own edits report through. */
  const sections = useMemo(() => {
    const dirty = (key: SectionKey) => (d: boolean) => setSectionDirty((prev) => (prev[key] === d ? prev : { ...prev, [key]: d }));
    const register = (key: BarSectionKey) => (handle: SaveHandle | null) => {
      if (handle) sectionHandles.current[key] = handle;
      else delete sectionHandles.current[key];
    };
    const count = (p: AgentSettingsPage) => (n: number) => setCount(p, n);
    return {
      mcpDirty: dirty('mcp'), skillsDirty: dirty('skills'),
      mcpRegister: register('mcp'),
      skillsCount: count('skills'), mcpCount: count('mcp'),
    };
  }, [setCount]);

  /** What the bar saves and discards, in page order. */
  const items: BarItem[] = [];
  if (instructions.dirty) items.push({ name: 'instructions', save: instructions.save, discard: instructions.discard });
  if (sectionDirty.mcp) items.push({ name: 'MCP servers', save: () => sectionHandles.current.mcp?.save() ?? Promise.resolve(), discard: () => sectionHandles.current.mcp?.discard() });
  if (permissions.dirty) items.push({ name: 'permissions', save: permissions.save, discard: permissions.discard });
  if (quick.dirty) items.push({ name: 'quick agent defaults', save: quick.save, discard: quick.discard });

  const dirtyPages = useMemo(() => {
    const dirty = new Set<AgentSettingsPage>();
    if (instructions.dirty) dirty.add('instructions');
    if (sectionDirty.skills) dirty.add('skills');
    if (sectionDirty.mcp) dirty.add('mcp');
    if (permissions.dirty) dirty.add('permissions');
    if (quick.dirty) dirty.add('quick');
    return AGENT_SETTINGS_PAGES.map((p) => p.page).filter((p) => dirty.has(p));
  }, [sectionDirty, instructions.dirty, permissions.dirty, quick.dirty]);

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
    saving: savingAll || instructions.saving || permissions.saving || quick.saving,
    saveAll,
    discard: () => { for (const item of items) item.discard(); },
    dirtyPages,
    sections,
  };
}

export type SaveBarState = ReturnType<typeof useSaveBar>;
