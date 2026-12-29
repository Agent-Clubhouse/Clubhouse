import type { QueueStopFreezeHandle } from '../../shared/chat';
import { clearPreservedQueue, readPreservedQueue, savePreservedQueue, validatePreservedQueue } from './provider-move-bootstrap';

/** Used inside the agent transition lease. Preflight every target before publishing
 * any copy. Only quota moves already support merging earlier saved messages. */
export async function prepareQueueTransfer(id: string, freeze: QueueStopFreezeHandle, options: { mergePrior?: boolean } = {}) {
  const messages = freeze.snapshot().queuedMessages;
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
    async save() {
      check();
      if (!messages.length) return;
      const count = await savePreservedQueue(id, combined, { strictCount: true });
      written = count > 0;
      if (count !== combined.length) throw new Error('Could not preserve all queued messages.');
    },
    async rollback() {
      if (!written) return;
      // A failed close restores the original objects. Never erase the only
      // copy after an exit. Callers thaw only after a successful restoration.
      check();
      if (prior.length) {
        const restored = await savePreservedQueue(id, prior, { strictCount: true });
        if (restored !== prior.length) throw new Error('Could not restore the prior queue.');
      } else await clearPreservedQueue(id, { strict: true });
    },
  };
}

export type QueueTransfer = Awaited<ReturnType<typeof prepareQueueTransfer>>;
