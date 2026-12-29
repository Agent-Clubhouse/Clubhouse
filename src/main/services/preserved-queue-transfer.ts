import type { AgentRuntime, QueueStopFreezeHandle } from '../../shared/chat';
import { clearPreservedQueue, readPreservedQueue, savePreservedQueue, validatePreservedQueue } from './provider-move-bootstrap';

/** Used inside the agent transition lease. Preflight every target before publishing
 * any copy. Only quota moves already support merging earlier saved messages. */
export async function prepareQueueTransfer(id: string, freeze: QueueStopFreezeHandle, options: { mergePrior?: boolean } = {}) {
  const messages = freeze.snapshot().queuedMessages;
  if (messages.length && !freeze.retainsQueue) throw new Error('Cannot verify live custody of queued messages.');
  const signature = JSON.stringify(messages);
  const prior = await readPreservedQueue(id, { strict: true });
  if (prior.length && !options.mergePrior && messages.length) {
    throw new Error('This agent already has saved queued messages. Resolve them before preserving more.');
  }
  const combined = [...prior, ...messages];
  if (combined.length) validatePreservedQueue(combined);
  let written = false;
  function check() {
    if (JSON.stringify(freeze.snapshot().queuedMessages) !== signature) {
      throw new Error('Queued messages changed before stop could commit.');
    }
  }
  return {
    messages, check,
    get written() { return written; },
    async save() {
      check();
      if (!messages.length) return;
      const count = await savePreservedQueue(id, combined, { strictCount: true });
      written = count > 0;
      if (count !== combined.length) throw new Error('Could not preserve all queued messages.');
    },
    async rollback() {
      if (!written) return freeze.release(false);
      let settled = false;
      const commit = (apply: () => void) => {
        // No yield from this final proof through unlink/rename and thaw.
        if (freeze.retainsQueue?.() !== true) {
          freeze.release(true);
        } else {
          check();
          apply();
          freeze.release(false);
        }
        settled = true;
      };
      if (freeze.retainsQueue?.() !== true) return freeze.release(true);
      check();
      if (prior.length) await savePreservedQueue(id, prior, { strictCount: true, commit });
      else await clearPreservedQueue(id, { strict: true, commit });
      if (!settled) throw new Error('The saved queue was unavailable during rollback.');
    },
  };
}

export type QueueTransfer = Awaited<ReturnType<typeof prepareQueueTransfer>>;

// Keep the original freeze and undo progress reachable for the lifetime of
// this runtime. Never apply an old undo to a replacement session.
const pending = new WeakMap<AgentRuntime, () => Promise<void>>();

export async function rollbackTransfer(runtime: AgentRuntime, freeze: QueueStopFreezeHandle, transfer?: QueueTransfer, undoMove?: () => Promise<void>) {
  const restore = async () => {
    if (freeze.retainsQueue?.() === false) {
      freeze.release(transfer?.written === true);
      return;
    }
    if (undoMove) {
      await undoMove();
      undoMove = undefined;
    }
    if (transfer) await transfer.rollback();
    else freeze.release(false);
  };
  pending.set(runtime, restore);
  await retryTransferRollback(runtime);
}

export function needsTransferRollback(runtime: AgentRuntime): boolean {
  return pending.has(runtime);
}

/** The caller holds the same agent transition lease as the original transfer. */
export async function retryTransferRollback(runtime: AgentRuntime): Promise<boolean> {
  const restore = pending.get(runtime);
  if (!restore) return false;
  try {
    await restore();
    pending.delete(runtime);
    return true;
  } catch (cause) {
    throw Object.assign(new Error('Queued input is frozen. Check storage and retry the move or sleep before sending more input.'), { cause });
  }
}
