/**
 * Settings > Dispatcher — Scribe section (#4756, docs/scribe.md §8.1).
 *
 * Lives on the Dispatcher settings page (never as a per-project template) and
 * is available in all builds:
 * - Enable/disable Scribe orchestration on the Dispatcher
 * - Storage usage and expandable size caps (50 MB raw / 20 MB episodes defaults)
 *   with explicit prune/clear controls that never silently delete open findings
 * - Default inactivity alert settings
 * - Editable example briefs library (create, edit, duplicate, delete custom, reset built-ins)
 * - Active and recent scribes list with Start a scribe form and open-findings filter
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_SCRIBE_EPISODES_MAX_MB,
  DEFAULT_SCRIBE_RAW_MAX_MB,
  formatInactivityKindLabel,
  formatScribeBytes,
  formatScribeDurationMinutes,
  MAX_SCRIBE_EPISODES_CAP_MB,
  MAX_SCRIBE_RAW_CAP_MB,
  MIN_SCRIBE_CAP_MB,
  SCRIBE_BYTES_PER_MB,
  type ScribeExampleBriefView,
  type ScribeFindingStatus,
  type ScribeInactivityAlert,
  type ScribeInactivityAlertKind,
  type ScribeTarget,
  type ScribeWakeMode,
  type UpdateScribeUiPatch,
} from '../../../shared/scribe-ui';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { Modal } from '../../components/Modal';
import { Toggle } from '../../components/Toggle';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { SELECT_CLASS } from '../agents/details/AutoSleepRow';
import {
  SettingsBlock,
  SettingsField,
  SettingsSection,
  settingsError,
  settingsHelp,
  settingsInput,
  settingsLabel,
  settingsTextArea,
} from '../settings/SettingsLayout';
import { ScribeCard } from './ScribeCard';
import { useScribeOverview, useScribeSettingsFocus } from './useScribeOverview';

const DURATION_OPTIONS = [
  { minutes: 60, label: '1 hour' },
  { minutes: 240, label: '4 hours' },
  { minutes: 12 * 60, label: '12 hours' },
  { minutes: 24 * 60, label: '24 hours' },
  { minutes: 3 * 24 * 60, label: '3 days' },
  { minutes: 7 * 24 * 60, label: '7 days' },
] as const;

const INACTIVITY_KINDS: ScribeInactivityAlertKind[] = ['no_progress', 'waiting_input', 'queue_unpicked'];

function targetKey(t: ScribeTarget): string {
  if (t.kind === 'all_readable') return `all_readable:${t.machineId ?? ''}`;
  if (t.kind === 'agent') return `agent:${t.agentId}:${t.machineId ?? ''}`;
  if (t.kind === 'project') return `project:${t.projectId}:${t.machineId ?? ''}`;
  return `machine:${t.machineId}`;
}

function targetDisplayName(
  t: ScribeTarget,
  agents: readonly { id: string; name: string }[],
  projects: readonly { id: string; name: string }[],
  machines: readonly { machineId: string; name: string }[],
): string {
  if (t.kind === 'all_readable') return 'All readable';
  if (t.kind === 'agent') {
    const found = agents.find((a) => a.id === t.agentId);
    return found ? found.name : t.agentId;
  }
  if (t.kind === 'project') {
    const found = projects.find((p) => p.id === t.projectId);
    return `Project ${found ? found.name : t.projectId}`;
  }
  const found = machines.find((m) => m.machineId === t.machineId);
  return `Computer ${found ? found.name : t.machineId}`;
}

interface BriefDraft {
  id: string | null; // null = creating new brief
  title: string;
  brief: string;
  goalsText: string;
  defaultDurationMinutes: number;
  wakeMode: ScribeWakeMode;
  coalesceSeconds: number;
  maxQuietMinutes: number;
}

function emptyBriefDraft(): BriefDraft {
  return {
    id: null,
    title: '',
    brief: '',
    goalsText: '',
    defaultDurationMinutes: 240,
    wakeMode: 'coalesce',
    coalesceSeconds: 120,
    maxQuietMinutes: 15,
  };
}

function draftFromBrief(item: ScribeExampleBriefView): BriefDraft {
  return {
    id: item.id,
    title: item.title,
    brief: item.brief,
    goalsText: (item.goals ?? []).join('\n'),
    defaultDurationMinutes: item.defaultDurationMinutes,
    wakeMode: item.wakePolicy.mode,
    coalesceSeconds: item.wakePolicy.coalesceSeconds ?? 120,
    maxQuietMinutes: item.wakePolicy.maxQuietMinutes ?? 15,
  };
}

export function ScribeSettingsSection() {
  const { overview, loading, error: loadError, reload, setOverview } = useScribeOverview();
  const sectionRef = useRef<HTMLDivElement>(null);

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  // Storage cap drafts (in MB)
  const [rawCapMb, setRawCapMb] = useState(String(DEFAULT_SCRIBE_RAW_MAX_MB));
  const [episodesCapMb, setEpisodesCapMb] = useState(String(DEFAULT_SCRIBE_EPISODES_MAX_MB));
  const [clearDialog, setClearDialog] = useState<{ raw: boolean; episodes: boolean } | null>(null);
  const [confirmDeleteFindings, setConfirmDeleteFindings] = useState(false);

  // Default inactivity threshold draft
  const [defaultThresholdInput, setDefaultThresholdInput] = useState('30');

  // Example brief editor + reset confirmation
  const [briefDraft, setBriefDraft] = useState<BriefDraft | null>(null);
  const [confirmResetBriefs, setConfirmResetBriefs] = useState(false);

  // Start a scribe form state
  const [showStartForm, setShowStartForm] = useState(false);
  const [startTitle, setStartTitle] = useState('');
  const [startBrief, setStartBrief] = useState('');
  const [startGoals, setStartGoals] = useState('');
  const [startTargets, setStartTargets] = useState<ScribeTarget[]>([{ kind: 'all_readable' }]);
  const [targetKind, setTargetKind] = useState<ScribeTarget['kind']>('all_readable');
  const [targetValue, setTargetValue] = useState('');
  const [startDurationMinutes, setStartDurationMinutes] = useState<number>(240);
  const [startWakeMode, setStartWakeMode] = useState<ScribeWakeMode>('coalesce');
  const [startCoalesceSeconds, setStartCoalesceSeconds] = useState('120');
  const [startIntervalMinutes, setStartIntervalMinutes] = useState('15');
  const [startAlertEnabled, setStartAlertEnabled] = useState(false);
  const [startAlertKind, setStartAlertKind] = useState<ScribeInactivityAlertKind>('no_progress');
  const [startAlertMinutes, setStartAlertMinutes] = useState('30');
  const [startAlertHostOffline, setStartAlertHostOffline] = useState(true);

  // Open-findings filter
  const [onlyOpenFindings, setOnlyOpenFindings] = useState(false);

  const focusSection = useCallback(() => {
    sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);
  useScribeSettingsFocus(focusSection);

  // Sync cap and default inactivity drafts when settings load or change from outside.
  useEffect(() => {
    if (!overview) return;
    setRawCapMb(String(Math.round(overview.settings.rawMaxBytes / SCRIBE_BYTES_PER_MB)));
    setEpisodesCapMb(String(Math.round(overview.settings.episodesMaxBytes / SCRIBE_BYTES_PER_MB)));
    setDefaultThresholdInput(String(overview.settings.defaultInactivityAlert.thresholdMinutes));
  }, [
    overview?.settings.rawMaxBytes,
    overview?.settings.episodesMaxBytes,
    overview?.settings.defaultInactivityAlert.thresholdMinutes,
  ]);

  const applyDefaultInactivityToStartForm = useCallback(() => {
    if (!overview) return;
    const def = overview.settings.defaultInactivityAlert;
    setStartAlertEnabled(def.enabled);
    setStartAlertKind(def.kind);
    setStartAlertMinutes(String(def.thresholdMinutes));
    setStartAlertHostOffline(def.notifyOnHostOffline);
  }, [overview]);

  const applyBriefToStartForm = useCallback((item: ScribeExampleBriefView) => {
    setStartTitle(item.title);
    setStartBrief(item.brief);
    setStartGoals((item.goals ?? []).join('\n'));
    setStartDurationMinutes(item.defaultDurationMinutes);
    setStartWakeMode(item.wakePolicy.mode);
    setStartCoalesceSeconds(String(item.wakePolicy.coalesceSeconds ?? 120));
    setStartIntervalMinutes(String(item.wakePolicy.maxQuietMinutes ?? 15));
    const firstAlert = item.inactivityAlerts?.[0];
    if (firstAlert) {
      setStartAlertEnabled(true);
      setStartAlertKind(firstAlert.kind);
      setStartAlertMinutes(String(firstAlert.thresholdMinutes));
      setStartAlertHostOffline(firstAlert.notifyOnHostOffline ?? true);
    } else {
      applyDefaultInactivityToStartForm();
    }
    setShowStartForm(true);
  }, [applyDefaultInactivityToStartForm]);

  const runMutation = async (fn: () => Promise<void>, note?: string) => {
    setBusy(true);
    setActionError(null);
    setStatusNote(null);
    try {
      await fn();
      if (note) setStatusNote(note);
    } catch (err) {
      // telemetry-exempt: user-initiated Scribe settings mutation error surfaced inline via role="alert"
      setActionError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const filteredScribes = useMemo(() => {
    if (!overview) return [];
    if (!onlyOpenFindings) return overview.scribes;
    return overview.scribes.filter((s) => s.openFindingsCount > 0);
  }, [overview, onlyOpenFindings]);

  const toggleEnabled = (enabled: boolean) =>
    runMutation(async () => {
      await window.clubhouse.scribe.updateSettings({ enabled });
      await reload();
    });

  const saveCaps = () => {
    const parsedRaw = Number(rawCapMb);
    const parsedEpisodes = Number(episodesCapMb);
    if (!Number.isFinite(parsedRaw) || parsedRaw < MIN_SCRIBE_CAP_MB || parsedRaw > MAX_SCRIBE_RAW_CAP_MB) {
      setActionError(`Raw storage cap must be between ${MIN_SCRIBE_CAP_MB} MB and ${MAX_SCRIBE_RAW_CAP_MB} MB.`);
      return;
    }
    if (!Number.isFinite(parsedEpisodes) || parsedEpisodes < MIN_SCRIBE_CAP_MB || parsedEpisodes > MAX_SCRIBE_EPISODES_CAP_MB) {
      setActionError(`Episodes storage cap must be between ${MIN_SCRIBE_CAP_MB} MB and ${MAX_SCRIBE_EPISODES_CAP_MB} MB.`);
      return;
    }
    void runMutation(async () => {
      await window.clubhouse.scribe.updateSettings({
        rawMaxBytes: Math.round(parsedRaw * SCRIBE_BYTES_PER_MB),
        episodesMaxBytes: Math.round(parsedEpisodes * SCRIBE_BYTES_PER_MB),
      });
      await reload();
    }, 'Storage caps saved.');
  };

  const pruneStorage = () =>
    runMutation(async () => {
      const res = await window.clubhouse.scribe.pruneStorage({ tier: 'both' });
      await reload();
      const totalDeleted = res.deletedRawCount + res.deletedEpisodesCount;
      setStatusNote(totalDeleted > 0 ? `Pruned ${totalDeleted} segment${totalDeleted === 1 ? '' : 's'}.` : 'Storage is already within caps.');
    });

  const confirmClearStorage = () => {
    if (!clearDialog) return;
    const payload = {
      raw: clearDialog.raw,
      episodes: clearDialog.episodes,
      confirmDeleteOpenFindings: confirmDeleteFindings,
    };
    setClearDialog(null);
    setConfirmDeleteFindings(false);
    void runMutation(async () => {
      const res = await window.clubhouse.scribe.clearStorage(payload);
      await reload();
      const parts: string[] = [];
      if (payload.raw) parts.push(`${res.deletedRawSegments} raw segment${res.deletedRawSegments === 1 ? '' : 's'}`);
      if (payload.episodes) parts.push(`${res.deletedEpisodeSegments} episode segment${res.deletedEpisodeSegments === 1 ? '' : 's'}`);
      if (payload.confirmDeleteOpenFindings) parts.push(`${res.deletedOpenFindings} open finding${res.deletedOpenFindings === 1 ? '' : 's'}`);
      setStatusNote(`Cleared ${parts.join(', ')}.`);
    });
  };

  const updateDefaultInactivity = (patch: Partial<{
    enabled: boolean;
    kind: ScribeInactivityAlertKind;
    thresholdMinutes: number;
    notifyOnHostOffline: boolean;
  }>) =>
    runMutation(async () => {
      await window.clubhouse.scribe.updateSettings({ defaultInactivityAlert: patch });
      await reload();
    });

  const saveBriefDraft = () => {
    if (!briefDraft) return;
    const title = briefDraft.title.trim();
    const brief = briefDraft.brief.trim();
    if (!title || !brief) {
      setActionError('Example brief requires both a title and brief text.');
      return;
    }
    const goals = briefDraft.goalsText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const wakePolicy = briefDraft.wakeMode === 'interval'
      ? { mode: 'interval' as const, maxQuietMinutes: Math.max(1, Math.round(briefDraft.maxQuietMinutes)) }
      : { mode: 'coalesce' as const, coalesceSeconds: Math.min(600, Math.max(10, Math.round(briefDraft.coalesceSeconds))) };
    const draft = briefDraft;
    void runMutation(async () => {
      if (draft.id) {
        await window.clubhouse.scribe.updateBrief(draft.id, {
          title,
          brief,
          goals,
          defaultDurationMinutes: draft.defaultDurationMinutes,
          wakePolicy,
        });
      } else {
        await window.clubhouse.scribe.createBrief({
          title,
          brief,
          goals,
          defaultDurationMinutes: draft.defaultDurationMinutes,
          wakePolicy,
        });
      }
      setBriefDraft(null);
      await reload();
    }, draft.id ? 'Example brief updated.' : 'Example brief created.');
  };

  const addStartTarget = () => {
    let next: ScribeTarget | null = null;
    if (targetKind === 'all_readable') {
      next = { kind: 'all_readable' };
    } else if (targetKind === 'agent' && targetValue) {
      next = { kind: 'agent', agentId: targetValue };
    } else if (targetKind === 'project' && targetValue) {
      next = { kind: 'project', projectId: targetValue };
    } else if (targetKind === 'machine' && targetValue) {
      next = { kind: 'machine', machineId: targetValue };
    }
    if (!next) return;
    const key = targetKey(next);
    setStartTargets((cur) => (cur.some((t) => targetKey(t) === key) ? cur : [...cur, next!]));
  };

  const removeStartTarget = (key: string) => {
    setStartTargets((cur) => cur.filter((t) => targetKey(t) !== key));
  };

  const submitStartScribe = () => {
    const trimmedBrief = startBrief.trim();
    if (!trimmedBrief) {
      setActionError('Enter a brief describing what this scribe should watch.');
      return;
    }
    if (startTargets.length === 0) {
      setActionError('Select at least one target to watch.');
      return;
    }
    const expiresAt = new Date(Date.now() + startDurationMinutes * 60_000).toISOString();
    const goals = startGoals
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const wakePolicy = startWakeMode === 'interval'
      ? { mode: 'interval' as const, maxQuietMinutes: Math.max(1, Math.round(Number(startIntervalMinutes) || 15)) }
      : { mode: 'coalesce' as const, coalesceSeconds: Math.min(600, Math.max(10, Math.round(Number(startCoalesceSeconds) || 120))) };
    const inactivityAlerts: ScribeInactivityAlert[] | undefined = startAlertEnabled
      ? [{
          id: 'inactivity-1',
          kind: startAlertKind,
          thresholdMinutes: Math.max(1, Math.round(Number(startAlertMinutes) || 30)),
          notifyOnHostOffline: startAlertHostOffline,
        }]
      : undefined;

    void runMutation(async () => {
      const updated = await window.clubhouse.scribe.start({
        ...(startTitle.trim() ? { title: startTitle.trim() } : {}),
        brief: trimmedBrief,
        ...(goals.length > 0 ? { goals } : {}),
        targets: startTargets,
        expiresAt,
        wakePolicy,
        ...(inactivityAlerts ? { inactivityAlerts } : {}),
      });
      setOverview(updated);
      setShowStartForm(false);
      setStartTitle('');
      setStartBrief('');
      setStartGoals('');
      setStartTargets([{ kind: 'all_readable' }]);
    }, 'Scribe started.');
  };

  const handleUpdateScribe = async (scribeId: string, patch: UpdateScribeUiPatch) => {
    const updated = await window.clubhouse.scribe.update(scribeId, patch);
    setOverview(updated);
  };

  const handleExtendScribe = async (scribeId: string, addMinutes: number) => {
    const updated = await window.clubhouse.scribe.extend(scribeId, { addMinutes });
    setOverview(updated);
  };

  const handleStopScribe = async (scribeId: string) => {
    const updated = await window.clubhouse.scribe.stop(scribeId);
    setOverview(updated);
  };

  const handleUpdateFinding = async (findingId: string, status: ScribeFindingStatus) => {
    const updated = await window.clubhouse.scribe.updateFinding(findingId, { status });
    setOverview(updated);
  };

  const meta = overview
    ? `${overview.activeScribesCount} active, ${overview.openFindingsCount} open ${overview.openFindingsCount === 1 ? 'finding' : 'findings'}`
    : undefined;

  return (
    <div ref={sectionRef} id="dispatcher-scribe-section" data-testid="dispatcher-scribe-section">
      <SettingsSection title="Scribe" meta={meta}>
        {loading && !overview && (
          <SettingsBlock>
            <p className={settingsHelp} role="status" data-testid="scribe-loading">Loading Scribe settings</p>
          </SettingsBlock>
        )}

        {loadError && !overview && (
          <SettingsBlock>
            <div className="flex items-center gap-3">
              <p className={settingsError} role="alert" data-testid="scribe-load-error">
                Could not load Scribe settings. {loadError}
              </p>
              <Button onClick={() => void reload()}>Retry</Button>
            </div>
          </SettingsBlock>
        )}

        {overview && (
          <>
            <SettingsField
              label="Enable Scribe"
              help="Let the Dispatcher run time-bounded scribes across local and paired agents. Turning this off stops the Dispatcher from starting new scribes and pauses wake checks for existing ones. Scribes are instructed to observe and report only, and Codex runs them read-only."
            >
              <Toggle
                aria-label="Enable Scribe"
                checked={overview.settings.enabled}
                disabled={busy}
                onChange={(on) => void toggleEnabled(on)}
                data-testid="scribe-enabled"
              />
            </SettingsField>

            {/* Storage controls */}
            <SettingsBlock>
              <div className="flex flex-col gap-2.5" data-testid="scribe-storage-controls">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] text-ctp-text">Storage</div>
                    <p className={settingsHelp}>
                      Raw logs and episodes rotate oldest-first at their caps. Open findings stay until closed or dismissed.
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <Button kind="ghost" disabled={busy} onClick={() => void pruneStorage()} data-testid="scribe-prune-storage">
                      Prune to caps
                    </Button>
                    <Button
                      kind="danger"
                      disabled={busy}
                      onClick={() => {
                        setConfirmDeleteFindings(false);
                        setClearDialog({ raw: true, episodes: false });
                      }}
                      data-testid="scribe-clear-raw"
                    >
                      Clear raw
                    </Button>
                    <Button
                      kind="danger"
                      disabled={busy}
                      onClick={() => {
                        setConfirmDeleteFindings(false);
                        setClearDialog({ raw: false, episodes: true });
                      }}
                      data-testid="scribe-clear-episodes"
                    >
                      Clear episodes
                    </Button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="scribe-raw-cap" className={settingsLabel}>
                      Raw cap in MB (using {formatScribeBytes(overview.storage.rawBytes)} of {formatScribeBytes(overview.storage.rawMaxBytes)})
                    </label>
                    <input
                      id="scribe-raw-cap"
                      type="number"
                      min={MIN_SCRIBE_CAP_MB}
                      max={MAX_SCRIBE_RAW_CAP_MB}
                      className={`${settingsInput} w-28`}
                      value={rawCapMb}
                      disabled={busy}
                      onChange={(e) => setRawCapMb(e.target.value)}
                      data-testid="scribe-raw-cap"
                    />
                  </div>
                  <div>
                    <label htmlFor="scribe-episodes-cap" className={settingsLabel}>
                      Episodes cap in MB (using {formatScribeBytes(overview.storage.episodesBytes)} of {formatScribeBytes(overview.storage.episodesMaxBytes)})
                    </label>
                    <input
                      id="scribe-episodes-cap"
                      type="number"
                      min={MIN_SCRIBE_CAP_MB}
                      max={MAX_SCRIBE_EPISODES_CAP_MB}
                      className={`${settingsInput} w-28`}
                      value={episodesCapMb}
                      disabled={busy}
                      onChange={(e) => setEpisodesCapMb(e.target.value)}
                      data-testid="scribe-episodes-cap"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className={settingsHelp} data-testid="scribe-storage-usage-summary">
                    Raw {formatScribeBytes(overview.storage.rawBytes)} ({overview.storage.rawSegmentCount} segments) · Episodes {formatScribeBytes(overview.storage.episodesBytes)} ({overview.storage.episodesSegmentCount} segments) · {overview.storage.openFindingsCount} open {overview.storage.openFindingsCount === 1 ? 'finding' : 'findings'}
                  </span>
                  <Button kind="ghost" disabled={busy} onClick={saveCaps} data-testid="scribe-save-caps">
                    Save caps
                  </Button>
                </div>
              </div>
            </SettingsBlock>

            {/* Default inactivity alert settings */}
            <SettingsField
              label="Default inactivity alert"
              help="Pre-fill new scribes with a host-owned inactivity alert that still fires if a scribe stalls."
            >
              <Toggle
                aria-label="Default inactivity alert"
                checked={overview.settings.defaultInactivityAlert.enabled}
                disabled={busy}
                onChange={(enabled) => void updateDefaultInactivity({ enabled })}
                data-testid="scribe-default-inactivity-enabled"
              />
            </SettingsField>

            <SettingsBlock>
              <div className="grid grid-cols-3 gap-3 items-end" data-testid="scribe-default-inactivity-fields">
                <div>
                  <label htmlFor="scribe-default-inactivity-kind" className={settingsLabel}>Condition</label>
                  <select
                    id="scribe-default-inactivity-kind"
                    className={`${SELECT_CLASS} w-full`}
                    value={overview.settings.defaultInactivityAlert.kind}
                    disabled={busy}
                    onChange={(e) => void updateDefaultInactivity({ kind: e.target.value as ScribeInactivityAlertKind })}
                    data-testid="scribe-default-inactivity-kind"
                  >
                    {INACTIVITY_KINDS.map((kind) => (
                      <option key={kind} value={kind}>{formatInactivityKindLabel(kind)}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="scribe-default-inactivity-threshold" className={settingsLabel}>Threshold (minutes)</label>
                  <input
                    id="scribe-default-inactivity-threshold"
                    type="number"
                    min={1}
                    max={10080}
                    className={`${settingsInput} w-full`}
                    value={defaultThresholdInput}
                    disabled={busy}
                    onChange={(e) => setDefaultThresholdInput(e.target.value)}
                    onBlur={() => {
                      const val = Number(defaultThresholdInput);
                      if (Number.isFinite(val) && val >= 1 && val !== overview.settings.defaultInactivityAlert.thresholdMinutes) {
                        void updateDefaultInactivity({ thresholdMinutes: Math.round(val) });
                      }
                    }}
                    data-testid="scribe-default-inactivity-threshold"
                  />
                </div>
                <div className="flex items-center justify-between gap-2 pb-1">
                  <span className="text-xs text-ctp-subtext1">Notice on host offline</span>
                  <Toggle
                    aria-label="Notice on host offline"
                    checked={overview.settings.defaultInactivityAlert.notifyOnHostOffline}
                    disabled={busy}
                    onChange={(notifyOnHostOffline) => void updateDefaultInactivity({ notifyOnHostOffline })}
                    data-testid="scribe-default-inactivity-offline"
                  />
                </div>
              </div>
            </SettingsBlock>

            {/* Editable example briefs library */}
            <SettingsBlock>
              <div className="flex flex-col gap-2" data-testid="scribe-briefs-library">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] text-ctp-text">Example briefs</div>
                    <p className={settingsHelp}>Reusable starter briefs you can edit, duplicate, or reset to defaults.</p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      kind="ghost"
                      disabled={busy}
                      onClick={() => setBriefDraft(emptyBriefDraft())}
                      data-testid="scribe-brief-new"
                    >
                      New brief
                    </Button>
                    <Button
                      kind="quiet"
                      disabled={busy}
                      onClick={() => setConfirmResetBriefs(true)}
                      data-testid="scribe-brief-reset"
                    >
                      Reset built-ins
                    </Button>
                  </div>
                </div>

                {overview.exampleBriefsError && (
                  <p className={settingsError} role="alert" data-testid="scribe-briefs-error">
                    {overview.exampleBriefsError}
                  </p>
                )}

                {briefDraft && (
                  <div className="rounded-lg border border-surface-1 bg-ctp-mantle p-3 flex flex-col gap-2" data-testid="scribe-brief-editor">
                    <div className="text-xs font-semibold text-ctp-text">
                      {briefDraft.id ? 'Edit example brief' : 'New example brief'}
                    </div>
                    <div>
                      <label htmlFor="scribe-brief-editor-title" className={settingsLabel}>Title</label>
                      <input
                        id="scribe-brief-editor-title"
                        className={`${settingsInput} w-full`}
                        value={briefDraft.title}
                        disabled={busy}
                        onChange={(e) => setBriefDraft({ ...briefDraft, title: e.target.value })}
                        data-testid="scribe-brief-editor-title"
                      />
                    </div>
                    <div>
                      <label htmlFor="scribe-brief-editor-body" className={settingsLabel}>Brief</label>
                      <textarea
                        id="scribe-brief-editor-body"
                        className={`${settingsTextArea} min-h-[72px]`}
                        value={briefDraft.brief}
                        disabled={busy}
                        onChange={(e) => setBriefDraft({ ...briefDraft, brief: e.target.value })}
                        data-testid="scribe-brief-editor-body"
                      />
                    </div>
                    <div>
                      <label htmlFor="scribe-brief-editor-goals" className={settingsLabel}>Optional goals (one per line)</label>
                      <textarea
                        id="scribe-brief-editor-goals"
                        className={`${settingsTextArea} min-h-[52px]`}
                        value={briefDraft.goalsText}
                        disabled={busy}
                        onChange={(e) => setBriefDraft({ ...briefDraft, goalsText: e.target.value })}
                        data-testid="scribe-brief-editor-goals"
                      />
                    </div>
                    <div className="grid grid-cols-3 gap-3">
                      <div>
                        <label htmlFor="scribe-brief-editor-duration" className={settingsLabel}>Default duration</label>
                        <select
                          id="scribe-brief-editor-duration"
                          className={`${SELECT_CLASS} w-full`}
                          value={String(briefDraft.defaultDurationMinutes)}
                          disabled={busy}
                          onChange={(e) => setBriefDraft({ ...briefDraft, defaultDurationMinutes: Number(e.target.value) })}
                        >
                          {DURATION_OPTIONS.map((opt) => (
                            <option key={opt.minutes} value={String(opt.minutes)}>{opt.label}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor="scribe-brief-editor-wake" className={settingsLabel}>Wake policy</label>
                        <select
                          id="scribe-brief-editor-wake"
                          className={`${SELECT_CLASS} w-full`}
                          value={briefDraft.wakeMode}
                          disabled={busy}
                          onChange={(e) => setBriefDraft({ ...briefDraft, wakeMode: e.target.value as ScribeWakeMode })}
                        >
                          <option value="coalesce">Batched on activity</option>
                          <option value="interval">Periodic check</option>
                        </select>
                      </div>
                      <div>
                        {briefDraft.wakeMode === 'coalesce' ? (
                          <>
                            <label htmlFor="scribe-brief-editor-coalesce" className={settingsLabel}>Batch window (sec)</label>
                            <input
                              id="scribe-brief-editor-coalesce"
                              type="number"
                              min={10}
                              max={600}
                              className={`${settingsInput} w-full`}
                              value={String(briefDraft.coalesceSeconds)}
                              disabled={busy}
                              onChange={(e) => setBriefDraft({ ...briefDraft, coalesceSeconds: Number(e.target.value) || 120 })}
                            />
                          </>
                        ) : (
                          <>
                            <label htmlFor="scribe-brief-editor-interval" className={settingsLabel}>Interval (min)</label>
                            <input
                              id="scribe-brief-editor-interval"
                              type="number"
                              min={1}
                              max={1440}
                              className={`${settingsInput} w-full`}
                              value={String(briefDraft.maxQuietMinutes)}
                              disabled={busy}
                              onChange={(e) => setBriefDraft({ ...briefDraft, maxQuietMinutes: Number(e.target.value) || 15 })}
                            />
                          </>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 pt-1">
                      <Button kind="primary" disabled={busy} onClick={saveBriefDraft} data-testid="scribe-brief-editor-save">
                        Save brief
                      </Button>
                      <Button kind="quiet" disabled={busy} onClick={() => setBriefDraft(null)} data-testid="scribe-brief-editor-cancel">
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}

                {overview.exampleBriefs.length > 0 && (
                  <ul className="divide-y divide-surface-0" data-testid="scribe-brief-list">
                    {overview.exampleBriefs.map((item) => (
                      <li key={item.id} className="py-2 flex items-start justify-between gap-3" data-testid={`scribe-brief-row-${item.id}`}>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium text-ctp-text">
                            {item.title}{' '}
                            <span className="font-normal text-ctp-overlay1">
                              ({formatScribeDurationMinutes(item.defaultDurationMinutes)}{item.builtIn ? ', built-in' : ''})
                            </span>
                          </div>
                          <p className={`${settingsHelp} mt-0.5 line-clamp-2`}>{item.brief}</p>
                        </div>
                        <div className="flex items-center gap-1 flex-shrink-0">
                          <Button kind="ghost" disabled={busy || !overview.settings.enabled} onClick={() => applyBriefToStartForm(item)} data-testid={`scribe-brief-use-${item.id}`}>
                            Use
                          </Button>
                          <Button kind="quiet" disabled={busy} onClick={() => setBriefDraft(draftFromBrief(item))} data-testid={`scribe-brief-edit-${item.id}`}>
                            Edit
                          </Button>
                          <Button
                            kind="quiet"
                            disabled={busy}
                            onClick={() => void runMutation(async () => {
                              await window.clubhouse.scribe.duplicateBrief(item.id);
                              await reload();
                            }, `Duplicated ${item.title}.`)}
                            data-testid={`scribe-brief-duplicate-${item.id}`}
                          >
                            Duplicate
                          </Button>
                          {!item.builtIn && (
                            <Button
                              kind="danger"
                              disabled={busy}
                              onClick={() => void runMutation(async () => {
                                await window.clubhouse.scribe.deleteBrief(item.id);
                                await reload();
                              }, `Removed ${item.title}.`)}
                              data-testid={`scribe-brief-delete-${item.id}`}
                            >
                              Delete
                            </Button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </SettingsBlock>

            {/* Active & recent scribes list + Start a scribe creation form + open-findings filter */}
            <SettingsBlock>
              <div className="flex flex-col gap-3" data-testid="scribe-list-section">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] text-ctp-text">Active and recent scribes</div>
                    <p className={settingsHelp}>Each scribe watches its targets until expiry or stop and sends findings to the Dispatcher first.</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      kind={onlyOpenFindings ? 'primary' : 'ghost'}
                      onClick={() => setOnlyOpenFindings((v) => !v)}
                      aria-pressed={onlyOpenFindings}
                      data-testid="scribe-filter-open-findings"
                    >
                      {onlyOpenFindings ? 'Open findings only' : 'Filter open findings'}
                    </Button>
                    <Button
                      kind="primary"
                      disabled={busy || !overview.settings.enabled}
                      onClick={() => {
                        if (!showStartForm) applyDefaultInactivityToStartForm();
                        setShowStartForm((v) => !v);
                      }}
                      data-testid="scribe-start-toggle"
                    >
                      {showStartForm ? 'Hide form' : 'Start a scribe'}
                    </Button>
                  </div>
                </div>

                {!overview.settings.enabled && (
                  <p className={settingsHelp} data-testid="scribe-disabled-note">
                    Scribe is currently turned off. Turn on Enable Scribe above to start a new scribe.
                  </p>
                )}

                {showStartForm && (
                  <div className="rounded-lg border border-surface-1 bg-ctp-mantle p-3 flex flex-col gap-2.5" data-testid="scribe-start-form">
                    <div className="text-xs font-semibold text-ctp-text">Start a scribe</div>

                    {overview.exampleBriefs.length > 0 && (
                      <div>
                        <label htmlFor="scribe-start-template" className={settingsLabel}>Fill from example brief</label>
                        <select
                          id="scribe-start-template"
                          className={`${SELECT_CLASS} w-full`}
                          defaultValue=""
                          onChange={(e) => {
                            const found = overview.exampleBriefs.find((b) => b.id === e.target.value);
                            if (found) applyBriefToStartForm(found);
                          }}
                          data-testid="scribe-start-template"
                        >
                          <option value="">Choose an example brief…</option>
                          {overview.exampleBriefs.map((b) => (
                            <option key={b.id} value={b.id}>{b.title}</option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div>
                      <label htmlFor="scribe-start-title" className={settingsLabel}>Title (optional)</label>
                      <input
                        id="scribe-start-title"
                        className={`${settingsInput} w-full`}
                        placeholder="Short label for this scribe"
                        value={startTitle}
                        disabled={busy}
                        onChange={(e) => setStartTitle(e.target.value)}
                        data-testid="scribe-start-title"
                      />
                    </div>

                    <div>
                      <div className={settingsLabel}>Targets</div>
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          aria-label="Target type"
                          className={`${SELECT_CLASS}`}
                          value={targetKind}
                          onChange={(e) => {
                            const nextKind = e.target.value as ScribeTarget['kind'];
                            setTargetKind(nextKind);
                            if (nextKind === 'agent') setTargetValue(overview.targetOptions.agents[0]?.id ?? '');
                            else if (nextKind === 'project') setTargetValue(overview.targetOptions.projects[0]?.id ?? '');
                            else if (nextKind === 'machine') setTargetValue(overview.targetOptions.machines[0]?.machineId ?? '');
                            else setTargetValue('');
                          }}
                          data-testid="scribe-target-kind"
                        >
                          <option value="all_readable">All readable</option>
                          <option value="agent">Local agent</option>
                          <option value="project">Project</option>
                          <option value="machine">Remote computer</option>
                        </select>

                        {targetKind === 'agent' && (
                          <select
                            aria-label="Select local agent"
                            className={`${SELECT_CLASS}`}
                            value={targetValue}
                            onChange={(e) => setTargetValue(e.target.value)}
                            data-testid="scribe-target-value"
                          >
                            {overview.targetOptions.agents.length === 0 && <option value="">No local agents</option>}
                            {overview.targetOptions.agents.map((a) => (
                              <option key={a.id} value={a.id}>{a.name} ({a.projectName})</option>
                            ))}
                          </select>
                        )}

                        {targetKind === 'project' && (
                          <select
                            aria-label="Select project"
                            className={`${SELECT_CLASS}`}
                            value={targetValue}
                            onChange={(e) => setTargetValue(e.target.value)}
                            data-testid="scribe-target-value"
                          >
                            {overview.targetOptions.projects.length === 0 && <option value="">No projects</option>}
                            {overview.targetOptions.projects.map((p) => (
                              <option key={p.id} value={p.id}>{p.name}</option>
                            ))}
                          </select>
                        )}

                        {targetKind === 'machine' && (
                          <select
                            aria-label="Select remote computer"
                            className={`${SELECT_CLASS}`}
                            value={targetValue}
                            onChange={(e) => setTargetValue(e.target.value)}
                            data-testid="scribe-target-value"
                          >
                            {overview.targetOptions.machines.length === 0 && <option value="">No paired computers</option>}
                            {overview.targetOptions.machines.map((m) => (
                              <option key={m.machineId} value={m.machineId}>
                                {m.name}{m.online ? '' : ' (offline)'}
                              </option>
                            ))}
                          </select>
                        )}

                        <Button kind="ghost" disabled={busy} onClick={addStartTarget} data-testid="scribe-add-target">
                          Add target
                        </Button>
                      </div>

                      {startTargets.length > 0 && (
                        <ul className="mt-1.5 flex flex-wrap gap-1.5" data-testid="scribe-selected-targets">
                          {startTargets.map((t) => {
                            const key = targetKey(t);
                            return (
                              <li key={key} className="inline-flex items-center gap-1.5 rounded border border-surface-1 px-2 py-0.5 text-xs text-ctp-text">
                                <span>
                                  {targetDisplayName(
                                    t,
                                    overview.targetOptions.agents,
                                    overview.targetOptions.projects,
                                    overview.targetOptions.machines,
                                  )}
                                </span>
                                <button
                                  type="button"
                                  className="text-ctp-overlay1 hover:text-ctp-text cursor-pointer"
                                  aria-label={`Remove target ${key}`}
                                  onClick={() => removeStartTarget(key)}
                                >
                                  ×
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>

                    <div>
                      <label htmlFor="scribe-start-brief" className={settingsLabel}>Brief</label>
                      <textarea
                        id="scribe-start-brief"
                        className={`${settingsTextArea} min-h-[76px]`}
                        placeholder="Describe what this scribe should watch and look for"
                        value={startBrief}
                        disabled={busy}
                        onChange={(e) => setStartBrief(e.target.value)}
                        data-testid="scribe-start-brief"
                      />
                    </div>

                    <div>
                      <label htmlFor="scribe-start-goals" className={settingsLabel}>Optional goals (one per line)</label>
                      <textarea
                        id="scribe-start-goals"
                        className={`${settingsTextArea} min-h-[52px]`}
                        placeholder="Focus items or hypotheses to track"
                        value={startGoals}
                        disabled={busy}
                        onChange={(e) => setStartGoals(e.target.value)}
                        data-testid="scribe-start-goals"
                      />
                    </div>

                    <div className="grid grid-cols-3 gap-3">
                      <div>
                        <label htmlFor="scribe-start-duration" className={settingsLabel}>Expiry</label>
                        <select
                          id="scribe-start-duration"
                          className={`${SELECT_CLASS} w-full`}
                          value={String(startDurationMinutes)}
                          disabled={busy}
                          onChange={(e) => setStartDurationMinutes(Number(e.target.value))}
                          data-testid="scribe-start-duration"
                        >
                          {DURATION_OPTIONS.map((opt) => (
                            <option key={opt.minutes} value={String(opt.minutes)}>{opt.label}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor="scribe-start-wake-mode" className={settingsLabel}>Wake policy</label>
                        <select
                          id="scribe-start-wake-mode"
                          className={`${SELECT_CLASS} w-full`}
                          value={startWakeMode}
                          disabled={busy}
                          onChange={(e) => setStartWakeMode(e.target.value as ScribeWakeMode)}
                          data-testid="scribe-start-wake-mode"
                        >
                          <option value="coalesce">Batched on activity</option>
                          <option value="interval">Periodic check</option>
                        </select>
                      </div>
                      <div>
                        {startWakeMode === 'coalesce' ? (
                          <>
                            <label htmlFor="scribe-start-coalesce" className={settingsLabel}>Batch window (sec)</label>
                            <input
                              id="scribe-start-coalesce"
                              type="number"
                              min={10}
                              max={600}
                              className={`${settingsInput} w-full`}
                              value={startCoalesceSeconds}
                              disabled={busy}
                              onChange={(e) => setStartCoalesceSeconds(e.target.value)}
                              data-testid="scribe-start-coalesce"
                            />
                          </>
                        ) : (
                          <>
                            <label htmlFor="scribe-start-interval" className={settingsLabel}>Interval (min)</label>
                            <input
                              id="scribe-start-interval"
                              type="number"
                              min={1}
                              max={1440}
                              className={`${settingsInput} w-full`}
                              value={startIntervalMinutes}
                              disabled={busy}
                              onChange={(e) => setStartIntervalMinutes(e.target.value)}
                              data-testid="scribe-start-interval"
                            />
                          </>
                        )}
                      </div>
                    </div>

                    <div className="pt-1 border-t border-surface-0 flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-ctp-text">Inactivity alert</span>
                        <Toggle
                          aria-label="Enable inactivity alert for new scribe"
                          checked={startAlertEnabled}
                          disabled={busy}
                          onChange={setStartAlertEnabled}
                          data-testid="scribe-start-alert-enabled"
                        />
                      </div>
                      {startAlertEnabled && (
                        <div className="grid grid-cols-3 gap-3 items-end">
                          <div>
                            <label htmlFor="scribe-start-alert-kind" className={settingsLabel}>Condition</label>
                            <select
                              id="scribe-start-alert-kind"
                              className={`${SELECT_CLASS} w-full`}
                              value={startAlertKind}
                              disabled={busy}
                              onChange={(e) => setStartAlertKind(e.target.value as ScribeInactivityAlertKind)}
                              data-testid="scribe-start-alert-kind"
                            >
                              {INACTIVITY_KINDS.map((kind) => (
                                <option key={kind} value={kind}>{formatInactivityKindLabel(kind)}</option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label htmlFor="scribe-start-alert-minutes" className={settingsLabel}>Minutes</label>
                            <input
                              id="scribe-start-alert-minutes"
                              type="number"
                              min={1}
                              max={10080}
                              className={`${settingsInput} w-full`}
                              value={startAlertMinutes}
                              disabled={busy}
                              onChange={(e) => setStartAlertMinutes(e.target.value)}
                              data-testid="scribe-start-alert-minutes"
                            />
                          </div>
                          <div className="flex items-center justify-between gap-2 pb-1">
                            <span className="text-xs text-ctp-subtext1">Host offline notice</span>
                            <Toggle
                              aria-label="Notify on host offline for new scribe"
                              checked={startAlertHostOffline}
                              disabled={busy}
                              onChange={setStartAlertHostOffline}
                            />
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 pt-1">
                      <Button kind="primary" disabled={busy || !overview.settings.enabled} onClick={submitStartScribe} data-testid="scribe-start-submit">
                        Start scribe
                      </Button>
                      <Button kind="quiet" disabled={busy} onClick={() => setShowStartForm(false)} data-testid="scribe-start-cancel">
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}

                {filteredScribes.length === 0 ? (
                  <p className={settingsHelp} data-testid="scribe-empty-list">
                    {onlyOpenFindings
                      ? 'No scribes currently have open findings.'
                      : 'No scribes yet. Start one above or ask the Dispatcher to watch an agent or wave.'}
                  </p>
                ) : (
                  <div className="flex flex-col gap-2.5" data-testid="scribe-card-list">
                    {filteredScribes.map((scribe) => (
                      <ScribeCard
                        key={scribe.id}
                        scribe={scribe}
                        onUpdate={handleUpdateScribe}
                        onExtend={handleExtendScribe}
                        onStop={handleStopScribe}
                        onUpdateFinding={handleUpdateFinding}
                      />
                    ))}
                  </div>
                )}
              </div>
            </SettingsBlock>

            {statusNote && (
              <p className={`${settingsHelp} mt-1.5`} role="status" data-testid="scribe-status-note">
                {statusNote}
              </p>
            )}
            {actionError && (
              <p className={`${settingsError} mt-1.5`} role="alert" data-testid="scribe-action-error">
                {actionError}
              </p>
            )}
          </>
        )}

        {/* Clear raw / episodes confirmation dialog: open findings are never deleted unless explicitly confirmed */}
        <Modal
          open={clearDialog !== null}
          onClose={() => {
            setClearDialog(null);
            setConfirmDeleteFindings(false);
          }}
          title={clearDialog?.raw ? 'Clear raw scribe logs?' : 'Clear scribe episodes?'}
        >
          <div data-testid="scribe-clear-dialog">
            <p className="text-sm text-ctp-subtext1 mb-3">
              {clearDialog?.raw
                ? 'This deletes stored raw event logs for all scribes. Open findings are kept.'
                : 'This deletes stored episode logs for all scribes. Open findings are kept.'}
            </p>
            {overview && overview.storage.openFindingsCount > 0 && (
              <label className="flex items-center gap-2 text-xs text-ctp-text mb-4 cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmDeleteFindings}
                  onChange={(e) => setConfirmDeleteFindings(e.target.checked)}
                  data-testid="scribe-clear-confirm-findings"
                />
                <span>
                  Also delete {overview.storage.openFindingsCount} open {overview.storage.openFindingsCount === 1 ? 'finding' : 'findings'} (cannot be undone)
                </span>
              </label>
            )}
            <div className="flex items-center justify-end gap-2">
              <Button
                kind="quiet"
                onClick={() => {
                  setClearDialog(null);
                  setConfirmDeleteFindings(false);
                }}
                data-testid="scribe-clear-cancel"
              >
                Cancel
              </Button>
              <Button
                kind="danger-solid"
                onClick={confirmClearStorage}
                data-testid="scribe-clear-confirm"
              >
                {confirmDeleteFindings ? 'Clear data and open findings' : 'Clear'}
              </Button>
            </div>
          </div>
        </Modal>

        <ConfirmDestructiveAction
          open={confirmResetBriefs}
          title="Reset built-in example briefs?"
          description="This restores the four starter briefs to their defaults. Custom briefs you created stay."
          confirmLabel="Reset built-ins"
          onCancel={() => setConfirmResetBriefs(false)}
          onConfirm={() => {
            setConfirmResetBriefs(false);
            void runMutation(async () => {
              await window.clubhouse.scribe.resetBriefs();
              await reload();
            }, 'Built-in example briefs restored.');
          }}
        />
      </SettingsSection>
    </div>
  );
}
