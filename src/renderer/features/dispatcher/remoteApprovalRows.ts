import { useEffect, useMemo } from 'react';
import type { MobileGrantRequest } from '../../../shared/mobile-control';
import type { DesktopPendingGrantRequest } from '../../../shared/grant-requests';
import { connectionApprovalView } from '../../../shared/approval-routing';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { rendererLog } from '../../plugins/renderer-logger';

/**
 * Ask-first requests waiting on a person on this person's other computers
 * (#3354), as Needs you, the Dispatcher chat and a call show them.
 */

export type FollowerApproval = {
  /** The computer it waits on (lowercase fingerprint). */
  machine: string;
  machineName: string;
} & ({ request: MobileGrantRequest; pending?: never } | { request?: never; pending: DesktopPendingGrantRequest });

export const followerApprovalId = (item: FollowerApproval): string => item.request ? item.request.requestId : item.pending.requestId;
export const followerApprovalTime = (item: FollowerApproval): number => Date.parse(item.request ? item.request.requestedAt : item.pending.createdAt) || 0;

const NO_APPROVALS: FollowerApproval[] = [];
let visibility = new Map<string, string>();

/**
 * Host-offered requests from every connected paired desktop, oldest first.
 * Local Dispatcher state never hides a human approval.
 * Legacy host-only notices remain read-only.
 */
export function useFollowerApprovals(): FollowerApproval[] {
  const satellites = useAnnexClientStore((s) => s.satellites);
  const approvals = useMemo(() => followerApprovalsFrom(satellites), [satellites]);
  useEffect(() => {
    const shown = new Map(approvals.map((item) => {
      const request = item.request;
      const connection = request && connectionApprovalView(request);
      const reason = !request ? 'host_only' : request.answers.length === 0 || connection && !connection.canonical ? 'read_only' : 'answerable';
      return [`${item.machine}:${followerApprovalId(item)}`, reason];
    }));
    const next = new Map<string, string>();
    for (const sat of satellites) {
      const machine = sat.fingerprint.toLowerCase();
      for (const row of [...(sat.snapshot?.grantRequests ?? []), ...(sat.snapshot?.pendingGrantRequests ?? [])]) {
        const key = `${machine}:${row.requestId}`;
        const reason = shown.get(key) ?? (sat.needsPairing ? 'unpaired' : sat.state === 'connected' ? 'awaiting_snapshot' : 'offline');
        next.set(key, reason);
        if (visibility.get(key) !== reason) rendererLog('core:dispatcher', 'info', shown.has(key) ? 'Remote approval shown' : 'Remote approval hidden', {
          meta: { machine, requestId: row.requestId, reason },
        });
      }
    }
    visibility = next;
  }, [satellites, approvals]);
  return approvals;
}

function followerApprovalsFrom(satellites: ReturnType<typeof useAnnexClientStore.getState>['satellites']): FollowerApproval[] {
  const out: FollowerApproval[] = [];
  const seen = new Set<string>();
  for (const sat of satellites) {
    // A reconnect keeps the last snapshot, so rows only count once this connection has confirmed a fresh one.
    if (sat.state !== 'connected' || sat.needsPairing || !sat.snapshotReceipt) continue;
    const machine = sat.fingerprint.toLowerCase();
    for (const request of sat?.snapshot?.grantRequests ?? []) {
      // Snapshots already apply grantRowVisibleTo at the authenticated sender.
      const key = `${machine}:${request.requestId}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ machine, machineName: sat.alias, request });
      }
    }
    for (const pending of sat?.snapshot?.pendingGrantRequests ?? []) {
      const key = `${machine}:${pending.requestId}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ machine, machineName: pending.hostLabel, pending });
      }
    }
  }
  return out.length ? out.sort((a, b) => followerApprovalTime(a) - followerApprovalTime(b)) : NO_APPROVALS;
}

/** Whether this request is waiting right now, read from the stores and not from what a row last rendered. */
export function isFollowerApprovalPending(machine: string, requestId: string): boolean {
  return followerApprovalsFrom(useAnnexClientStore.getState().satellites)
    .some((item) => item.machine === machine.toLowerCase() && !!item.request && item.request.requestId === requestId);
}

/** For tests. */
export function _resetRemoteApprovalsForTesting(): void {
  visibility.clear();
}
