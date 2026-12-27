import type { ChatStoreState } from './chatStore';
import type { ChatViewState, PendingPermission } from './chatViewState';

type Source = Pick<ChatStoreState, 'agents' | 'live'>;

interface LiveChatInputs {
  live: Source['live'];
  states: Record<string, ChatViewState['state']>;
  turns: Record<string, number | null>;
  permissions: Record<string, PendingPermission[]>;
}

// Both records are replaced on writes. Keep the projections off the store and
// don't retain old agent records, views or transcripts through this cache.
const snapshots = new WeakMap<Source['agents'], LiveChatInputs>();

/** One pass for the sidebar, permission queues and plugin status listeners. */
export function liveChatInputs({ agents, live }: Source): LiveChatInputs {
  const cached = snapshots.get(agents);
  if (cached?.live === live) return cached;
  const inputs: LiveChatInputs = { live, states: {}, turns: {}, permissions: {} };
  for (const [id, view] of Object.entries(agents)) {
    if (live[id] !== true) continue;
    inputs.states[id] = view.state;
    inputs.turns[id] = view.turnStartedAt;
    if (view.pendingPermissions.length) inputs.permissions[id] = view.pendingPermissions;
  }
  snapshots.set(agents, inputs);
  return inputs;
}

/**
 * A frame replaces just one view. Carry forward an existing snapshot when
 * only the transcript changed, without visiting any other chat. Other writes
 * (hydration, reset, runtime changes) can always rebuild on the next read.
 */
export function replaceChatAgent({ agents, live }: Source, id: string, next: ChatViewState): Source['agents'] {
  const updated = { ...agents, [id]: next };
  const cached = snapshots.get(agents);
  if (cached?.live === live) {
    const prev = agents[id];
    if (live[id] !== true || (prev && prev.state === next.state && prev.turnStartedAt === next.turnStartedAt
      && prev.pendingPermissions === next.pendingPermissions)) {
      snapshots.set(updated, cached);
    }
  }
  return updated;
}
