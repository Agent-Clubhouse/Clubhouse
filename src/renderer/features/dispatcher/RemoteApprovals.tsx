import { ImportAgentReview, ImportReview } from '../projects/ImportReview';
import { BrowserEvaluateReview } from '../agents/BrowserEvaluateReview';
import { DeleteAgentsReview } from '../agents/DeleteAgentsReview';
import { GrantChangeReviewCard } from '../agents/GrantRequestList';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MobileGrantAnswer } from '../../../shared/mobile-control';
import { Button } from '../../components/Button';
import { isRepeatClick, swallowHeldKey } from '../../utils/repeat-click';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { followerApprovalId, followerApprovalTime, isFollowerApprovalPending, useFollowerApprovals, type FollowerApproval } from './remoteApprovalRows';
import type { GrantRequest } from '../../../shared/grant-requests';
import { describeGrantRequests } from '../../stores/grantRequestStore';
import { connectionApprovalView, reviewApprovalView, type ConnectionApprovalView } from '../../../shared/approval-routing';
import { CONNECTION_SWITCHES, NEW_CONNECTION_DISABLED_TOOLS } from '../../../shared/connection-grants';

/** What each answer is called on its button. */
const ANSWER_LABELS: Record<MobileGrantAnswer, string> = { allow_once: 'Allow once', allow_lasting: 'Allow', decline: 'Decline' };

/**
 * "Laptop: docs-agent wants to run git_push, which needs: Push on docs." The
 * computer first, then the agent, then what it asks (#3354).
 */
export function approvalLine(item: FollowerApproval): string {
  if (!item.request) return `Waiting on ${item.pending.hostLabel}.`;
  const summary = item.request.summary;
  const asks = summary ? summary.charAt(0).toLowerCase() + summary.slice(1) : 'asks for a permission.';
  return `${item.machineName}: ${item.request.agent.name} ${asks}`;
}

/**
 * This computer's Dispatcher row in Needs you: its own requests and the other
 * computers', counted together. Null when there are none.
 */
export function dispatcherNeedsYouLine(local: readonly GrantRequest[], remote: readonly FollowerApproval[]): { message: string; at: number } | null {
  const total = local.length + remote.length;
  if (total === 0) return null;
  const at = Math.min(...local.map((r) => Date.parse(r.createdAt) || 0), ...remote.map(followerApprovalTime));
  if (local.length === 0) {
    return { message: `${approvalLine(remote[0])}${remote.length > 1 ? ` (and ${remote.length - 1} more)` : ''}`, at };
  }
  const own = describeGrantRequests(local.slice(0, 1));
  if (remote.length === 0) return { message: describeGrantRequests(local), at };
  return { message: `${own} (${total} requests, ${remote.length} from other computers)`, at };
}

/** The call's arguments as shown, at most this long; the computer it's on has them in full. */
const ARGUMENTS_SHOWN = 20_000;

const keyOf = (item: FollowerApproval) => `${item.machine}:${followerApprovalId(item)}`;

/** What this computer can answer: an update's restart choice, and anything newer than it knows, is answered where it is. */
function answersHere(item: FollowerApproval): MobileGrantAnswer[] {
  if (!item.request) return [];
  const connection = reviewApprovalView(item.request) ?? connectionApprovalView(item.request);
  return connection && !connection.canonical ? [] : offeredAnswers(item);
}

function offeredAnswers(item: FollowerApproval): MobileGrantAnswer[] {
  return !item.request || item.request.reviewUnavailable || (item.request.arguments?.length ?? 0) > ARGUMENTS_SHOWN || (item.request.details?.length ?? 0) > ARGUMENTS_SHOWN ? [] : (item.request.answers ?? []).filter((a): a is MobileGrantAnswer => a in ANSWER_LABELS);
}

/** All operation-bearing fields stay visible, even when an unsafe row cannot be answered here. */
function ConnectionDetails({ view }: { view: ConnectionApprovalView }) {
  const tools = (allow: string[] | undefined) => allow === undefined
    ? `New direction defaults: ${CONNECTION_SWITCHES.filter((s) => !NEW_CONNECTION_DISABLED_TOOLS.includes(s.tool)).map((s) => s.tool).join(', ')}. Existing direction switches stay as saved.`
    : `Allowed: ${allow.join(', ') || 'none'}. Disabled: ${CONNECTION_SWITCHES.filter((s) => !allow.includes(s.tool)).map((s) => s.tool).join(', ') || 'none'}.`;
  return (
    <dl className="break-words text-ctp-subtext1" data-testid="dispatcher-remote-connection-details">
      <dt>Tool</dt><dd>{view.tool}</dd>
      <dt>from</dt><dd>{view.from ?? 'Unreadable'}</dd>
      <dt>to</dt><dd>{view.to ?? 'Unreadable'}</dd>
      <dt>Direction (twoWay)</dt><dd>{view.twoWay === undefined ? 'Unreadable' : view.twoWay ? 'true — both directions' : 'false — from → to only'}</dd>
      <dt>Tools</dt><dd>{view.tool === 'disconnect_agents' ? "Removes this agent's connection source; other sources and saved tool settings stay." : tools(view.allow)}</dd>
      {view.tool !== 'disconnect_agents' && (view.twoWay || view.allowBack) && <><dt>Reverse tools (when twoWay)</dt><dd>{tools(view.allowBack ?? view.allow)}</dd></>}
      {view.tool === 'disconnect_agents' && (view.allow || view.allowBack) && <dd>Unexpected tools: {[...(view.allow ?? []), ...(view.allowBack ?? [])].join(', ')}</dd>}
    </dl>
  );
}

/**
 * Ask-first requests this computer may answer (#3354, #3654), each with
 * its computer first. A person's click answers one on
 * the computer it came from, which checks it again there; the first answer
 * wins, and the other surface drops it with the next snapshot. Nothing else can
 * answer these: no agent, controller or message reaches the button's path.
 *
 * The oldest request that can be answered here shows, with how many wait. Its
 * answers sit at the bottom of the block, above the composer, and its details
 * scroll in a bounded area above them, so the buttons stay where they are as
 * requests come and go (#3606). Requests that can only be answered on their own
 * computer don't hold up the ones behind them: they're a line each computer.
 */
export function RemoteApprovals({ reviewsOnly = false, machine }: { reviewsOnly?: boolean; machine?: string } = {}) {
  const everyItem = useFollowerApprovals();
  // Only one computer's, when asked (a voice call's screen shows its host's).
  const allItems = useMemo(() => (machine ? everyItem.filter((item) => item.machine === machine.toLowerCase()) : everyItem), [everyItem, machine]);
  const items = reviewsOnly ? allItems.filter((item) => item.request?.browserEvaluateReview || item.request?.deleteReview || item.request?.remoteCreateReview || item.request?.grantChangeReview || item.request?.reviewUnavailable) : allItems;
  // Answered here, until their computer's next snapshot drops them: no second answer, and they don't hold the head.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState(false);
  const status = useRef<HTMLParagraphElement>(null);
  const focusAfterAnswer = useRef(false);
  const noticeArmed = useRef(false);
  useEffect(() => {
    const keys = new Set(items.map(keyOf));
    setAnswered((previous) => ([...previous].some((k) => !keys.has(k)) ? new Set([...previous].filter((k) => keys.has(k))) : previous));
    if (items.length === 0) setNotice(false);
  }, [items]);
  const open = items.filter((item) => !answered.has(keyOf(item)));
  const head = open.find((item) => answersHere(item).length > 0) ?? open[0];
  const headKey = head ? keyOf(head) : '';
  useEffect(() => {
    // The notice belongs to the advance the answer caused; any later change of head clears it.
    if (noticeArmed.current) noticeArmed.current = false;
    else setNotice(false);
    if (!focusAfterAnswer.current) return;
    focusAfterAnswer.current = false;
    // Not the next Allow: a second press of the key that answered would answer it too (#3606).
    status.current?.focus();
  }, [headKey]);
  if (items.length === 0) return null;

  const elsewhere = new Map<string, number>();
  for (const item of open) if (item !== head && answersHere(item).length === 0) elsewhere.set(item.machineName, (elsewhere.get(item.machineName) ?? 0) + 1);
  const waitingOn = [...elsewhere].map(([name, n]) => `${n} waiting on ${name}`).join(', ');
  const count = head ? `${open.indexOf(head) + 1} of ${open.length}` : '';
  return (
    <div className="flex flex-col gap-1" data-testid="dispatcher-remote-approvals">
      {/* Always here, so a screen reader hears the count change; seen only when there is something to say. */}
      <p ref={status} tabIndex={-1} role="status" className={`outline-none ${open.length > 1 || notice || waitingOn ? 'flex flex-wrap gap-x-2 text-xs text-ctp-overlay1' : 'sr-only'}`}>
        {notice && <span data-testid="dispatcher-remote-approval-answered">Previous request answered.</span>}
        {count && <span role="group" aria-label="Remote approval request counter" data-testid="dispatcher-remote-approval-count">{count}</span>}
        {waitingOn && <span data-testid="dispatcher-remote-approval-elsewhere">{waitingOn}</span>}
      </p>
      {head && !head.request && (
        <div className="rounded-lg border border-surface-0 px-3 py-2 text-sm" data-testid="dispatcher-remote-approval" data-machine={head.machine}>
          {approvalLine(head)}
        </div>
      )}
      {head?.request && (
        <RemoteApproval
          key={headKey}
          item={{ machine: head.machine, machineName: head.machineName, request: head.request }}
          onAnswered={() => {
            focusAfterAnswer.current = true;
            noticeArmed.current = true;
            setNotice(true);
            setAnswered((previous) => new Set(previous).add(headKey));
          }}
        />
      )}
    </div>
  );
}

export function RemoteApproval({ item, onAnswered }: { item: FollowerApproval & { request: NonNullable<FollowerApproval['request']> }; onAnswered: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const review = reviewApprovalView(item.request);
  const answers = review && !review.canonical ? [] : offeredAnswers(item);
  const connection = reviewApprovalView(item.request) ?? connectionApprovalView(item.request);
  const unsafeConnection = !!connection && !connection.canonical;
  // Set before the first await, so a second activation in the same tick finds it.
  const inFlight = useRef(false);
  const answer = async (choice: MobileGrantAnswer, updateMode?: import('../../../shared/app-update').AppUpdateMode) => {
    // Answers exactly this request: not one that has left its computer's snapshot, and not twice.
    if (inFlight.current || unsafeConnection || !isFollowerApprovalPending(item.machine, item.request.requestId)) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      if (connection?.canonical) {
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(connection.canonical));
        const digest = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
        if (updateMode) await window.clubhouse.dispatcher.answerRemoteApproval(item.machine, item.request.requestId, choice, digest, updateMode);
        else await window.clubhouse.dispatcher.answerRemoteApproval(item.machine, item.request.requestId, choice, digest);
      } else if (updateMode) await window.clubhouse.dispatcher.answerRemoteApproval(item.machine, item.request.requestId, choice, undefined, updateMode);
      else await window.clubhouse.dispatcher.answerRemoteApproval(item.machine, item.request.requestId, choice);
      // Taken there: the next request takes its place while this one's next snapshot is on the way.
      onAnswered();
    } catch (err) {
      // telemetry-exempt: shown on the row; the request stays as it was there.
      setError(ipcErrorMessage(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-surface-0 px-3 py-2 text-sm" data-testid="dispatcher-remote-approval" data-machine={item.machine} tabIndex={-1}>
      <span className="min-w-0 break-words">{approvalLine(item)}</span>
      <div className="flex max-h-[min(24vh,180px)] min-h-0 flex-col gap-1 overflow-y-auto" data-testid="dispatcher-remote-approval-details">
        {connectionApprovalView(item.request) && <ConnectionDetails view={connectionApprovalView(item.request)!} />}
        {item.request.update && <div className="text-ctp-subtext1">
          <p>Update Clubhouse to {item.request.update.version} on {item.machineName}.</p>
          {(item.request.update.workingAgents?.length ?? 0) > 0 && <p>Working agents: {item.request.update.workingAgents.map((agent) => agent.name).join(', ')}.</p>}
        </div>}
        {item.request.importReview && <ImportReview plan={item.request.importReview} />}
        {item.request.agentReview && <ImportAgentReview review={item.request.agentReview} />}
        {item.request.details && <pre className="max-h-40 overflow-auto text-xs whitespace-pre-wrap break-words">{item.request.details}</pre>}
        {item.request.browserEvaluateReview && <BrowserEvaluateReview review={item.request.browserEvaluateReview} expiresAt={item.request.expiresAt} />}
        {item.request.deleteReview && <DeleteAgentsReview review={item.request.deleteReview} />}
        {item.request.grantChangeReview && <GrantChangeReviewCard review={item.request.grantChangeReview} />}
        {item.request.remoteCreateReview && <div className="text-ctp-subtext1">
          <p>{item.request.remoteCreateReview.machineName} asks to create {item.request.remoteCreateReview.name}.</p>
          <p>Scope: {item.request.remoteCreateReview.scopeLabel}</p>
          <p>Members: {item.request.remoteCreateReview.membershipLabel}</p>
          <p>Excluded: {item.request.remoteCreateReview.excluded.join(', ') || 'None'}</p>
        </div>}
        {item.request.reason && <p className="text-ctp-subtext1">Its reason: {item.request.reason}</p>}
        {item.request.detail && <p className="text-ctp-subtext1">{item.request.detail}</p>}
        {item.request.arguments && (
          <pre className="rounded bg-ctp-mantle p-2 text-xs text-ctp-subtext1 whitespace-pre-wrap break-words" data-testid="dispatcher-remote-approval-arguments">
            {item.request.arguments.length > ARGUMENTS_SHOWN ? `${item.request.arguments.slice(0, ARGUMENTS_SHOWN)}\n… (the rest is on ${item.machineName})` : item.request.arguments}
          </pre>
        )}
        {item.request.allowEffect && <p className="text-xs text-ctp-overlay1">{item.request.allowEffect}</p>}
      </div>
      {error && <p className="text-xs text-ctp-error" role="alert" data-testid="dispatcher-remote-approval-error">{error}</p>}
      <div className="flex min-h-7 items-center justify-end gap-1.5">
        {(answers.length === 0 || unsafeConnection) && <span className="text-xs text-ctp-overlay1">{item.request.reviewUnavailableReason === 'newer_client' ? 'Review on a newer Clubhouse.' : `Answer on ${item.machineName}.`}</span>}
        {item.request.update && answers.includes('allow_once') && <>
          <Button disabled={busy} onKeyDown={swallowHeldKey} onClick={(e) => { if (!isRepeatClick(e)) void answer('allow_once', 'now'); }}>Restart now</Button>
          <Button disabled={busy} onKeyDown={swallowHeldKey} onClick={(e) => { if (!isRepeatClick(e)) void answer('allow_once', 'when_idle'); }}>Restart when idle</Button>
        </>}
        {answers.filter((choice) => !item.request.update || choice === 'decline').map((choice) => (
          <Button key={choice} kind={choice === 'decline' ? 'ghost' : 'primary'} disabled={busy || unsafeConnection} onKeyDown={swallowHeldKey} onClick={(e) => { if (!isRepeatClick(e)) void answer(choice); }} data-testid={`dispatcher-remote-approval-${choice}`}>
            {item.request.update && choice === 'decline' ? 'Cancel' : ANSWER_LABELS[choice]}
          </Button>
        ))}
      </div>
    </div>
  );
}
