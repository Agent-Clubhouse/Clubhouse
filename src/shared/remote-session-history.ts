import { CHAT_DRIVER_IDS } from './chat';
import { closedRecord, line, oneOf, whole, type Checked } from './shapes';

const id = line(512);
const fields = {
  version: oneOf(1), projectId: id, agentId: id, sessionId: id, providerId: id, driver: oneOf(...CHAT_DRIVER_IDS),
  nativeSessionId: id, displayRunId: id, startSeq: whole(1), subagents: oneOf('full', 'ids_only', 'none'),
};
export const isRemoteSessionHistoryBinding = closedRecord(fields);
/** Positive receipt for ordinary durable history; absent is not an empty archive. */
export type RemoteSessionHistoryBinding = Checked<typeof isRemoteSessionHistoryBinding>;
export function sameRemoteSessionHistoryBinding(a: RemoteSessionHistoryBinding, b: RemoteSessionHistoryBinding): boolean {
  return (Object.keys(fields) as Array<keyof RemoteSessionHistoryBinding>).every((field) => a[field] === b[field]);
}
