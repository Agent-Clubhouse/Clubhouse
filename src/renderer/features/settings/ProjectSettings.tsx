import { isRemoteProjectId } from '../../stores/remoteProjectStore';
import { RemoteHandoffProjectSettings } from './RemoteHandoffProjectSettings';
import { HandoffTransferSettingsSection } from './HandoffTransferSettingsSection';
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { runUnguarded } from '../../stores/navigationGuard';
import { guardProjectClose, useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import { useAgentStore } from '../../stores/agentStore';
import { useToastStore } from '../../stores/toastStore';
import { getAgentColorHex } from '../../../shared/name-generator';
import { PROJECT_RESET_EFFECTS } from '../../../shared/remote-project-management';
import { ResetProjectDialog } from './ResetProjectDialog';
import { glyphText, textRole } from '../../components/typography';
import { ImageCropDialog } from '../../components/ImageCropDialog';
import { EmojiPicker } from '../../components/EmojiPicker';
import { computeCatalogDiff } from '../../../shared/wrapper-diff';
import { pluginCommandRegistry } from '../../plugins/plugin-commands';
import { LOOSE_COMMIT_KEPT, STAGED_NOT_RESTORED } from '../../../shared/types';
import { useArmed } from '../../hooks/useArmed';
import type { AgentFolderInventory, LaunchWrapperConfig, McpCatalogEntry, WrapperCatalogSnapshot } from '../../../shared/types';
import { requestCloseProject, unregisterProject } from '../projects/close-project';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { Spinner } from '../../components/Spinner';
import {
  SettingsPage,
  SettingsSection,
  SettingsField,
  SettingsBlock,
  settingsInput,
  settingsLabel,
  settingsHelp,
} from './SettingsLayout';
import { Button } from '../../components/Button';
import { HandoffSecretSettingsSection } from './HandoffSecretSettingsSection';
import { LinkedProjectsSection } from './LinkedProjectsSection';
import { ProjectColorField } from './ProjectColorField';
import { joinNames } from '../../../shared/join-names';
import { tel } from '../../telemetry';

function NameField({ projectId }: { projectId: string }) {
  const project = useProjectStore((s) => s.projects.find((p) => p.id === projectId));
  const updateProject = useProjectStore((s) => s.updateProject);

  const currentName = project ? (project.displayName || project.name) : '';
  const [value, setValue] = useState(currentName);

  // Sync if project changes externally
  useEffect(() => {
    if (project) {
      setValue(project.displayName || project.name);
    }
  }, [project?.displayName, project?.name]);

  if (!project) return null;

  const dirty = value.trim() !== currentName;

  const save = () => {
    const trimmed = value.trim();
    updateProject(project.id, { displayName: trimmed === project.name ? '' : trimmed });
  };

  return (
    <SettingsField label="Name" help="Shown in the sidebar and title bar." htmlFor="project-settings-name">
      {dirty && (
        <Button onClick={save} kind="primary">
          Save
        </Button>
      )}
      <input
        id="project-settings-name"
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') save(); }}
        placeholder={project.name}
        className={`${settingsInput} w-[220px]`}
      />
    </SettingsField>
  );
}

function AppearanceFields({ projectId }: { projectId: string }) {
  const project = useProjectStore((s) => s.projects.find((p) => p.id === projectId));
  const iconDataUrl = useProjectStore((s) => s.projectIcons[projectId]);
  const updateProject = useProjectStore((s) => s.updateProject);
  const pickProjectImage = useProjectStore((s) => s.pickProjectImage);
  const saveCroppedProjectIcon = useProjectStore((s) => s.saveCroppedProjectIcon);
  const [cropImageDataUrl, setCropImageDataUrl] = useState<string | null>(null);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const emojiButtonRef = useRef<HTMLButtonElement>(null);
  if (!project) return null;

  const hasImage = !!project.icon && !!iconDataUrl;
  const hasEmoji = !!project.emoji;
  const hex = getAgentColorHex(project.color);
  const label = project.displayName || project.name;

  const handlePickImage = async () => {
    const dataUrl = await pickProjectImage();
    if (dataUrl) {
      setCropImageDataUrl(dataUrl);
    }
  };

  const handleCropConfirm = async (croppedDataUrl: string) => {
    setCropImageDataUrl(null);
    await saveCroppedProjectIcon(project.id, croppedDataUrl);
    // Clear emoji since image takes precedence when explicitly set
    if (project.emoji) {
      await updateProject(project.id, { emoji: '' });
    }
  };

  const handleRemoveIcon = () => updateProject(project.id, hasEmoji ? { emoji: '' } : { icon: '' });

  return (
    <>
      <SettingsField label="Icon">
        <div className="relative flex items-center gap-2">
          {/* Project color is data, so the preview tint comes from its hex. */}
          <div
            className="w-6 h-6 rounded-md overflow-hidden flex items-center justify-center flex-shrink-0"
            style={hasImage ? undefined : hasEmoji ? { backgroundColor: `${hex}15` } : { backgroundColor: `${hex}20`, color: hex }}
          >
            {hasEmoji ? (
              <span className={`${glyphText.emoji.sm} leading-none`} role="img">{project.emoji}</span>
            ) : hasImage ? (
              <img src={iconDataUrl} alt={label} className="w-full h-full object-cover" />
            ) : (
              <span className={glyphText.initials.md}>{label.charAt(0).toUpperCase()}</span>
            )}
          </div>
          {(hasImage || hasEmoji) && (
            <Button onClick={handleRemoveIcon} kind="quiet">
              Remove
            </Button>
          )}
          <Button
            ref={emojiButtonRef}
            onClick={() => setShowEmojiPicker(!showEmojiPicker)}
            kind="ghost"
          >
            Choose emoji…
          </Button>
          <Button onClick={handlePickImage} kind="ghost">
            Choose image…
          </Button>
          {showEmojiPicker && (
            <div className="absolute top-9 right-0 z-dropdown">
              <EmojiPicker
                onSelect={(emoji) => void updateProject(project.id, { emoji })}
                onClose={() => setShowEmojiPicker(false)}
              />
            </div>
          )}
        </div>
      </SettingsField>

      {/* Image crop dialog */}
      {cropImageDataUrl && (
        <ImageCropDialog
          imageDataUrl={cropImageDataUrl}
          maskShape="square"
          onConfirm={handleCropConfirm}
          onCancel={() => setCropImageDataUrl(null)}
        />
      )}

      <ProjectColorField color={project.color || 'indigo'} onChange={(color) => updateProject(project.id, { color })} />
    </>
  );
}

function LaunchWrapperSection({ projectId, projectPath }: { projectId: string; projectPath: string }) {
  const [wrapper, setWrapper] = useState<LaunchWrapperConfig | undefined>(undefined);
  const [catalog, setCatalog] = useState<McpCatalogEntry[]>([]);
  const [defaultMcps, setDefaultMcps] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<WrapperCatalogSnapshot | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const agents = useAgentStore((s) => s.agents);
  const addToast = useToastStore((s) => s.addToast);

  const load = useCallback(async () => {
    const [w, c, d, snap] = await Promise.all([
      window.clubhouse.project.readLaunchWrapper(projectPath),
      window.clubhouse.project.readMcpCatalog(projectPath),
      window.clubhouse.project.readDefaultMcps(projectPath),
      window.clubhouse.project.readWrapperCatalogSnapshot(projectPath),
    ]);
    setWrapper(w);
    setCatalog(c || []);
    setDefaultMcps(d || []);
    setSnapshot(snap);
    setLoaded(true);
  }, [projectPath]);

  useEffect(() => { load(); }, [load]);

  // Compute mcpIds across all agents in this project (for "removed-only-if-selected" rule).
  const anyAgentMcpIds = useMemo(() => {
    const ids = new Set<string>();
    for (const agent of Object.values(agents)) {
      if (agent.projectId !== projectId) continue;
      for (const id of agent.mcpIds || []) ids.add(id);
    }
    return Array.from(ids);
  }, [agents, projectId]);

  const diffEntries = useMemo(
    () => computeCatalogDiff(catalog, snapshot, defaultMcps, anyAgentMcpIds),
    [catalog, snapshot, defaultMcps, anyAgentMcpIds],
  );

  const counts = (['new', 'changed', 'removed'] as const).flatMap((state) => {
    const count = diffEntries.filter((e) => e.state === state).length;
    return count > 0 ? [`${count} ${state}`] : [];
  });
  const hasDiff = counts.length > 0;

  if (!loaded) return null;
  if (!wrapper) {
    return (
      <SettingsSection title="Launch wrapper">
        <SettingsBlock>
          <p className={settingsHelp}>
            No launch wrapper. A wrapper is a program that starts each agent&apos;s CLI for you. A plugin can set one up.
          </p>
        </SettingsBlock>
      </SettingsSection>
    );
  }

  const toggleMcp = async (id: string) => {
    const next = defaultMcps.includes(id)
      ? defaultMcps.filter((m) => m !== id)
      : [...defaultMcps, id];
    setDefaultMcps(next);
    await window.clubhouse.project.writeDefaultMcps(projectPath, next);
  };

  const handleRemoveWrapper = async () => {
    await window.clubhouse.project.writeLaunchWrapper(projectPath, undefined);
    await window.clubhouse.project.writeMcpCatalog(projectPath, []);
    await window.clubhouse.project.writeDefaultMcps(projectPath, []);
    await window.clubhouse.project.writeWrapperCatalogSnapshot(projectPath, undefined);
    setWrapper(undefined);
    setCatalog([]);
    setDefaultMcps([]);
    setSnapshot(undefined);
  };

  const handleRefresh = async () => {
    if (!wrapper?.refreshCommandId) return;
    setRefreshing(true);
    try {
      const { refreshCommandId: commandId, contributingPluginId: pluginId } = wrapper;
      // Try the configured id directly first (covers ids the plugin registered raw,
      // and ids the API stored as `${pluginId}:${commandId}`).
      // Then fall back to the prefixed form.
      const registered = [commandId, ...(pluginId ? [`${pluginId}:${commandId}`] : [])].find((id) => pluginCommandRegistry.has(id));
      if (!registered) throw new Error(`Refresh command not registered: ${commandId}`);

      await Promise.race([
        pluginCommandRegistry.execute(registered),
        new Promise<void>((_, rej) =>
          setTimeout(() => rej(new Error('refresh timed out after 15s')), 15000),
        ),
      ]);
      await load();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[wrapper] refresh failed:', err);
      tel.exception(err, { handled: true });
      addToast(`Refresh failed: ${message}`, 'error');
    } finally {
      setRefreshing(false);
    }
  };

  const handleAcknowledge = async () => {
    await window.clubhouse.project.writeWrapperCatalogSnapshot(projectPath, {
      lastSeenCatalog: catalog,
      lastSeenAt: new Date().toISOString(),
    });
    await load();
  };

  return (
    <SettingsSection title="Launch wrapper" meta={<span className="font-mono">{wrapper.binary}</span>}>
      <SettingsField
        label="Catalog"
        help={<span className={hasDiff ? 'text-ctp-warning' : undefined}>{hasDiff ? joinNames(counts) : 'No changes'} since you last looked.</span>}
      >
        {wrapper.refreshCommandId && (
          <Button
            onClick={handleRefresh}
            disabled={refreshing}
            title="Refresh catalog"
            kind="quiet" className="disabled:cursor-wait"
          >
            {refreshing ? <Spinner size="xs" /> : <RefreshIcon />}
            Refresh
          </Button>
        )}
        {hasDiff && (
          <Button onClick={handleAcknowledge} kind="ghost">
            Mark as seen
          </Button>
        )}
        <Button
          onClick={() => setConfirmRemove(true)}
          kind="danger"
          data-testid="remove-wrapper-button"
        >
          Remove…
        </Button>
      </SettingsField>
      <ConfirmDestructiveAction
        open={confirmRemove}
        title="Remove launch wrapper?"
        description="This permanently removes the wrapper configuration, environment overrides, command arguments and tool filters."
        confirmLabel="Remove wrapper"
        onConfirm={() => { setConfirmRemove(false); void handleRemoveWrapper(); }}
        onCancel={() => setConfirmRemove(false)}
      />
      {diffEntries.length > 0 && (
        <div className="mt-2.5">
          <div className={settingsLabel}>Default MCP servers for new agents</div>
          {diffEntries.map((entry) => {
            const checked = defaultMcps.includes(entry.id);
            const stateWord = MCP_STATE_WORDS[entry.state as keyof typeof MCP_STATE_WORDS];
            return (
              <label
                key={entry.id}
                className="flex items-center gap-2 h-[30px] border-t border-surface-0 cursor-pointer"
                title={entry.description}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleMcp(entry.id)}
                  className="w-3.5 h-3.5 flex-shrink-0 accent-ctp-accent"
                />
                <span className={`${textRole.label} truncate`}>{entry.name}</span>
                {stateWord && (
                  <span className={`${textRole.compact} flex-shrink-0 ${stateWord.cls}`}>{stateWord.label}</span>
                )}
              </label>
            );
          })}
          <p className={`${settingsHelp} pt-2 border-t border-surface-0`}>
            Set per-MCP parameters in each agent&apos;s settings.
          </p>
        </div>
      )}
    </SettingsSection>
  );
}

const MCP_STATE_WORDS = {
  new: { label: 'New', cls: 'text-ctp-success' },
  changed: { label: 'Changed', cls: 'text-ctp-warning' },
  removed: { label: 'Removed from the catalog', cls: 'text-ctp-error' },
} as const;

function RefreshIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-3-6.7" /><polyline points="21 3 21 9 15 9" />
    </svg>
  );
}

const printable = (name: string) => name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '\uFFFD');

/** How far the delete of one leftover folder has been confirmed. */
type FolderDelete = { name: string; step: 'confirm' | 'failed' | 'erase'; message?: string };

function AgentFolderReview({ projectId }: { projectId: string }) {
  const [state, setState] = useState<AgentFolderInventory | 'loading' | 'error' | null>(null);
  const [asking, setAsking] = useState<FolderDelete | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const eraseArmed = useArmed(asking?.step === 'erase');
  const panel = useRef<HTMLDivElement>(null);
  const outcomeLine = useRef<HTMLParagraphElement>(null);
  const deleteButtons = useRef(new Map<string, HTMLButtonElement>());
  const asked = useRef<string | null>(null);
  // Every step replaces the button that had keyboard focus, so move focus along: to the question, then to the
  // result, or back to the row's button on Cancel.
  useEffect(() => {
    if (asking) {
      asked.current = asking.name;
      panel.current?.focus();
    } else if (asked.current !== null) {
      (outcome ? outcomeLine.current : deleteButtons.current.get(asked.current))?.focus();
      asked.current = null;
    }
  }, [asking, outcome]);
  async function load() {
    setState('loading');
    try {
      setState(await window.clubhouse.project.reviewAgentFolders(projectId));
    } catch (err) {
      tel.exception(err, { handled: true });
      setState('error');
    }
  }
  function review() {
    setAsking(null);
    setOutcome(null);
    void load();
  }
  async function remove(name: string, permanent: boolean) {
    setBusy(true);
    setOutcome(null);
    try {
      const result = await window.clubhouse.project.deleteAgentFolder(projectId, name, permanent);
      if (result.trashFailed) {
        setAsking({ name, step: 'failed', message: result.message });
        return;
      }
      setAsking(null);
      setOutcome(result.message);
      if (result.ok) await load();
    } catch {
      // telemetry-exempt: the panel shows fixed words; raw IPC errors can name paths.
      setAsking(null);
      setOutcome('Could not delete that folder. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <SettingsSection title="Agent folders">
      <SettingsField label="Leftover agent folders" help="Folders in this project's agent storage that no agent uses, for example ones kept with Leave files.">
        <Button onClick={review} disabled={state === 'loading' || busy}>Review folders</Button>
      </SettingsField>
      {outcome && <p ref={outcomeLine} tabIndex={-1} role="status" className={settingsHelp}>{outcome}</p>}
      {state === 'loading' && <p role="status" className={settingsHelp}>Checking agent folders…</p>}
      {state === 'error' && <p role="alert" className={settingsHelp}>Could not review agent folders. Try again when the project is available.</p>}
      {state && typeof state === 'object' && <>
        {!state.complete && <p role="status" className={settingsHelp}>Review incomplete. Some folders could not be verified or measured in full.</p>}
        {state.complete && !state.rows.length && <p role="status" className={settingsHelp}>No leftover agent folders found.</p>}
        {state.rows.length > 0 && <ul aria-label="Leftover agent folders" className="space-y-2">
          {state.rows.map(({ name, bytes, partial, changed, changedPartial, link }) => (
            <li key={name} className={textRole.body}>
              <bdi className="block [overflow-wrap:anywhere]">{printable(name)}</bdi>
              <span className={settingsHelp}>
                {link ? 'A link in place of a folder' : bytes === null ? 'Size unavailable' : `${new Intl.NumberFormat().format(bytes)} bytes${partial ? ' (partial)' : ''}`}
              </span>
              {changed !== undefined && <span className={`${settingsHelp} block`}>
                {`Last changed ${new Date(changed).toLocaleString()}${changedPartial ? ' or later' : ''}`}
              </span>}
              {asking?.name !== name && <Button kind="quiet" disabled={busy} aria-label={`Delete ${printable(name)}…`}
                ref={button => {
                  if (button) deleteButtons.current.set(name, button);
                  return () => { deleteButtons.current.delete(name); };
                }}
                onClick={() => { setOutcome(null); setAsking({ name, step: 'confirm' }); }}>Delete…</Button>}
              {asking?.name === name && <div ref={panel} tabIndex={-1} role="group" aria-label={`Delete ${printable(name)}`} className="mt-1 space-y-2">
                <p role={asking.step === 'failed' ? 'alert' : undefined} className={settingsHelp}>
                  {asking.step === 'confirm' && link && 'Only the link is removed. What it points to is not touched. A Git branch the folder used is kept.'}
                  {asking.step === 'confirm' && !link && `Everything in this folder, including unsaved work, will be moved to the Trash, where you can restore it. ${STAGED_NOT_RESTORED} A Git branch it used is kept. ${LOOSE_COMMIT_KEPT}`}
                  {asking.step === 'failed' && asking.message}
                  {asking.step === 'erase' && "Permanently delete this folder? Everything in it is erased, including unsaved work. This can't be undone."}
                </p>
                <div className="flex flex-wrap gap-2">
                  {asking.step === 'confirm' && <Button kind="danger" disabled={busy} onClick={() => void remove(name, false)}>{link ? 'Remove the link' : 'Delete all (unsaved work lost)'}</Button>}
                  {asking.step === 'failed' && <Button kind="danger" disabled={busy} onClick={() => setAsking({ name, step: 'erase' })}>Delete permanently…</Button>}
                  {asking.step === 'erase' && <Button kind="danger" disabled={busy || !eraseArmed} onClick={() => void remove(name, true)}>Delete permanently</Button>}
                  <Button kind="ghost" disabled={busy} onClick={() => setAsking(null)}>Cancel</Button>
                </div>
              </div>}
            </li>
          ))}
        </ul>}
      </>}
    </SettingsSection>
  );
}

function RemoveProjectSection({ projectId, projectPath, projectName }: { projectId: string; projectPath: string; projectName: string }) {
  const toggleSettings = useUIStore((s) => s.toggleSettings);
  const [showResetDialog, setShowResetDialog] = useState(false);
  const listFiles = useCallback(() => window.clubhouse.project.listClubhouseFiles(projectPath), [projectPath]);

  const reset = async () => {
    try {
      if (!(await window.clubhouse.project.resetProject(projectPath))) return false;
    } catch {
      // telemetry-exempt: the dialog shows a fixed error; project paths and raw IPC errors stay private.
      return false;
    }
    setShowResetDialog(false);
    toggleSettings();
    // Already asked below, so closing must not ask again.
    await runUnguarded(() => unregisterProject(projectId));
    return true;
  };

  // Ask about unsaved edits before anything is deleted. On Cancel this never
  // settles and the reset dialog stays as it was (#6130).
  const handleReset = () => new Promise<boolean>((resolve) => {
    guardProjectClose(projectId, () => { void reset().then(resolve); });
  });

  return (
    <>
      <SettingsSection title="Remove project">
        <SettingsField label="Close project" help={`Removes ${projectName} from the sidebar. Files on disk stay.`}>
          <Button onClick={() => void requestCloseProject(projectId)} kind="ghost">
            Close…
          </Button>
        </SettingsField>
        <SettingsField label="Reset project" help="Also deletes the .clubhouse folder, including agents and their worktrees, canvases, saved connections and settings.">
          <Button onClick={() => setShowResetDialog(true)} kind="danger">
            Reset…
          </Button>
        </SettingsField>
      </SettingsSection>

      {showResetDialog && (
        <ResetProjectDialog
          projectName={projectName}
          title="Reset project"
          effects={PROJECT_RESET_EFFECTS}
          confirmLabel="Delete .clubhouse/ and close"
          failureMessage="Couldn't delete .clubhouse, so the project was not closed. Some files may already be deleted."
          listFiles={listFiles}
          onConfirm={handleReset}
          onCancel={() => setShowResetDialog(false)}
        />
      )}
    </>
  );
}

export function ProjectSettings({ projectId }: { projectId?: string }) {
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const id = projectId ?? activeProjectId;
  const project = useProjectStore((s) => (id ? s.projects.find((p) => p.id === id) : undefined));

  if (id && isRemoteProjectId(id)) return <RemoteHandoffProjectSettings projectId={id} />;

  if (!project) {
    return <div className={`p-4 text-ctp-subtext0 ${textRole.body}`}>Select a project</div>;
  }

  const name = project.displayName || project.name;

  return (
    <SettingsPage
      title={name}
      description={<>Project settings · <span className="font-mono" title={project.path}>{project.path}</span></>}
    >
      <SettingsSection title="Name and icon">
        <NameField projectId={project.id} />
        <AppearanceFields projectId={project.id} />
      </SettingsSection>
      {/* Pending wrapper work belongs to the project where it started. */}
      <LaunchWrapperSection key={`wrapper-${project.id}`} projectId={project.id} projectPath={project.path} />
      <LinkedProjectsSection projectId={project.id} />
      <HandoffTransferSettingsSection key={`transfer-${project.id}`} projectId={project.id} />
      <HandoffSecretSettingsSection key={`secrets-${project.id}`} projectId={project.id} />
      <AgentFolderReview key={project.id} projectId={project.id} />
      <RemoveProjectSection projectId={project.id} projectPath={project.path} projectName={name} />
    </SettingsPage>
  );
}
