import { createHash } from 'node:crypto';
import type { MobileGrantRequest } from '../../shared/mobile-control';
import { reviewApprovalView, connectionApprovalView } from '../../shared/approval-routing';
import type { GrantRequestRelay } from './mobile-grant-requests';

interface Source {
  fingerprint: string;
  alias: string;
  state: string;
  needsPairing?: boolean;
  snapshot?: { grantRequests?: MobileGrantRequest[] } | null;
}

/** Stable opaque ids separate identical request ids from different hosts without changing phone command fields. */
export function relayedGrantRequests(sources: readonly Source[]): MobileGrantRequest[] {
  return sources.flatMap((source) => source.state !== 'connected' || source.needsPairing ? []
    : (source.snapshot?.grantRequests ?? []).filter((row) => !row.origin).map((row) => ({
      ...row,
      requestId: `relay_${createHash('sha256').update(`${source.fingerprint.toLowerCase()}\0${row.requestId}`).digest('hex')}`,
      summary: `${source.alias}: ${row.summary}`,
      origin: { machine: source.fingerprint.toLowerCase(), name: source.alias, requestId: row.requestId },
    })));
}

export function createGrantRelay(sources: () => readonly Source[], answer: (machine: string, requestId: string, choice: string, digest?: string, updateMode?: import('../../shared/app-update').AppUpdateMode) => Promise<void>): GrantRequestRelay {
  return {
    list: () => relayedGrantRequests(sources()),
    async answer(row, command) {
      if (!row.origin) throw new Error('Missing approval origin');
      // The phone reviewed this relay id. Its digest was checked against that exact row above.
      // Only the id changes for the origin's same current review; its own current-request check still decides.
      const original = { ...row, requestId: row.origin.requestId };
      const view = reviewApprovalView(original) ?? connectionApprovalView(original);
      const digest = view?.canonical ? createHash('sha256').update(view.canonical).digest('hex') : command.reviewedDigest;
      await answer(row.origin.machine, row.origin.requestId, command.answer, digest, command.updateMode);
    },
  };
}
