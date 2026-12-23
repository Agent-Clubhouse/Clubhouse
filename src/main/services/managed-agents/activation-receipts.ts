import { randomUUID } from 'node:crypto';
import { appendSettingsAudit, currentSettingsOrigin } from '../settings-audit';
import { appLog } from '../log-service';
import { isCatalogId } from '../asset-catalog/validation';
import { ManagedError } from './service';
import { oneOfText } from '../../../shared/remote-page';
import { copyFields, isBoolean, isString, listOf, openRecord, optional, whole, type Checked } from '../../../shared/shapes';

const isDate = (value: unknown): value is string => isString(value) && Number.isFinite(Date.parse(value));
const isPartRevision = openRecord({ id: isCatalogId, revision: whole(1, Infinity) });
const receiptFields = {
  id: isCatalogId, agentId: isCatalogId, requestedAt: isDate, whenTurnEnds: isBoolean, fresh: isBoolean,
  outcome: oneOfText('requested', 'completed', 'failed'), requestedParts: listOf(isPartRevision),
  actorId: optional(isCatalogId), finishedAt: optional(isDate),
};
const isReceipt = openRecord(receiptFields);

export type ManagedPartRevision = Checked<typeof isPartRevision>;
export type ManagedRestartReceipt = Checked<typeof isReceipt> & { resumed?: boolean; noSession?: boolean; failure?: 'restart_failed' };

/** Reconstruct the allowlisted shape; persisted history never carries config content or errors. */
export function readRestartReceipt(value: unknown): ManagedRestartReceipt | null {
  if (!isReceipt(value)) return null;
  const { resumed, noSession, failure } = value as ManagedRestartReceipt;
  return {
    ...copyFields(receiptFields, value),
    requestedParts: value.requestedParts.map(({ id, revision }) => ({ id, revision })),
    ...(typeof resumed === 'boolean' && { resumed }),
    ...(noSession === true && { noSession }),
    ...(failure === 'restart_failed' && { failure }),
  };
}

export async function restartWithReceipt<T extends { resumed: boolean; noSession?: boolean }>(
  input: { agentId: string; whenTurnEnds: boolean; fresh: boolean; requestedParts: ManagedPartRevision[] },
  save: (receipt: ManagedRestartReceipt) => Promise<void>,
  restart: () => Promise<T>,
): Promise<T> {
  const origin = currentSettingsOrigin();
  const receipt: ManagedRestartReceipt = {
    ...input, id: randomUUID(), requestedAt: new Date().toISOString(), outcome: 'requested',
    ...(origin.actorId && { actorId: origin.actorId }),
  };
  // Persist intent before any lifecycle side effect. A failed write aborts the restart.
  try { await save(receipt); } catch {
    throw new ManagedError('failed', 'Restart was not attempted because its intent receipt could not be saved. Check local storage before retrying.');
  }
  await appendSettingsAudit({ ...origin, scope: 'agent', targetId: input.agentId, key: 'managed.restart.requested', changed: true, outcome: 'ok' });
  let result: T;
  try {
    result = await restart();
  } catch (error) {
    const failed: ManagedRestartReceipt = { ...receipt, outcome: 'failed', finishedAt: new Date().toISOString(), failure: 'restart_failed' };
    try { await save(failed); } catch {
      // telemetry-exempt: a safe failure is rethrown, and the unresolved persisted intent remains visible.
      appLog('core:managed', 'warn', 'Could not persist a failed restart receipt', { meta: { agentId: input.agentId, receiptId: receipt.id } });
    }
    await appendSettingsAudit({ ...origin, scope: 'agent', targetId: input.agentId, key: 'managed.restart.failed', changed: true, outcome: 'error', code: 'restart_failed' });
    appLog('core:managed', 'warn', 'Managed restart failed', { meta: { agentId: input.agentId, receiptId: receipt.id, code: error instanceof ManagedError ? error.code : 'restart_failed' } });
    // Our own refusals say why (#4728). Other errors keep the generic text: their messages aren't ours to show.
    const reason = error instanceof ManagedError ? ` ${error.message.trim().replace(/([^.!?])$/, '$1.')}` : '';
    throw new ManagedError(error instanceof ManagedError ? error.code : 'failed',
      `Managed restart failed.${reason} Inspect its lifecycle receipt and current target state before retrying. Provider loading is not confirmed.`);
  }
  try {
    await save({ ...receipt, outcome: 'completed', finishedAt: new Date().toISOString(), resumed: result.resumed, ...(result.noSession && { noSession: true }) });
  } catch {
    throw new ManagedError('failed', 'The restart returned, but its outcome receipt could not be saved. Do not retry automatically; inspect the running agent. Provider loading is not confirmed.');
  }
  await appendSettingsAudit({ ...origin, scope: 'agent', targetId: input.agentId, key: 'managed.restart.completed', changed: true, outcome: 'ok' });
  return result;
}
