import { HANDOFF_ARTIFACT_IN_FLIGHT, HANDOFF_ARTIFACT_LIMITS, HANDOFF_ARTIFACT_READ_LIMITS } from '../../shared/handoff-artifacts';
import { HandoffArtifactError } from './handoff-artifact-errors';

interface Waiter { peer: string; start(): void }
/** Shared by saves: two files from one peer must share the four network-read slots. */
export class HandoffArtifactReadQueue {
  private readonly peers = new Map<string, number>();
  private active = 0;
  private readonly waiting: Waiter[] = [];
  async run<T>(peer: string, signal: AbortSignal, current: () => void, read: () => Promise<T>): Promise<T> {
    current();
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) this.waiting.splice(index, 1);
        signal.removeEventListener('abort', cancel);
        reject(new HandoffArtifactError('interrupted'));
      };
      const waiter: Waiter = { peer, start: () => { signal.removeEventListener('abort', cancel); resolve(); } };
      if (signal.aborted) { cancel(); return; }
      if (this.waiting.length >= HANDOFF_ARTIFACT_LIMITS.active * HANDOFF_ARTIFACT_IN_FLIGHT) { reject(new HandoffArtifactError('busy')); return; }
      signal.addEventListener('abort', cancel, { once: true });
      this.waiting.push(waiter); this.drain();
    });
    try {
      if (signal.aborted) throw new HandoffArtifactError('interrupted');
      current(); return await read();
    } finally {
      this.active--; const left = this.peers.get(peer)! - 1;
      if (left) this.peers.set(peer, left); else this.peers.delete(peer);
      this.drain();
    }
  }
  private drain(): void {
    while (this.active < HANDOFF_ARTIFACT_READ_LIMITS.total) {
      const index = this.waiting.findIndex(value => (this.peers.get(value.peer) ?? 0) < HANDOFF_ARTIFACT_READ_LIMITS.perPeer);
      if (index < 0) return;
      const [waiter] = this.waiting.splice(index, 1);
      this.active++; this.peers.set(waiter.peer, (this.peers.get(waiter.peer) ?? 0) + 1); waiter.start();
    }
  }
}
