import { useEffect, useId, useRef, useState, useCallback, useMemo, type ReactNode } from 'react';

import type { SourceControlProvider, ProjectAgentDefaults, ProjectAgentDefaultsPatch, ProjectConfigBreakdown } from '../../../shared/types';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { usePluginStore } from '../../plugins/plugin-store';
import { Toggle } from '../../components/Toggle';
import { SettingsSection, SettingsField, settingsInput, settingsHelp } from './SettingsLayout';
import { Button } from '../../components/Button';

const CODE_CLASS = 'font-mono text-ctp-subtext1';
const SELECT_CLASS = `${settingsInput} w-[220px]`;
const TEXT_INPUT_CLASS = `${settingsInput} w-[220px] font-mono`;

function Code({ children }: { children: ReactNode }) {
  return <code className={CODE_CLASS}>{children}</code>;
}

interface Props {
  projectPath: string;
}

// ── Orphaned plugin injections ───────────────────────────────────────────

function OrphanBanner({
  orphanedPluginIds,
  projectPath,
  onCleaned,
}: {
  orphanedPluginIds: string[];
  projectPath: string;
  onCleaned: () => void;
}) {
  const [cleaning, setCleaning] = useState<string | null>(null);

  if (orphanedPluginIds.length === 0) return null;

  const handleClean = async (pluginId: string) => {
    setCleaning(pluginId);
    try {
      await window.clubhouse.plugin.cleanupProjectInjections(pluginId, projectPath);
      onCleaned();
    } catch { /* ignore */ } finally {
      setCleaning(null);
    }
  };

  const handleCleanAll = async () => {
    for (const id of orphanedPluginIds) {
      setCleaning(id);
      try {
        await window.clubhouse.plugin.cleanupProjectInjections(id, projectPath);
      } catch { /* ignore */ }
    }
    setCleaning(null);
    onCleaned();
  };

  return (
    <div data-testid="orphan-plugin-injections">
      <SettingsField
        label={<span className="text-ctp-warning">Leftovers from uninstalled plugins</span>}
        help="Plugins you uninstalled left these settings in your project defaults."
      >
        {orphanedPluginIds.length > 1 && (
          <Button onClick={handleCleanAll} disabled={cleaning !== null} kind="danger">
            {cleaning ? 'Cleaning…' : 'Clean all'}
          </Button>
        )}
      </SettingsField>
      {orphanedPluginIds.map((id) => (
        <div key={id} className="flex items-center gap-4 h-[34px] pl-5 border-t border-surface-0">
          <span className="flex-1 min-w-0 truncate text-xs font-mono text-ctp-text">{id}</span>
          <Button onClick={() => handleClean(id)} disabled={cleaning !== null} kind="ghost">
            {cleaning === id ? 'Cleaning…' : 'Clean up'}
          </Button>
        </div>
      ))}
    </div>
  );
}

// ── Editor values ────────────────────────────────────────────────────────

/**
 * What the page edits: the project's environment only (#3245). A save never
 * touches the older agent defaults, which nothing shows or edits any more.
 */
interface EditorValues {
  helperAutoOff: boolean;
  /** Empty: the project uses the app setting. */
  sourceControlProvider: SourceControlProvider | '';
  commandPrefix: string;
}

const EMPTY_VALUES: EditorValues = { helperAutoOff: false, sourceControlProvider: '', commandPrefix: '' };

function editorValuesFrom(d: ProjectAgentDefaults): EditorValues {
  return {
    helperAutoOff: d.helperAuto === 'off',
    sourceControlProvider: d.sourceControlProvider ?? '',
    commandPrefix: d.commandPrefix || '',
  };
}

/**
 * Only the fields that changed since load, so a save can't undo anyone else's newer change (#3244).
 * Legacy and retired fields are never in it, so they stay as saved (#3245).
 */
function patchFrom(values: EditorValues, baseline: EditorValues, hadFreeAgentMode: boolean): ProjectAgentDefaultsPatch {
  const patch: ProjectAgentDefaultsPatch = {};
  const changed = (key: keyof EditorValues) => values[key] !== baseline[key];
  if (changed('helperAutoOff')) patch.helperAuto = values.helperAutoOff ? 'off' : null;
  if (changed('sourceControlProvider')) patch.sourceControlProvider = values.sourceControlProvider || null;
  if (changed('commandPrefix')) patch.commandPrefix = values.commandPrefix.trim() || null;
  // The project's "Free agent mode by default" is retired (#2761): new agents start at the app's Default access.
  if (hadFreeAgentMode) patch.freeAgentMode = null;
  return patch;
}

// ── Main component ───────────────────────────────────────────────────────

/** Keyed by project, so nothing typed or loaded for one project can reach another's save (#3244). */
export function ProjectAgentDefaultsSection({ projectPath }: Props) {
  return <ProjectAgentDefaultsEditor key={projectPath} projectPath={projectPath} />;
}

function ProjectAgentDefaultsEditor({ projectPath }: Props) {
  const [values, setValues] = useState<EditorValues>(EMPTY_VALUES);
  const [baseline, setBaseline] = useState<EditorValues>(EMPTY_VALUES);
  const [hadFreeAgentMode, setHadFreeAgentMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadSeq = useRef(0);
  const idBase = useId();

  // Read for the plugins that were uninstalled and left settings here.
  const [breakdown, setBreakdown] = useState<ProjectConfigBreakdown | null>(null);

  // Get known plugin IDs for orphan detection.
  // Select the raw plugins map (stable ref) and derive IDs in useMemo to avoid
  // the Zustand infinite loop from Object.keys() creating a new array each render.
  const pluginsMap = usePluginStore((s) => s.plugins);
  const pluginIds = useMemo(() => Object.keys(pluginsMap), [pluginsMap]);
  const pluginIdsSerialized = useMemo(() => JSON.stringify(pluginIds.slice().sort()), [pluginIds]);
  const pluginIdsRef = useRef(pluginIds);
  pluginIdsRef.current = pluginIds;

  /** Reads the saved defaults into the editor, replacing what's there. */
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const d = await window.clubhouse.agentSettings.readProjectAgentDefaults(projectPath);
      let bd: ProjectConfigBreakdown | null = null;
      try {
        bd = await window.clubhouse.agentSettings.getProjectConfigBreakdown(projectPath, pluginIdsRef.current);
      } catch {
        // Without it the page only leaves out the uninstalled plugins; the save still keeps plugin parts.
      }
      if (seq !== loadSeq.current) return;
      const next = editorValuesFrom(d);
      setBreakdown(bd);
      setValues(next);
      setBaseline(next);
      setHadFreeAgentMode(d.freeAgentMode !== undefined);
      setLoadError(null);
      setLoaded(true);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setLoadError(ipcErrorMessage(err));
    }
  }, [projectPath]);

  /** Refreshes only the plugin attribution, leaving unsaved edits alone. */
  const refreshBreakdown = useCallback(async () => {
    try {
      setBreakdown(await window.clubhouse.agentSettings.getProjectConfigBreakdown(projectPath, pluginIdsRef.current));
    } catch {
      // Fallback — breakdown not available
    }
  }, [projectPath]);

  useEffect(() => {
    load();
  }, [load]);

  const pluginIdsSeen = useRef(pluginIdsSerialized);
  useEffect(() => {
    if (pluginIdsSeen.current === pluginIdsSerialized) return;
    pluginIdsSeen.current = pluginIdsSerialized;
    if (loaded) refreshBreakdown();
  }, [loaded, pluginIdsSerialized, refreshBreakdown]);

  const dirty = (Object.keys(values) as (keyof EditorValues)[]).some((k) => values[k] !== baseline[k]);

  const handleSave = async () => {
    const saved = values;
    setSaving(true);
    setSaveError(null);
    try {
      await window.clubhouse.agentSettings.saveProjectUserDefaults(projectPath, patchFrom(saved, baseline, hadFreeAgentMode));
    } catch (err) {
      setSaveError(ipcErrorMessage(err));
      setSaving(false);
      return;
    }
    setBaseline(saved);
    setHadFreeAgentMode(false);
    setSaving(false);
    await load();
  };

  if (loadError && !loaded) {
    return (
      <div data-testid="project-agent-defaults-section">
        <SettingsSection title="Default agent settings">
          <p role="alert" className="text-xs text-ctp-error mb-2">Couldn&apos;t load this project&apos;s default agent settings. {loadError}</p>
          <Button onClick={load} kind="ghost">Try again</Button>
        </SettingsSection>
      </div>
    );
  }

  if (!loaded) return null;

  const orphanedPluginIds = breakdown?.orphanedPluginIds || [];

  const setValue = <K extends keyof EditorValues>(key: K, value: EditorValues[K]) => {
    setValues((prev) => ({ ...prev, [key]: value }));
  };

  return (
    <div data-testid="project-agent-defaults-section">
      <SettingsSection
        title="Agent environment"
        actions={
          <>
            <Button onClick={handleSave} disabled={!dirty || saving} kind="primary">
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </>
        }
      >
        <p className={`${settingsHelp} mb-2`}>
          What every agent in this project runs under, managed or not. Read each time an agent starts.
        </p>
        {saveError && (
          <p role="alert" className="text-xs text-ctp-error mb-2">Couldn&apos;t save. {saveError}</p>
        )}
        {loadError && (
          <p role="alert" className="text-xs text-ctp-error mb-2">Couldn&apos;t reload this project&apos;s settings. {loadError}</p>
        )}

        <SettingsField
          label="Source control provider"
          help={<>Fills <Code>@@SourceControlProvider</Code> for agents that aren&apos;t Clubhouse-managed. Managed agents work out the host from the repository.</>}
          htmlFor={`${idBase}-scp`}
        >
          <select
            id={`${idBase}-scp`}
            value={values.sourceControlProvider}
            onChange={(e) => setValue('sourceControlProvider', e.target.value as SourceControlProvider | '')}
            className={SELECT_CLASS}
          >
            <option value="">Use app setting</option>
            <option value="github">GitHub (gh CLI)</option>
            <option value="azure-devops">Azure DevOps (az CLI)</option>
          </select>
        </SettingsField>

        <SettingsField
          label="Command prefix"
          help={<>Shell command run before the agent CLI, like <Code>. ./init.ps1</Code>. It runs in the same shell, so exported variables and PATH changes reach the agent.</>}
          htmlFor={`${idBase}-prefix`}
        >
          <input
            id={`${idBase}-prefix`}
            value={values.commandPrefix}
            onChange={(e) => setValue('commandPrefix', e.target.value)}
            placeholder=". ./init.sh"
            className={TEXT_INPUT_CLASS}
            spellCheck={false}
          />
        </SettingsField>

        <SettingsField
          label="Turn off Smart routing here"
          help="Orchestrators here can’t let Clubhouse pick a helper’s provider. A project can turn this off, but not on."
        >
          <Toggle
            aria-label="Turn off Smart routing in this project"
            checked={values.helperAutoOff}
            onChange={(v) => setValue('helperAutoOff', v)}
            data-testid="project-helper-auto-off"
          />
        </SettingsField>
      </SettingsSection>

      {orphanedPluginIds.length > 0 && (
        <SettingsSection title="Uninstalled plugins">
          <OrphanBanner
            orphanedPluginIds={orphanedPluginIds}
            projectPath={projectPath}
            onCleaned={() => { void refreshBreakdown(); }}
          />
        </SettingsSection>
      )}
    </div>
  );
}
