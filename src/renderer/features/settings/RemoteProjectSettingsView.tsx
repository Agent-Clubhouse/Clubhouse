import { useCallback, useEffect, useRef, useState } from 'react';
import { AGENT_COLORS } from '../../../shared/name-generator';
import {
  REMOTE_PROJECT_ICON_MAX_BYTES,
  type ProjectManagementOperation,
  type ProjectManagementResult,
  type RemoteProjectSettings,
} from '../../../shared/remote-project-management';
import type { SettingsSubPage } from '../../../shared/types';
import { parseNamespacedId, useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useUIStore } from '../../stores/uiStore';
import { Button } from '../../components/Button';
import { RemoteProjectMaintenance } from '../projects/RemoteProjectMaintenance';
import { RemoteHandoffProjectSettings } from './RemoteHandoffProjectSettings';
import { ResetProjectDialog } from './ResetProjectDialog';
import {
  SettingsBlock,
  SettingsField,
  SettingsPage,
  SettingsSection,
  settingsError,
  settingsHelp,
  settingsInput,
} from './SettingsLayout';
import { remoteSurfaceReason } from './remoteCapabilityReasons';

export function RemoteProjectSettingsView({
  projectId,
  subPage,
  hostName,
  connected,
}: {
  projectId: string;
  subPage: SettingsSubPage;
  hostName: string;
  connected: boolean;
}) {
  const parsed = parseNamespacedId(projectId);
  const remoteProjects = useRemoteProjectStore((s) => s.satelliteProjects);
  const project = parsed
    ? remoteProjects[parsed.satelliteId]?.find((p) => p.id === projectId)
    : undefined;
  const projectLabel = project ? (project.displayName || project.name) : 'Project';

  if (!parsed) {
    return (
      <SettingsPage title="Project" description="Project settings.">
        <p role="alert" className={`${settingsError} mt-3`}>The selected project is unavailable.</p>
      </SettingsPage>
    );
  }

  if (subPage === 'orchestrators') {
    return (
      <SettingsPage title="Agents & CLIs" description={`Project defaults for ${projectLabel}.`} testId="remote-project-orchestrators-settings">
        <div className="mt-[22px]">
          <SettingsField label="Project CLI and agent defaults" help={remoteSurfaceReason('project.orchestrators', hostName)} disabled />
        </div>
        <SettingsSection title="Available in General">
          <SettingsField label="Default CLI and environment defaults" help={`Edit the project's default CLI and project defaults on the General page for ${projectLabel}.`}>
            <Button kind="ghost" onClick={() => useUIStore.getState().setSettingsSubPage('project')}>
              Open General
            </Button>
          </SettingsField>
        </SettingsSection>
      </SettingsPage>
    );
  }

  if (subPage === 'notifications') {
    return (
      <SettingsPage title="Notifications & alerts" description={`Project overrides for ${projectLabel}.`} testId="remote-project-notifications-settings">
        <div className="mt-[22px]">
          <SettingsField label="Project notification overrides" help={remoteSurfaceReason('project.notifications', hostName)} disabled />
        </div>
      </SettingsPage>
    );
  }

  if (subPage === 'plugins') {
    return (
      <SettingsPage title="Plugins" description={`Project plugins for ${projectLabel}.`} testId="remote-project-plugins-settings">
        <div className="mt-[22px]">
          <SettingsField label="Project plugin settings" help={remoteSurfaceReason('project.plugins', hostName)} disabled />
        </div>
      </SettingsPage>
    );
  }

  return (
    <RemoteProjectGeneralView
      machine={parsed.satelliteId}
      rawProjectId={parsed.agentId}
      namespacedId={projectId}
      projectLabel={projectLabel}
      hostName={hostName}
      connected={connected}
    />
  );
}

function RemoteProjectGeneralView({
  machine,
  rawProjectId,
  namespacedId,
  projectLabel,
  hostName,
  connected,
}: {
  machine: string;
  rawProjectId: string;
  namespacedId: string;
  projectLabel: string;
  hostName: string;
  connected: boolean;
}) {
  const [result, setResult] = useState<ProjectManagementResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [settings, setSettings] = useState<RemoteProjectSettings | null>(null);
  const [orchestrators, setOrchestrators] = useState<Array<{ id: string; name: string }>>([]);
  const [name, setName] = useState('');
  const [color, setColor] = useState('indigo');
  const [orchestrator, setOrchestrator] = useState('');
  const [icon, setIcon] = useState<string | null | undefined>();
  const [operationId, setOperationId] = useState(() => crypto.randomUUID());
  const [pendingCommand, setPendingCommand] = useState<{ operation: ProjectManagementOperation; input: Record<string, unknown> } | null>(null);
  // An earlier send has no confirmed result: hold new sends until a host read settles it.
  const [unconfirmed, setUnconfirmed] = useState(false);
  const sentRef = useRef<{ operation: ProjectManagementOperation; input: Record<string, unknown> } | null>(null);
  const [savedComputer, setSavedComputer] = useState<string | null>(null);
  const [showResetKeepOpen, setShowResetKeepOpen] = useState(false);
  const [resetNotice, setResetNotice] = useState<string | null>(null);
  const epochRef = useRef(0);

  const syncFromProject = (project: RemoteProjectSettings) => {
    setSettings(project);
    setName(project.displayName || project.name);
    setColor(project.color || 'indigo');
    setOrchestrator(project.orchestrator || '');
    setIcon(undefined);
  };

  // The hold belongs to one project on one computer; a refresh of the same project keeps it.
  useEffect(() => {
    setUnconfirmed(false);
    sentRef.current = null;
  }, [machine, rawProjectId]);

  useEffect(() => {
    const epoch = ++epochRef.current;
    let current = true;
    setResult(null);
    setPendingCommand(null);
    setSavedComputer(null);
    setResetNotice(null);
    setShowResetKeepOpen(false);
    setLoaded(false);
    setSettings(null);
    setIcon(undefined);
    setOperationId(crypto.randomUUID());
    if (!connected) return () => { current = false; };
    setBusy(true);
    window.clubhouse.annexClient.projectManagement(machine, 'settings', { projectId: rawProjectId })
      .then((value) => {
        if (!current || epochRef.current !== epoch) return;
        setResult(value);
        setLoaded(value.status === 'completed');
        // A host answer to this read settles the earlier unconfirmed request; a failed read keeps the hold.
        if (value.status === 'completed' || value.status === 'refused') setUnconfirmed(false);
        setOrchestrators(value.orchestrators ?? []);
        if (value.project) {
          syncFromProject(value.project);
        } else {
          setSettings(null);
        }
      })
      .catch(() => {
        if (current && epochRef.current === epoch) {
          setResult({ status: 'indeterminate', computer: hostName, message: `Could not read projects on ${hostName}. Reconnect and try again.` });
        }
      })
      .finally(() => { if (current && epochRef.current === epoch) setBusy(false); });
    return () => { current = false; };
  }, [machine, rawProjectId, hostName, connected, refresh]);

  const pending = pendingCommand !== null;
  const locked = !connected || busy || pending || unconfirmed;

  const build = (id: string) => ({
    operation: 'update' as ProjectManagementOperation,
    input: {
      operationId: id,
      projectId: rawProjectId,
      ...(name !== (settings?.displayName || settings?.name || '') && { displayName: name }),
      ...(color !== (settings?.color || 'indigo') && { color }),
      ...(orchestrator !== (settings?.orchestrator || '') && { orchestrator: orchestrator || null }),
      ...(icon !== undefined && icon !== settings?.icon && !(icon === null && !settings?.icon) && { icon }),
    },
  });

  const save = async (retry = false) => {
    if (unconfirmed) return;
    // A retry after approval resends the stored request unchanged.
    let command = retry && pendingCommand ? pendingCommand : build(operationId);
    // One id names one request: never send different input under an id that was already sent.
    const sent = sentRef.current;
    if (!(retry && pendingCommand) && sent?.input.operationId === operationId && JSON.stringify(sent.input) !== JSON.stringify(command.input)) {
      const fresh = crypto.randomUUID();
      setOperationId(fresh);
      command = build(fresh);
    }
    sentRef.current = command;
    const epoch = epochRef.current;
    setSavedComputer(null);
    setBusy(true);
    try {
      const value = await window.clubhouse.annexClient.projectManagement(machine, command.operation, command.input);
      if (epochRef.current !== epoch) return;
      setResult(value);
      if (value.status === 'needs_approval' || value.status === 'queued') {
        setPendingCommand(command);
        return;
      }
      setPendingCommand(null);
      if (value.status === 'completed') {
        setSavedComputer(value.computer);
        setOperationId(crypto.randomUUID());
        if (value.project) {
          syncFromProject(value.project);
        } else {
          // Readback missing on completion: lock and refresh from host before accepting further edits.
          setLoaded(false);
          setSettings(null);
          setRefresh((v) => v + 1);
        }
      } else if (value.status === 'indeterminate') {
        setUnconfirmed(true);
      } else {
        setOperationId(crypto.randomUUID());
      }
    } catch {
      if (epochRef.current !== epoch) return;
      setPendingCommand(null);
      // telemetry-exempt: the catch cannot tell whether the host applied the request; the page holds new sends until a host read checks.
      setUnconfirmed(true);
      setResult({ status: 'indeterminate', computer: hostName, message: `No confirmed result from ${hostName}. Check its projects before sending again.` });
    } finally {
      if (epochRef.current === epoch) setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-ctp-base" data-testid="remote-project-general-settings">
      <div className="px-10 pt-7 pb-4 max-w-[720px]">
        <div className="flex items-start gap-3 mb-1.5">
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-semibold text-ctp-text">{projectLabel}</h2>
            {settings && <div className="text-[12.5px] text-ctp-overlay1 mt-[3px] font-mono break-all">{settings.path}</div>}
          </div>
          <div className="flex-shrink-0 flex items-center gap-1.5">
            <Button kind="ghost" disabled={!connected || busy} onClick={() => setRefresh((v) => v + 1)}>{unconfirmed ? `Check ${hostName}` : 'Refresh'}</Button>
            {loaded && (
              <Button disabled={pending ? (!connected || busy) : locked} onClick={() => void save(pending)}>
                {pending ? 'Retry after approval' : 'Save settings'}
              </Button>
            )}
          </div>
        </div>

        {!connected && <p role="status" className={`${settingsHelp} mt-3`}>Reconnect to {hostName} to edit this project.</p>}
        {busy && <p role="status" className={`${settingsHelp} mt-3`}>Waiting for {hostName}…</p>}
        {result?.message && <p role="status" className={`${settingsHelp} mt-3`}>{result.message}</p>}
        {result?.status === 'needs_approval' && (
          <p className={`${settingsHelp} mt-1`}>Waiting for a human answer in Needs you. After approval, retry the same request.</p>
        )}
        {savedComputer && <p role="status" className={`${settingsHelp} mt-3`}>Saved on {savedComputer}.</p>}

        {settings && (
          <>
            <SettingsSection title="General">
              <SettingsField label="Name" htmlFor="remote-project-name">
                <input
                  id="remote-project-name"
                  aria-label="Project name"
                  className={`${settingsInput} w-[220px]`}
                  maxLength={200}
                  value={name}
                  disabled={locked}
                  onChange={(e) => setName(e.target.value)}
                />
              </SettingsField>
              <SettingsField label="Color">
                <div className="flex items-center gap-2.5" role="group" aria-label="Project color">
                  {AGENT_COLORS.map((c) => {
                    const selected = color === c.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        title={c.label}
                        aria-label={c.label}
                        aria-pressed={selected}
                        disabled={locked}
                        onClick={() => setColor(c.id)}
                        className={`w-[18px] h-[18px] rounded-full cursor-pointer focus-ring ${selected ? 'outline outline-2 outline-ctp-text outline-offset-2' : ''}`}
                        style={{ backgroundColor: c.hex }}
                      />
                    );
                  })}
                </div>
              </SettingsField>
              <SettingsField label="Default CLI" htmlFor="remote-project-cli">
                <select
                  id="remote-project-cli"
                  aria-label="Project CLI"
                  className={`${settingsInput} w-[200px]`}
                  value={orchestrator}
                  disabled={locked}
                  onChange={(e) => setOrchestrator(e.target.value)}
                >
                  <option value="">Default</option>
                  {orchestrators.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
              </SettingsField>
              <SettingsField label="Icon" help="PNG, JPEG or WebP up to 700 KiB.">
                <div className="flex items-center gap-2">
                  <input
                    type="file"
                    aria-label="Project icon"
                    accept="image/png,image/jpeg,image/webp"
                    disabled={locked}
                    className="text-xs text-ctp-subtext1"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      if (file.size > REMOTE_PROJECT_ICON_MAX_BYTES) {
                        setResult({ status: 'refused', computer: hostName, message: 'Choose an image up to 700 KiB.' });
                        return;
                      }
                      const reader = new FileReader();
                      reader.onload = () => setIcon(String(reader.result));
                      reader.readAsDataURL(file);
                    }}
                  />
                  <Button kind="ghost" disabled={locked} onClick={() => setIcon(null)}>Remove icon</Button>
                </div>
              </SettingsField>
            </SettingsSection>

            <SettingsSection title="Defaults and maintenance">
              <SettingsBlock>
                <div className="flex flex-wrap items-center gap-3">
                  <RemoteProjectMaintenance
                    machine={machine}
                    projectId={settings.id}
                    computer={hostName}
                    disabled={locked}
                    onResetDone={() => useUIStore.getState().setSettingsContext('app')}
                  />
                  <Button
                    kind="danger"
                    disabled={locked}
                    onClick={() => {
                      setResetNotice(null);
                      setShowResetKeepOpen(true);
                    }}
                  >
                    Reset .clubhouse (keep open)…
                  </Button>
                </div>
                {resetNotice && <p role="status" className={`${settingsHelp} mt-2`}>{resetNotice}</p>}
              </SettingsBlock>
            </SettingsSection>

            {showResetKeepOpen && (
              <RemoteResetKeepOpenDialog
                machine={machine}
                projectId={settings.id}
                projectName={settings.displayName || settings.name}
                hostName={hostName}
                onDone={() => {
                  setShowResetKeepOpen(false);
                  setResetNotice(`Reset .clubhouse on ${hostName}. The project remains open.`);
                }}
                onCancel={() => setShowResetKeepOpen(false)}
              />
            )}
          </>
        )}
      </div>

      <RemoteHandoffProjectSettings projectId={namespacedId} />
    </div>
  );
}

function RemoteResetKeepOpenDialog({
  machine,
  projectId,
  projectName,
  hostName,
  onDone,
  onCancel,
}: {
  machine: string;
  projectId: string;
  projectName: string;
  hostName: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const listFiles = useCallback(() => window.clubhouse.annexClient.projectClubhouseFiles(machine, projectId), [machine, projectId]);

  const reset = async () => {
    try {
      if (!(await window.clubhouse.annexClient.projectReset(machine, projectId, projectName))) return false;
    } catch {
      // telemetry-exempt: the dialog shows a fixed error; host paths and raw IPC errors stay private.
      return false;
    }
    onDone();
    return true;
  };

  return (
    <ResetProjectDialog
      projectName={projectName}
      title={`Reset .clubhouse on ${hostName}`}
      effects={`Permanently delete .clubhouse on ${hostName} (including agents, their worktrees and any uncommitted work in them, canvases, saved connections and settings). The project remains open and other files stay.`}
      confirmLabel="Delete .clubhouse/ (keep open)"
      failureMessage={`Couldn't delete .clubhouse on ${hostName}. Some files may already be deleted.`}
      listFiles={listFiles}
      onConfirm={reset}
      onCancel={onCancel}
      lockWhileResetting
    />
  );
}
