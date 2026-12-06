/**
 * Individual Scribe card (#4756, docs/scribe.md §8.2).
 *
 * Available in all builds (never gated on debug mode). Displays targets,
 * editable brief and optional goals, status and latest episode headline,
 * expiry with Extend and Stop now controls, inactivity alert state (including
 * distinct host_offline state), direct spend summary (unknown when absent,
 * never 0), and findings with working Close and Dismiss actions.
 */

import { useEffect, useState, type ReactNode } from 'react';
import {
  formatEvidenceSummary,
  formatFindingConfidenceLabel,
  formatInactivityKindLabel,
  formatScribeDurationMinutes,
  formatScribeExpiry,
  formatScribeSpend,
  formatScribeStatusLabel,
  type ScribeCardItem,
  type ScribeFindingStatus,
  type ScribeFindingView,
  type UpdateScribeUiPatch,
} from '../../../shared/scribe-ui';
import { Button } from '../../components/Button';
import { settingsError, settingsHelp, settingsInput, settingsLabel, settingsTextArea } from '../settings/SettingsLayout';
import { formatAgo } from '../agents/states/format';

const EXTEND_CHOICES = [
  { minutes: 60, label: '+1 hour' },
  { minutes: 240, label: '+4 hours' },
  { minutes: 24 * 60, label: '+24 hours' },
] as const;

function CardDetailRow({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div className="flex items-baseline gap-3 py-1 text-xs" data-testid={testId}>
      <span className="w-[104px] flex-shrink-0 text-ctp-overlay1">{label}</span>
      <div className="min-w-0 flex-1 text-ctp-text break-words">{children}</div>
    </div>
  );
}

function FindingRow({
  finding,
  busy,
  onSetStatus,
}: {
  finding: ScribeFindingView;
  busy: boolean;
  onSetStatus: (findingId: string, status: ScribeFindingStatus) => Promise<void>;
}) {
  const open = finding.status === 'open';
  const recurrenceText = finding.recurrenceCount === 1 ? '1 occurrence' : `${finding.recurrenceCount} occurrences`;

  return (
    <li
      className="py-2 border-t border-surface-0 first:border-t-0"
      data-testid={`scribe-finding-${finding.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
            <span className="font-medium text-ctp-text">{finding.title}</span>
            <span
              className="text-ctp-subtext0 border border-surface-1 rounded px-1.5 py-px text-[11px]"
              data-testid={`scribe-finding-confidence-${finding.id}`}
            >
              {formatFindingConfidenceLabel(finding.confidence)}
            </span>
            <span className="text-ctp-overlay1">n = {finding.sampleSize}</span>
            <span className="text-ctp-overlay1">{recurrenceText}</span>
            {!open && (
              <span className="text-ctp-overlay1" data-testid={`scribe-finding-status-${finding.id}`}>
                {finding.status === 'closed' ? 'Closed' : 'Dismissed'}
              </span>
            )}
          </div>
          <p className="text-xs text-ctp-subtext1 mt-1">{finding.summary}</p>
          <p className={`${settingsHelp} mt-1`} data-testid={`scribe-finding-evidence-${finding.id}`}>
            {formatEvidenceSummary(finding.evidenceRefs)}
          </p>
        </div>
        {open && (
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <Button
              kind="ghost"
              disabled={busy}
              onClick={() => void onSetStatus(finding.id, 'closed')}
              data-testid={`scribe-finding-close-${finding.id}`}
            >
              Close
            </Button>
            <Button
              kind="quiet"
              disabled={busy}
              onClick={() => void onSetStatus(finding.id, 'dismissed')}
              data-testid={`scribe-finding-dismiss-${finding.id}`}
            >
              Dismiss
            </Button>
          </div>
        )}
      </div>
    </li>
  );
}

export interface ScribeCardProps {
  scribe: ScribeCardItem;
  nowMs?: number;
  onUpdate: (scribeId: string, patch: UpdateScribeUiPatch) => Promise<void>;
  onExtend: (scribeId: string, addMinutes: number) => Promise<void>;
  onStop: (scribeId: string) => Promise<void>;
  onUpdateFinding: (findingId: string, status: ScribeFindingStatus) => Promise<void>;
}

export function ScribeCard({
  scribe,
  nowMs,
  onUpdate,
  onExtend,
  onStop,
  onUpdateFinding,
}: ScribeCardProps) {
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(scribe.title);
  const [briefDraft, setBriefDraft] = useState(scribe.brief);
  const [goalsDraft, setGoalsDraft] = useState(scribe.goals.join('\n'));
  const [extendMinutes, setExtendMinutes] = useState<number>(240);
  const [showResolvedFindings, setShowResolvedFindings] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) {
      setTitleDraft(scribe.title);
      setBriefDraft(scribe.brief);
      setGoalsDraft(scribe.goals.join('\n'));
    }
  }, [editing, scribe.title, scribe.brief, scribe.goals]);

  const effectiveNow = nowMs ?? Date.now();
  const isActive = scribe.status === 'active' || scribe.status === 'paused';
  const expiry = formatScribeExpiry(scribe.expiresAt, effectiveNow, scribe.uiStatus);
  const spend = formatScribeSpend(scribe.spend);

  const openFindings = scribe.findings.filter((f) => f.status === 'open');
  const resolvedCount = scribe.findings.length - openFindings.length;
  const visibleFindings = showResolvedFindings ? scribe.findings : openFindings;

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      // telemetry-exempt: user-initiated Scribe card action error surfaced inline via role="alert"
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveBriefEdit = async () => {
    const trimmedBrief = briefDraft.trim();
    if (!trimmedBrief) {
      setError('Enter a brief before saving.');
      return;
    }
    const goals = goalsDraft
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    await runAction(async () => {
      await onUpdate(scribe.id, {
        title: titleDraft.trim() || trimmedBrief.slice(0, 80),
        brief: trimmedBrief,
        goals,
      });
      setEditing(false);
    });
  };

  const nextDueWait = scribe.inactivityStatus.activeWaits
    .filter((w) => w.pausedAt === undefined)
    .sort((a, b) => a.dueAt - b.dueAt)[0];

  const quietMinutesElapsed = nextDueWait
    ? Math.max(0, Math.floor((effectiveNow - nextDueWait.startedAt) / 60_000))
    : null;

  return (
    <article
      className="rounded-lg border border-surface-1 bg-ctp-mantle p-3"
      data-testid={`scribe-card-${scribe.id}`}
      aria-label={scribe.title}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-surface-0">
        <div className="min-w-0 flex items-center gap-2">
          <h4 className="text-[13px] font-semibold text-ctp-text truncate">{scribe.title}</h4>
          <span
            className="text-xs text-ctp-subtext0"
            data-testid={`scribe-status-${scribe.id}`}
          >
            {formatScribeStatusLabel(scribe.uiStatus)}
          </span>
          <span className="text-xs text-ctp-overlay1" data-testid={`scribe-passes-${scribe.id}`}>
            {scribe.lastPass === 0 ? 'No passes yet' : scribe.lastPass === 1 ? '1 pass' : `${scribe.lastPass} passes`}
          </span>
        </div>

        {isActive && (
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <select
              aria-label={`Extend duration for ${scribe.title}`}
              className={`${settingsInput} w-auto`}
              value={String(extendMinutes)}
              disabled={busy}
              onChange={(e) => setExtendMinutes(Number(e.target.value))}
              data-testid={`scribe-extend-select-${scribe.id}`}
            >
              {EXTEND_CHOICES.map((choice) => (
                <option key={choice.minutes} value={String(choice.minutes)}>
                  {choice.label}
                </option>
              ))}
            </select>
            <Button
              kind="ghost"
              disabled={busy}
              onClick={() => void runAction(() => onExtend(scribe.id, extendMinutes))}
              data-testid={`scribe-extend-${scribe.id}`}
            >
              Extend
            </Button>
            <Button
              kind="danger"
              disabled={busy}
              onClick={() => void runAction(() => onStop(scribe.id))}
              data-testid={`scribe-stop-${scribe.id}`}
            >
              Stop now
            </Button>
          </div>
        )}
      </div>

      <div className="pt-1.5 divide-y divide-surface-0/50">
        <CardDetailRow label="Targets" testId={`scribe-targets-${scribe.id}`}>
          {scribe.targetLabels.length > 0 ? scribe.targetLabels.join(', ') : 'None configured'}
        </CardDetailRow>

        <CardDetailRow label="Brief" testId={`scribe-brief-${scribe.id}`}>
          {editing ? (
            <div className="flex flex-col gap-2 py-0.5" data-testid={`scribe-edit-form-${scribe.id}`}>
              <div>
                <label htmlFor={`scribe-title-input-${scribe.id}`} className={settingsLabel}>Title</label>
                <input
                  id={`scribe-title-input-${scribe.id}`}
                  className={`${settingsInput} w-full`}
                  value={titleDraft}
                  disabled={busy}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  data-testid={`scribe-title-input-${scribe.id}`}
                />
              </div>
              <div>
                <label htmlFor={`scribe-brief-input-${scribe.id}`} className={settingsLabel}>Brief</label>
                <textarea
                  id={`scribe-brief-input-${scribe.id}`}
                  className={`${settingsTextArea} min-h-[72px]`}
                  value={briefDraft}
                  disabled={busy}
                  onChange={(e) => setBriefDraft(e.target.value)}
                  data-testid={`scribe-brief-input-${scribe.id}`}
                />
              </div>
              <div>
                <label htmlFor={`scribe-goals-input-${scribe.id}`} className={settingsLabel}>Goals (one per line)</label>
                <textarea
                  id={`scribe-goals-input-${scribe.id}`}
                  className={`${settingsTextArea} min-h-[56px]`}
                  value={goalsDraft}
                  disabled={busy}
                  onChange={(e) => setGoalsDraft(e.target.value)}
                  data-testid={`scribe-goals-input-${scribe.id}`}
                />
              </div>
              <div className="flex items-center gap-1.5">
                <Button kind="primary" disabled={busy} onClick={() => void saveBriefEdit()} data-testid={`scribe-brief-save-${scribe.id}`}>
                  Save
                </Button>
                <Button
                  kind="quiet"
                  disabled={busy}
                  onClick={() => {
                    setEditing(false);
                    setError(null);
                  }}
                  data-testid={`scribe-brief-cancel-${scribe.id}`}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              <div className="flex items-start justify-between gap-2">
                <span className="text-ctp-text">{scribe.brief || 'No brief recorded'}</span>
                {isActive && (
                  <Button
                    kind="quiet"
                    disabled={busy}
                    onClick={() => setEditing(true)}
                    data-testid={`scribe-edit-brief-${scribe.id}`}
                  >
                    Edit
                  </Button>
                )}
              </div>
              {scribe.goals.length > 0 && (
                <ul className="list-disc pl-4 text-ctp-subtext1 space-y-0.5" data-testid={`scribe-goals-${scribe.id}`}>
                  {scribe.goals.map((goal, idx) => (
                    <li key={`${idx}-${goal}`}>{goal}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </CardDetailRow>

        <CardDetailRow label="Latest episode" testId={`scribe-latest-episode-${scribe.id}`}>
          {scribe.latestEpisode ? (
            <span>
              Pass {scribe.latestEpisode.pass} · {scribe.latestEpisode.summary}{' '}
              <span className="text-ctp-overlay1">({formatAgo(scribe.latestEpisode.ts, effectiveNow)})</span>
            </span>
          ) : (
            <span className="text-ctp-overlay1">No episode recorded yet</span>
          )}
        </CardDetailRow>

        <CardDetailRow label="Expiry" testId={`scribe-expiry-${scribe.id}`}>
          <span>{expiry.countdown}</span>
          {expiry.timestamp && <span className="text-ctp-overlay1"> ({expiry.timestamp})</span>}
        </CardDetailRow>

        <CardDetailRow label="Inactivity alert" testId={`scribe-inactivity-${scribe.id}`}>
          <div className="flex flex-col gap-1">
            {scribe.inactivityStatus.hostOffline.length > 0 && (
              <div className="text-ctp-error" data-testid={`scribe-host-offline-${scribe.id}`}>
                Host offline ({scribe.inactivityStatus.hostOffline.map((h) => h.deviceName).join(', ')}) · host_offline
              </div>
            )}
            {scribe.inactivityStatus.rules.length > 0 ? (
              <span>
                {scribe.inactivityStatus.rules
                  .map((rule) => `${formatInactivityKindLabel(rule.kind)} after ${formatScribeDurationMinutes(rule.thresholdMinutes)}`)
                  .join(', ')}
              </span>
            ) : (
              <span className="text-ctp-overlay1">Not configured</span>
            )}
            <span className="text-ctp-overlay1">
              {quietMinutesElapsed !== null
                ? `Quiet for ${formatScribeDurationMinutes(quietMinutesElapsed)}`
                : scribe.inactivityStatus.lastActivityAt
                  ? `Last activity ${formatAgo(scribe.inactivityStatus.lastActivityAt, effectiveNow)}`
                  : 'No activity recorded yet'}
            </span>
          </div>
        </CardDetailRow>

        <CardDetailRow label="Spend" testId={`scribe-spend-${scribe.id}`}>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5">
            <span>{spend.turns}</span>
            <span data-testid={`scribe-spend-input-${scribe.id}`}>Input {spend.input}</span>
            <span data-testid={`scribe-spend-output-${scribe.id}`}>Output {spend.output}</span>
            <span className="text-ctp-overlay1" data-testid={`scribe-spend-cached-${scribe.id}`}>Cached {spend.cachedInput}</span>
            <span className="text-ctp-overlay1" data-testid={`scribe-spend-reasoning-${scribe.id}`}>Reasoning {spend.reasoning}</span>
          </div>
        </CardDetailRow>
      </div>

      <div className="mt-2 pt-2 border-t border-surface-0" data-testid={`scribe-findings-${scribe.id}`}>
        <div className="flex items-center justify-between gap-2 mb-1">
          <span className="text-xs font-semibold text-ctp-subtext1">
            Findings ({openFindings.length} open{resolvedCount > 0 ? `, ${resolvedCount} resolved` : ''})
          </span>
          {resolvedCount > 0 && (
            <Button
              kind="quiet"
              onClick={() => setShowResolvedFindings((v) => !v)}
              data-testid={`scribe-toggle-resolved-${scribe.id}`}
            >
              {showResolvedFindings ? 'Open only' : `Show resolved (${resolvedCount})`}
            </Button>
          )}
        </div>
        {visibleFindings.length === 0 ? (
          <p className={settingsHelp}>No open findings from this scribe.</p>
        ) : (
          <ul>
            {visibleFindings.map((finding) => (
              <FindingRow
                key={finding.id}
                finding={finding}
                busy={busy}
                onSetStatus={(findingId, status) => runAction(() => onUpdateFinding(findingId, status))}
              />
            ))}
          </ul>
        )}
      </div>

      {error && (
        <p className={`${settingsError} mt-2`} role="alert" data-testid={`scribe-card-error-${scribe.id}`}>
          {error}
        </p>
      )}
    </article>
  );
}
