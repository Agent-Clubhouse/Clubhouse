import { session, type Session } from 'electron';
import { randomUUID } from 'crypto';
import { HTML_PREVIEW_LIMITS } from '../../shared/html-preview';
export interface HtmlPreviewSlot {
  partition: string;
  session: Session;
  state: 'leased' | 'clearing' | 'available' | 'retired';
  protocols: Array<'http' | 'https'>;
  clearing?: Promise<void>;
}
/** Electron retains Session objects. Bound the native contexts as well as active guests. */
export class HtmlPreviewSessions {
  readonly slots: HtmlPreviewSlot[] = [];
  acquire(): HtmlPreviewSlot {
    const available = this.slots.find((slot) => slot.state === 'available');
    if (available) {
      available.state = 'leased';
      return available;
    }
    if (this.slots.length >= HTML_PREVIEW_LIMITS.active)
      throw new Error(
        'All isolated HTML Preview slots are in use or unavailable. Close another view, then retry. Source remains available.',
      );
    const partition = 'html-preview-' + randomUUID();
    const slot: HtmlPreviewSlot = {
      partition,
      session: session.fromPartition(partition, { cache: false }),
      state: 'leased',
      protocols: [],
    };
    this.slots.push(slot);
    // Never accumulate download listeners on successive leases.
    slot.session.on('will-download', (event) => event.preventDefault());
    return slot;
  }
  release(slot: HtmlPreviewSlot, guestTerminated: Promise<boolean>): Promise<void> {
    if (slot.state !== 'leased') return slot.clearing || Promise.resolve();
    slot.state = 'clearing';
    slot.clearing = (async () => {
      try {
        // No old guest, callback, connection or cached file state may survive admission.
        if (!(await guestTerminated)) throw new Error('Guest termination was not observed');
        await slot.session.closeAllConnections();
        await slot.session.clearData();
        await slot.session.clearStorageData();
        await slot.session.clearCache();
        await slot.session.clearCodeCaches({});
        await slot.session.clearHostResolverCache();
        await slot.session.clearAuthCache();
        slot.session.setCertificateVerifyProc(null);
        for (const scheme of slot.protocols) slot.session.protocol.unhandle(scheme);
        slot.protocols.length = 0;
        slot.state = 'available';
      } catch {
        // telemetry-exempt: failed private-session clearing permanently refuses this slot; no content or identity is logged.
        slot.state = 'retired';
      }
    })();
    return slot.clearing;
  }
}
