import { describe, expect, it } from 'vitest';
import {
  CONNECTION_SOURCE_LABELS, connectionSourceKind, removalRoute, type ConnectionSourceKind,
} from './connection-sources';

describe('connection sources', () => {
  // Local and network sources can have the same attribution and removal policy.
  const sources = {
    canvas: [['canvas-wires'], 'Canvas connection', 'canvas'],
    helper: [['helper-wires'], 'Helper', 'helpers'],
    dispatcher_auto: [['dispatcher-wires'], 'Connect to Dispatcher', 'here'],
    tool_link: [['orchestrator-connections', 'network-agent-connections'], 'Made by an agent', 'here'],
    dispatcher_link: [['dispatcher-connections'], 'Made by the Dispatcher', 'here'],
    user_link: [['user-connections', 'network-connections'], 'Made by you', 'here'],
    dispatcher_federation: [['dispatcher-federation'], 'Annex Network controllers', 'none'],
    group_member: [['group-project-membership'], 'Group project member', 'none'],
    card_link: [['connections-card'], 'Made in Connections', 'here'],
    other: [['new-source', 'constructor', '__proto__', 'USER-CONNECTIONS', 'canvas-wires '], 'Other', 'none'],
  } satisfies Record<ConnectionSourceKind, [string[], string, ReturnType<typeof removalRoute>]>;

  it.each(Object.keys(sources) as ConnectionSourceKind[])('identifies, labels and routes %s', kind => {
    const [ids, label, route] = sources[kind];
    for (const id of ids) expect(connectionSourceKind(id), id).toBe(kind);
    expect(CONNECTION_SOURCE_LABELS[kind]).toBe(label);
    expect(removalRoute(kind)).toBe(route);
  });
});
