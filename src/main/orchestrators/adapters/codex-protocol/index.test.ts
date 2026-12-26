import { describe, expect, it } from 'vitest';
import {
  CODEX_SERVER_NOTIFICATION_METHODS, CODEX_SERVER_REQUEST_METHODS,
  commandApprovalDecisions, FILE_CHANGE_APPROVAL_DECISIONS,
  isKnownNotificationMethod, isKnownServerRequestMethod,
} from './index';

const command = {
  kind: 'command', threadId: 'thread', turnId: 'turn', itemId: 'item', startedAtMs: 123, environmentId: null,
} as const;

describe('Codex server methods', () => {
  it('recognizes every pinned method only in its own message category', () => {
    for (const method of CODEX_SERVER_NOTIFICATION_METHODS) {
      expect(isKnownNotificationMethod(method), method).toBe(true);
      expect(isKnownServerRequestMethod(method), method).toBe(false);
    }
    for (const method of CODEX_SERVER_REQUEST_METHODS) {
      expect(isKnownServerRequestMethod(method), method).toBe(true);
      expect(isKnownNotificationMethod(method), method).toBe(false);
    }
  });

  it('leaves unknown, client-only and near-miss methods unrecognized', () => {
    for (const method of ['future/method', 'turn/start', ' turn/started', 'execCommandApproval ', 'Error', 'constructor']) {
      expect(isKnownNotificationMethod(method), method).toBe(false);
      expect(isKnownServerRequestMethod(method), method).toBe(false);
    }
  });
});

describe('Codex approval decisions', () => {
  it('offers only the four ordinary choices without an actionable proposal', () => {
    const ordinary = ['accept', 'acceptForSession', 'decline', 'cancel'];
    expect(FILE_CHANGE_APPROVAL_DECISIONS).toEqual(ordinary);
    expect(commandApprovalDecisions(command)).toEqual(ordinary);
    expect(commandApprovalDecisions({
      ...command, proposedExecpolicyAmendment: [], proposedNetworkPolicyAmendments: null,
    })).toEqual(ordinary);
  });

  it('encodes even a one-word prefix with the exact execpolicy wire key', () => {
    expect(commandApprovalDecisions({ ...command, proposedExecpolicyAmendment: ['pwd'] })).toStrictEqual([
      'accept', 'acceptForSession',
      { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['pwd'] } },
      'decline', 'cancel',
    ]);
  });

  it('preserves both network actions in proposal order with or without an exec policy', () => {
    const params = {
      ...command,
      proposedNetworkPolicyAmendments: [
        { host: 'a.example.test', action: 'deny' as const },
        { host: 'b.example.test', action: 'allow' as const },
      ],
    };
    const network = [
      { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'a.example.test', action: 'deny' } } },
      { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'b.example.test', action: 'allow' } } },
    ];
    expect(commandApprovalDecisions(params)).toStrictEqual(['accept', 'acceptForSession', ...network, 'decline', 'cancel']);
    expect(commandApprovalDecisions({ ...params, proposedExecpolicyAmendment: ['git', 'status'] })).toStrictEqual([
      'accept', 'acceptForSession',
      { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } },
      ...network, 'decline', 'cancel',
    ]);
  });
});
