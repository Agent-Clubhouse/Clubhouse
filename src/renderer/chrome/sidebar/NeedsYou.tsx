import { useUIStore } from '../../stores/uiStore';
import { GrantRequestList } from '../../features/agents/GrantRequestList';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import { isDispatcherAgent } from '../../features/dispatcher/dispatcherStore';
import { RemoteApprovals } from '../../features/dispatcher/RemoteApprovals';
import { useFollowerApprovals, followerApprovalId } from '../../features/dispatcher/leadStore';
import type { Agent } from '../../../shared/types';
import { AgentAvatar } from '../../features/agents/AgentAvatar';
import { isWaitingReason, needsAttentionKey, type NeedsAttentionItem } from './treeModel';
import { StatusDot } from '../../features/agents/agent-status';

/**
 * Pinned list of agents waiting on the user (docs/chrome-redesign-spec.md §2).
 * Hidden when empty. Each row gets a second line saying what is being asked.
 */
export function NeedsYou({ items, projectNames, activeAgentId, onSelect, onSelectItem, onReview }: {
  items: NeedsAttentionItem[];
  projectNames: Record<string, string>;
  activeAgentId: string | null;
  onSelect?: (agent: Agent) => void;
  onSelectItem?: (item: NeedsAttentionItem) => void;
  onReview?: () => void;
}) {
  const dispatcherOpen = useUIStore((s) => s.dispatcherOpen);
  const appRequests = Object.values(useGrantRequestStore((s) => s.requests)).filter((request) => request.agentId === '__app__' && request.projectPath === '__app__');
  const approvals = useFollowerApprovals();
  const hostOnly = approvals.filter((item) => !item.request);
  const reviews = approvals.filter((item) => item.request);
  if (items.length === 0 && hostOnly.length === 0 && reviews.length === 0 && appRequests.length === 0) return null;
  return (
    <section aria-label="Needs you" data-testid="needs-you" className="flex-shrink-0 pb-1">
      <div className="flex items-center px-3 pt-2 pb-1 text-xs font-semibold text-ctp-warning">
        <span>Needs you</span>
        <span className="ml-auto font-normal text-ctp-subtext0">{Math.max(items.length, approvals.length) + appRequests.length}</span>
        {onReview && (
          <button type="button" onClick={onReview} className="ml-2 font-normal text-ctp-accent hover:underline cursor-pointer">
            Review
          </button>
        )}
      </div>
      <div className="flex flex-col gap-px px-1.5">
        {items.map((item) => {
          const { agent, reason, message, hostLabel, requestId, chatRequestId, requestSource, unlinkedQueueSource } = item;
          const active = agent.id === activeAgentId;
          const waiting = isWaitingReason(reason);
          return (
            <button
              key={needsAttentionKey(item)}
              type="button"
              data-testid={`needs-you-row-${agent.id}`}
              data-agent-id={agent.id}
              data-reason={reason}
              data-request-id={requestId}
              data-chat-request-id={chatRequestId}
              data-request-source={requestSource}
              data-unlinked-queue={unlinkedQueueSource ? 'true' : undefined}
              onClick={() => {
                const card = isDispatcherAgent(agent) && reason === 'grant_request' && message.startsWith('Waiting on ') ? document.querySelector<HTMLElement>('[data-testid="needs-you"] [data-testid="dispatcher-remote-approval"], [data-testid="needs-you"] [data-testid="host-only-approval"]') : null;
                if (card) { card.scrollIntoView({ block: 'nearest' }); card.focus(); }
                else if (onSelectItem) onSelectItem(item);
                else onSelect?.(agent);
              }}
              className={`w-full flex items-start gap-2 px-2 py-1.5 rounded-md text-left cursor-pointer ${active ? 'bg-surface-0' : 'hover:bg-surface-0/60'}`}
            >
              <span className="mt-1.5"><StatusDot dot={waiting ? 'needs' : 'error'} /></span>
              <span className="mt-0.5 flex-shrink-0"><AgentAvatar agent={agent} size="2xs" /></span>
              <span className="min-w-0 flex-1 flex flex-col">
                <span className="flex items-baseline gap-1.5 min-w-0">
                  <span className="text-[13px] font-medium text-ctp-text truncate">{agent.name}</span>
                  <span className="text-xs text-ctp-overlay1 truncate">
                    {projectNames[agent.projectId]}{hostLabel ? ` on ${hostLabel}` : ''}
                  </span>
                </span>
                <span className={`text-xs truncate ${waiting ? 'text-ctp-warning' : 'text-ctp-error'}`}>{message}</span>
              </span>
            </button>
          );
        })}
        {appRequests.length > 0 && <GrantRequestList agentId="__app__" agentName="Clubhouse" />}
        {/* The open Dispatcher pane owns these controls while its chat is visible. */}
        {reviews.length > 0 && !dispatcherOpen && <RemoteApprovals />}
        {hostOnly.map((item) => item.pending && (
          <div key={`${item.machine}:${followerApprovalId(item)}`} tabIndex={-1} data-testid="host-only-approval" className="rounded-md border border-surface-0 px-2 py-2 text-xs text-ctp-text">
            <p>{item.pending.kind} on {item.pending.hostLabel}</p>
            <time dateTime={item.pending.createdAt}>{new Date(item.pending.createdAt).toLocaleString()}</time>
            <p>Approve on {item.pending.hostLabel}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * The 30px form of Needs you, used while a tab's list or Settings fills the
 * sidebar, so blocked agents stay visible (spec §2). Clicking it opens the
 * first waiting agent.
 */
export function NeedsYouStrip({ items, onSelect, onSelectItem, onReview }: {
  items: NeedsAttentionItem[];
  onSelect?: (agent: Agent) => void;
  onSelectItem?: (item: NeedsAttentionItem) => void;
  onReview?: () => void;
}) {
  if (items.length === 0) return null;
  return (
    <div data-testid="needs-you-strip" className="flex-shrink-0 mx-2 mb-2 h-[30px] flex items-center gap-2 px-2 rounded-md border border-surface-0">
      <button
        type="button"
        onClick={() => (onSelectItem ? onSelectItem(items[0]) : onSelect?.(items[0].agent))}
        className="min-w-0 flex-1 h-full flex items-center gap-2 text-left cursor-pointer"
      >
        <StatusDot dot="needs" />
        <span className="flex items-center">
          {items.slice(0, 4).map((item, i) => (
            <span key={needsAttentionKey(item)} className={`rounded-full ring-1 ring-ctp-mantle ${i ? '-ml-1' : ''}`}>
              <AgentAvatar agent={item.agent} size="2xs" />
            </span>
          ))}
        </span>
        <span className="text-xs font-semibold text-ctp-warning truncate">{items.length} need{items.length === 1 ? 's' : ''} you</span>
      </button>
      {onReview && (
        <button type="button" onClick={onReview} className="flex-shrink-0 text-xs text-ctp-accent hover:underline cursor-pointer">Review</button>
      )}
    </div>
  );
}
