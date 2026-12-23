/** Another computer's group projects and their bulletin boards, over the plain request and list read. */
import { encodeDigestSince } from '../../shared/digest-since';
import type { DigestSince } from '../../shared/group-project-types';
import type { HostSend } from './annex-host-call';
import { appLog } from './log-service';

/** A list, or an empty one when the computer can't give it. `label` names it in the log. */
export type HostList = (machine: string, path: string, label: string) => Promise<unknown[]>;

const groupPath = (groupProjectId: string, rest = ''): string => `/api/v1/group-projects/${encodeURIComponent(groupProjectId)}${rest}`;
const topicPath = (groupProjectId: string, topic: string, rest = ''): string => groupPath(groupProjectId, `/bulletin/topics/${encodeURIComponent(topic)}${rest}`);
const withQuery = (path: string, params: Record<string, string>): string => {
  const query = new URLSearchParams(params).toString();
  return query ? `${path}?${query}` : path;
};
const page = (since?: string, limit?: number): Record<string, string> => ({ ...(since && { since }), ...(limit !== undefined && { limit: String(limit) }) });

export function boardCalls(send: HostSend, list: HostList) {
  return {
    requestBulletinDigest(fingerprint: string, groupProjectId: string, since?: DigestSince): Promise<unknown[]> {
      // A satellite predating per-channel read state ignores `sinceChannels` and
      // answers with no cutoff — everything unread, the pre-#1555 behaviour —
      // rather than erroring. That is the compatibility story for this endpoint.
      const encoded = encodeDigestSince(since);
      if (encoded.oversized) {
        appLog('core:annex-client', 'warn', 'Per-channel read map too large for digest request; requesting without a cutoff', {
          meta: { fingerprint, groupProjectId, channels: Object.keys(since as Record<string, string>).length },
        });
      }
      return list(fingerprint, withQuery(groupPath(groupProjectId, '/bulletin/digest'), encoded.params), 'Bulletin digest');
    },
    requestBulletinTopicMessages: (fingerprint: string, groupProjectId: string, topic: string, since?: string, limit?: number) => (
      list(fingerprint, withQuery(topicPath(groupProjectId, topic), page(since, limit)), 'Bulletin topic messages')
    ),
    requestBulletinAllMessages: (fingerprint: string, groupProjectId: string, since?: string, limit?: number) => (
      list(fingerprint, withQuery(groupPath(groupProjectId, '/bulletin/messages'), page(since, limit)), 'Bulletin messages')
    ),
    requestBulletinPostMessage: (fingerprint: string, groupProjectId: string, sender: string, topic: string, body: string) => (
      send(fingerprint, 'POST', groupPath(groupProjectId, '/bulletin/messages'), { sender, topic, body })
    ),
    requestDeleteMessage: (fingerprint: string, groupProjectId: string, topic: string, messageId: string) => (
      send(fingerprint, 'DELETE', topicPath(groupProjectId, topic, `/messages/${encodeURIComponent(messageId)}`))
    ),
    requestDeleteTopic: (fingerprint: string, groupProjectId: string, topic: string) => send(fingerprint, 'DELETE', topicPath(groupProjectId, topic)),
    requestSetTopicProtection: (fingerprint: string, groupProjectId: string, topic: string, isProtected: boolean) => (
      send(fingerprint, 'PATCH', topicPath(groupProjectId, topic, '/protection'), { isProtected })
    ),

    requestGroupProjectGet: (fingerprint: string, groupProjectId: string) => send(fingerprint, 'GET', groupPath(groupProjectId)),
    requestGroupProjectUpdate: (
      fingerprint: string, groupProjectId: string, fields: { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown> },
    ) => send(fingerprint, 'PATCH', groupPath(groupProjectId), fields),
    requestGroupProjectSetPolling: (fingerprint: string, groupProjectId: string, enabled: boolean) => (
      send(fingerprint, 'POST', groupPath(groupProjectId, '/polling'), { enabled })
    ),
    /** @deprecated Compatibility shim: posts to an inbox or general through HTTPS REST. */
    requestShoulderTap: (fingerprint: string, groupProjectId: string, targetAgentId: string | null, message: string, sender?: string) => (
      send(fingerprint, 'POST', groupPath(groupProjectId, '/shoulder-tap'), { targetAgentId, message, sender: sender || 'remote' })
    ),
    /** Types a message into an agent's terminal, pasted in chunks. */
    requestInjectMessage: (fingerprint: string, agentId: string, message: string) => send(fingerprint, 'POST', '/api/v1/inject-message', { agentId, message }),
  };
}
