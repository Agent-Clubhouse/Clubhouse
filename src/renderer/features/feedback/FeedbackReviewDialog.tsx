import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import { Modal } from '../../components/Modal';
import { FEEDBACK_DIAGNOSTICS, type FeedbackCaptureResult, type FeedbackDiagnosticLine, type FeedbackDiagnosticsOutcome, type FeedbackShot, type FeedbackStatus } from '../../../shared/feedback-types';
import { savedReportsNeedSend, useFeedbackStore, type FeedbackReopened } from '../../stores/feedbackStore';
import { useUIStore } from '../../stores/uiStore';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { compositeAnnotatedPng, type Stroke } from './annotation';
import { ScreenshotAnnotator } from './ScreenshotAnnotator';

interface Props {
  draft: FeedbackCaptureResult;
  /** Set when this draft replaced one whose enrollment changed: what it keeps. */
  reopened?: FeedbackReopened | null;
  onClose: () => void;
}

type Phase = 'review' | 'sending' | 'saved';

/** A scene code for the report: the current Clubhouse tab, never user text. */
function currentScene(): string {
  const tab = useUIStore.getState().explorerTab;
  return typeof tab === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(tab) ? tab : 'app';
}

/** The windows captured, falling back to the single preview from an older main. */
function shotsOf(draft: FeedbackCaptureResult): FeedbackShot[] {
  if (draft.shots?.length) return draft.shots;
  return draft.preview ? [{ shotId: '', label: 'This window', preview: draft.preview }] : [];
}

/** One diagnostic line as the reporter reads it: every field that would be sent. */
function diagnosticLineText(line: FeedbackDiagnosticLine): string {
  const attrs = Object.entries(line.attrs ?? {}).map(([key, value]) => `${key}=${value}`).join(' ');
  return `${new Date(line.at).toLocaleTimeString()} ${line.level} ${line.ns} ${line.event}${attrs && ` ${attrs}`}`;
}

const NO_DIAGNOSTICS_TEXT = {
  no_lines: 'No recent diagnostics to include.',
  collection_failed: 'Recent diagnostics could not be read, so none are included.',
  no_review: 'No diagnostics were reviewed for this report, so none are included.',
  not_connected: 'Diagnostics weren\'t queued because feedback isn\'t connected.',
} as const;

function diagnosticsOutcomeText(outcome: FeedbackDiagnosticsOutcome): string {
  if (outcome.status === 'attached') return `Diagnostics attached to this report (${outcome.lines} ${outcome.lines === 1 ? 'line' : 'lines'}).`;
  if (outcome.status === 'queued') return `Diagnostics queued to send (${outcome.lines} ${outcome.lines === 1 ? 'line' : 'lines'}).`;
  return outcome.status === 'left_out' ? 'Diagnostics left out.' : NO_DIAGNOSTICS_TEXT[outcome.reason];
}

/** States that still hold the enrollment's credential, so delivery only needs the network. */
const DELIVERS_WHEN_REACHABLE: ReadonlySet<FeedbackStatus['state']> = new Set(['connected', 'offline', 'checking', 'stopped']);

/** Where a saved report stands. In any other state it can't go until a new connection is made. */
function savedText(status: FeedbackStatus | null): string {
  // Bound to a connection that can't come back, so it's held once a new one is made.
  if (status && savedReportsNeedSend(status.notice)) {
    const connect = status.notice === 'connection-uncertain' ? 'Connect again' : 'Connect with a new invitation';
    return `Saved on this computer, but it can't be sent yet. ${connect} in Settings, Feedback, then send it from there.`;
  }
  const waiting = status !== null && (status.notice !== null || !DELIVERS_WHEN_REACHABLE.has(status.state));
  return waiting
    ? 'Saved. It\'s queued on this computer and waits until Clubhouse is connected again.'
    : 'Saved. It\'s queued on this computer and is sent as soon as Clubhouse can reach the server.';
}

/**
 * Review a captured screenshot before it leaves the computer: preview, notes, and Send,
 * "Send without screenshot" or Cancel. After sending it shows "Saved" (queued on this
 * computer), then "Received" once the server acknowledges the report.
 */
export function FeedbackReviewDialog({ draft, reopened = null, onClose }: Props) {
  const reopenDraft = useFeedbackStore((s) => s.reopenDraft);
  const [notes, setNotes] = useState(reopened?.notes ?? '');
  const [phase, setPhase] = useState<Phase>('review');
  const [reportId, setReportId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [includeCorrelation, setIncludeCorrelation] = useState(reopened?.includeCorrelation ?? true);
  const [includeDiagnostics, setIncludeDiagnostics] = useState(reopened?.includeDiagnostics ?? true);
  const [outcome, setOutcome] = useState<FeedbackDiagnosticsOutcome | null>(null);
  const [earlierMayDeliver, setEarlierMayDeliver] = useState(false);
  const diagnostics = draft.diagnostics;
  const received = useFeedbackStore((s) => (reportId ? s.status?.received.includes(reportId) === true : false));
  const saved = useFeedbackStore((s) => savedText(s.status));
  const shots = shotsOf(draft);
  const [shotIndex, setShotIndex] = useState(0);
  // Ink is per window: switching windows keeps each one's drawing.
  const [inkByShot, setInkByShot] = useState<Stroke[][]>([]);
  const shot = shots[shotIndex] ?? null;
  const strokes = inkByShot[shotIndex] ?? [];
  const setStrokes = useCallback((next: Stroke[]) => {
    setInkByShot((all) => { const copy = [...all]; copy[shotIndex] = next; return copy; });
  }, [shotIndex]);
  const hasScreenshot = shot !== null;
  // The first Send fixes the window in main, so another can't be chosen after it, however it ended.
  const [sendTried, setSendTried] = useState(false);
  const windowLocked = phase === 'sending' || sendTried;

  // Ink belongs to one capture: a new capture starts clean.
  useEffect(() => { setInkByShot([]); setShotIndex(0); }, [draft.draftId]);

  const onShotKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step || windowLocked) return;
    e.preventDefault();
    const next = (shotIndex + step + shots.length) % shots.length;
    setShotIndex(next);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
  };

  const cancel = useCallback(() => {
    if (phase === 'review') void window.clubhouse.feedback.cancel(draft.draftId);
    onClose();
  }, [phase, draft.draftId, onClose]);

  // Esc and the backdrop can't discard a note or a drawing (feedback composer contract, section 2). Cancel is the explicit way.
  const holdsWork = notes.trim() !== '' || inkByShot.some((ink) => ink.length > 0) || reopened?.carriedMarks === true;
  const dismiss = phase === 'review' && holdsWork ? (): void => undefined : cancel;

  const send = async (includeScreenshot: boolean) => {
    setPhase('sending');
    setSendTried(true);
    setError(null);
    try {
      // The drawing is baked into the capture at full size; main checks it fits the image it came from.
      // It goes with the image left out too: the edits are final either way. There, a failed
      // composite can't stop the note, and sending neither this nor noEdits drops the capture.
      const composite = shot && strokes.length > 0 ? compositeAnnotatedPng(shot.preview, strokes) : undefined;
      // A reopened draft's image has to come back too: main can't take no bytes to mean no newer marks.
      const annotatedPng = includeScreenshot
        ? await composite ?? (reopened ? shot?.preview.split(',')[1] : undefined)
        : await composite?.catch((): undefined => undefined); // telemetry-exempt: main drops the capture, and the note goes
      const result = await window.clubhouse.feedback.send({
        draftId: draft.draftId,
        notes,
        includeScreenshot,
        ...(draft.correlation && { includeCorrelation }),
        ...(diagnostics?.status === 'available' && { includeDiagnostics }),
        scene: currentScene(),
        ...(annotatedPng !== undefined && { annotatedPng }),
        ...(shot?.shotId && { shotId: shot.shotId }),
        // Main decides what this can keep: it never brings back a capture already dropped.
        ...(!includeScreenshot && shot?.shotId && !composite && { noEdits: true as const }),
      });
      if (result.status === 'enrollment-changed') {
        // Nothing was saved. A new report with new contents needs its own review and Send.
        const lostScreenshot = reopened?.lostScreenshot === true || (hasScreenshot && shotsOf(result.draft).length === 0);
        const carriedMarks = shotsOf(result.draft).length > 0 && (reopened?.carriedMarks === true || strokes.length > 0);
        reopenDraft(result.draft, { notes, includeCorrelation, includeDiagnostics, lostScreenshot, carriedMarks });
        return;
      }
      setReportId(result.id);
      setOutcome(result.diagnostics ?? null);
      setEarlierMayDeliver(result.earlierMayDeliver === true);
      setPhase('saved');
    } catch (err) {
      // telemetry-exempt: shown to the user; the reviewed draft is kept for a retry.
      setError(ipcErrorMessage(err));
      setPhase('review');
    }
  };

  return (
    <Modal open onClose={cancel} onDismiss={dismiss} busy={phase === 'sending'} title="Send feedback" width="w-[560px]">
      {(requestClose) => <div className="px-5 pb-5 pt-3 space-y-3" data-testid="feedback-review">
        {phase === 'saved' ? (
          <div className="space-y-3">
            <p className="text-sm text-ctp-text" role="status" data-testid="feedback-sent-state">
              {received ? 'Received. Thanks for the feedback.' : saved}
            </p>
            {earlierMayDeliver && (
              <p className="text-sm text-ctp-text" data-testid="feedback-both-may-deliver">
                Clubhouse couldn't confirm whether your earlier try was saved, so the developer may get both reports.
              </p>
            )}
            {outcome && <p className="text-xs text-ctp-subtext0" data-testid="feedback-diagnostics-outcome">{diagnosticsOutcomeText(outcome)}</p>}
            <div className="flex justify-end">
              <button type="button" onClick={onClose} className="px-3 py-1.5 text-sm rounded-md bg-surface-0 text-ctp-text hover:bg-surface-1">Close</button>
            </div>
          </div>
        ) : (
          <>
            {reopened && (
              <p className="text-sm text-ctp-text" role="status" data-testid="feedback-reopened">
                Your feedback connection changed, so nothing was sent. This is a new report with your note{shot ? ' and image' : ''}. Check what it includes below, then choose Send.
              </p>
            )}
            {shots.length > 1 && (
              <div className="flex gap-2 overflow-x-auto" role="radiogroup" aria-label="Window to send" onKeyDown={onShotKey} data-testid="feedback-shots">
                {shots.map((s, i) => (
                  <button
                    key={s.shotId || i}
                    type="button"
                    role="radio"
                    aria-checked={i === shotIndex}
                    // Roving tabindex: one Tab stop for the group, arrows move between windows.
                    tabIndex={i === shotIndex ? 0 : -1}
                    disabled={windowLocked}
                    onClick={() => setShotIndex(i)}
                    className={`flex-shrink-0 w-32 p-1 rounded-md border text-left focus-ring disabled:opacity-50 ${i === shotIndex ? 'border-ctp-accent bg-surface-0' : 'border-surface-1 hover:bg-surface-0'}`}
                    data-testid={`feedback-shot-${i}`}
                  >
                    <img src={s.preview} alt="" className="block w-full h-16 object-cover rounded-sm bg-ctp-base" draggable={false} />
                    <span className="block mt-1 text-xs text-ctp-subtext1 truncate" title={s.label}>{s.label}</span>
                  </button>
                ))}
              </div>
            )}
            {shot ? (
              <ScreenshotAnnotator key={shotIndex} src={shot.preview} strokes={strokes} onChange={setStrokes} disabled={phase === 'sending'} />
            ) : reopened?.lostScreenshot ? (
              <p className="text-sm text-ctp-text" role="status" data-testid="feedback-lost-screenshot">Your feedback connection changed, so this report no longer has its screenshot. To send one, close this and open a new report.</p>
            ) : (
              <p className="text-sm text-ctp-subtext0">{reopened ? 'This report has no screenshot.' : 'No screenshot could be taken. You can still send a note.'}</p>
            )}
            <label htmlFor="feedback-notes" className="block text-sm text-ctp-text">What happened?</label>
            <textarea
              id="feedback-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={2000}
              rows={4}
              placeholder="What you were doing, what you expected, what went wrong"
              className="w-full px-3 py-2 text-sm rounded-md bg-ctp-base border border-surface-1 text-ctp-text placeholder:text-ctp-placeholder focus-ring resize-none"
            />
            <p className="text-xs text-ctp-subtext0">
              Only Clubhouse windows are captured, and only the one you choose is sent. Links, email addresses and file paths in notes are removed before sending.
            </p>
            {draft.correlation && (
              <label className="block text-xs text-ctp-subtext0">
                <input type="checkbox" checked={includeCorrelation} disabled={phase === 'sending'} onChange={e => setIncludeCorrelation(e.target.checked)} />{' '}
                Include tracing references captured when feedback opened
                <span className="block mt-1">
                  {draft.correlation.traceCount} trace/span references
                  {draft.correlation.scope === 'incident' && `, ${draft.correlation.phoneCount} phone process, ${draft.correlation.hostCount} host process and ${draft.correlation.connectionCount} connections`}.
                  {' '}These contain no chat or network payloads and do not guarantee the tracing backend retained the traces.
                </span>
              </label>
            )}
            {diagnostics?.status === 'available' && (
              <div className="text-xs text-ctp-subtext0" data-testid="feedback-diagnostics">
                <label className="block">
                  <input type="checkbox" checked={includeDiagnostics} disabled={phase === 'sending'} onChange={e => setIncludeDiagnostics(e.target.checked)} />{' '}
                  Include recent diagnostics
                </label>
                <span className="block mt-1">
                  Connection, agent and chat events from the last {FEEDBACK_DIAGNOSTICS.windowMinutes} minutes, with no messages, paths or chat content.
                  {' '}{draft.diagnosticsInReport
                    ? 'They are saved and sent with this report.'
                    : `They are sent separately from this report and kept for ${FEEDBACK_DIAGNOSTICS.retentionDays} days, even if the report is deleted. They can be lost if Clubhouse quits before they are sent.`}
                </span>
                <details className="mt-1">
                  <summary className="cursor-pointer">Show {diagnostics.lines.length} {diagnostics.lines.length === 1 ? 'line' : 'lines'}{diagnostics.dropped > 0 && ` (${diagnostics.dropped} older left out)`}</summary>
                  <ul className="mt-1 max-h-32 overflow-y-auto font-mono break-all" data-testid="feedback-diagnostics-lines">
                    {diagnostics.lines.map((line, i) => <li key={i}>{diagnosticLineText(line)}</li>)}
                  </ul>
                </details>
              </div>
            )}
            {diagnostics?.status === 'none' && (
              <p className="text-xs text-ctp-subtext0" data-testid="feedback-diagnostics-none">{NO_DIAGNOSTICS_TEXT[diagnostics.reason ?? 'no_lines']}</p>
            )}
            {error && <p className="text-sm text-ctp-error" role="alert" data-testid="feedback-error">{error}</p>}
            <div className="flex items-center justify-end gap-2">
              <button type="button" onClick={requestClose} disabled={phase === 'sending'} className="px-3 py-1.5 text-sm rounded-md text-ctp-subtext1 hover:text-ctp-text hover:bg-surface-0 disabled:opacity-50">
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void send(false)}
                disabled={phase === 'sending' || notes.trim() === ''}
                title={notes.trim() === '' ? 'Add a note to send without the screenshot' : undefined}
                className="px-3 py-1.5 text-sm rounded-md bg-surface-0 text-ctp-text hover:bg-surface-1 disabled:opacity-50"
              >
                Send without screenshot
              </button>
              <button
                type="button"
                onClick={() => void send(hasScreenshot)}
                disabled={phase === 'sending' || (!hasScreenshot && notes.trim() === '')}
                className="px-3 py-1.5 text-sm rounded-md bg-ctp-accent text-ctp-on-accent disabled:opacity-50"
              >
                {phase === 'sending' ? 'Sending…' : 'Send'}
              </button>
            </div>
          </>
        )}
      </div>}
    </Modal>
  );
}
