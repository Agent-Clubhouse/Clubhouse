/**
 * Tells a sender what became of its message once the driver has it. Handing it over is not receipt:
 * only the provider's own acknowledgement of this very input is ('confirmed').
 */
import type { ChatDriverSession, MessageReceipt } from '../../../shared/chat';
import { appLog } from '../log-service';

type Report = (receipt: MessageReceipt) => void;

const MAX_OPEN = 256;

export function reportReceipt(report: Report | undefined, receipt: MessageReceipt): void {
  try { report?.(receipt); }
  catch {
    // telemetry-exempt: a sender's bookkeeping never affects the runtime.
    appLog('core:chat', 'warn', 'Could not report a message receipt');
  }
}

export class MessageReceipts {
  private readonly open = new Map<string, { session: ChatDriverSession; reports: Report[]; doubted: boolean }>();

  /** Before the handoff, so an acknowledgement during it counts. */
  sending(session: ChatDriverSession, inputId: string, reports: ReadonlyArray<Report | undefined>): void {
    const wanted = reports.filter((report): report is Report => !!report);
    if (!wanted.length) return;
    this.open.set(inputId, { session, reports: wanted, doubted: false });
    while (this.open.size > MAX_OPEN) this.giveUp(this.open.keys().next().value!);
  }

  acknowledged(session: ChatDriverSession, inputId: string): void {
    const entry = this.open.get(inputId);
    if (entry?.session !== session) return;
    this.open.delete(inputId);
    for (const report of entry.reports) reportReceipt(report, 'confirmed');
  }

  /** The sender learns the outcome another way. */
  forget(inputId: string): void {
    this.open.delete(inputId);
  }

  /** A turn ended without the acknowledgement. It can still come, for input that starts the next turn. */
  turnEnded(session: ChatDriverSession): void {
    for (const entry of this.open.values()) if (entry.session === session) this.doubt(entry);
  }

  /** Nothing more is heard from this session. */
  sessionGone(session: ChatDriverSession): void {
    for (const [inputId, entry] of this.open) if (entry.session === session) this.giveUp(inputId);
  }

  private giveUp(inputId: string): void {
    const entry = this.open.get(inputId);
    this.open.delete(inputId);
    if (entry) this.doubt(entry);
  }

  private doubt(entry: { reports: Report[]; doubted: boolean }): void {
    if (entry.doubted) return;
    entry.doubted = true;
    for (const report of entry.reports) reportReceipt(report, 'unconfirmed');
  }
}
