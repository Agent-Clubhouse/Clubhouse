/**
 * Tells a sender what became of its message once the driver has it. Handing it over is not receipt:
 * only the provider's own acknowledgement of this very input is ('confirmed').
 */
import type { ChatDriverSession, MessageReceipt } from '../../../shared/chat';
import { appLog } from '../log-service';

type Report = (receipt: MessageReceipt) => void;

const MAX_OPEN = 256;
/** A provider starts input it queued right after a turn, but some only report that turn with the first words of the reply. */
export const QUEUED_START_WAIT_MS = 60_000;

interface OpenInput {
  session: ChatDriverSession;
  reports: Report[];
  doubted: boolean;
  /** It started a turn of its own. Other input may be read in the running turn or start a later one. */
  startsTurn: boolean;
  /** A turn started since it was sent. */
  turnSeen: boolean;
}

export function reportReceipt(report: Report | undefined, receipt: MessageReceipt): void {
  try { report?.(receipt); }
  catch {
    // telemetry-exempt: a sender's bookkeeping never affects the runtime.
    appLog('core:chat', 'warn', 'Could not report a message receipt');
  }
}

export class MessageReceipts {
  private readonly open = new Map<string, OpenInput>();
  private idle: { session: ChatDriverSession; timer: ReturnType<typeof setTimeout> } | undefined;

  /** Before the handoff, so an acknowledgement during it counts. */
  sending(session: ChatDriverSession, inputId: string, reports: ReadonlyArray<Report | undefined>): void {
    const wanted = reports.filter((report): report is Report => !!report);
    if (!wanted.length) return;
    this.open.set(inputId, { session, reports: wanted, doubted: false, startsTurn: false, turnSeen: false });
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

  /** The driver took it as the start of a turn, not into a running one or its own queue. */
  startsTurn(inputId: string): void {
    const entry = this.open.get(inputId);
    if (entry) entry.startsTurn = true;
  }

  turnStarted(session: ChatDriverSession): void {
    this.clearIdle(session);
    for (const entry of this.open.values()) if (entry.session === session) entry.turnSeen = true;
  }

  /**
   * A turn ended without the acknowledgement: doubt for the input that started it. Input the provider
   * may still hold is doubted only once no turn follows to read it. An acknowledgement still counts after a doubt.
   */
  turnEnded(session: ChatDriverSession): void {
    this.clearIdle(session);
    const open = [...this.open.values()].filter(entry => entry.session === session && !entry.doubted);
    for (const entry of open) if (entry.startsTurn && entry.turnSeen) this.doubt(entry);
    if (open.every(entry => entry.doubted)) return;
    clearTimeout(this.idle?.timer);
    const timer = setTimeout(() => {
      this.idle = undefined;
      for (const entry of this.open.values()) if (entry.session === session) this.doubt(entry);
    }, QUEUED_START_WAIT_MS);
    timer.unref?.();
    this.idle = { session, timer };
  }

  /** Nothing more is heard from this session. */
  sessionGone(session: ChatDriverSession): void {
    this.clearIdle(session);
    for (const [inputId, entry] of this.open) if (entry.session === session) this.giveUp(inputId);
  }

  private clearIdle(session: ChatDriverSession): void {
    if (this.idle?.session !== session) return;
    clearTimeout(this.idle.timer);
    this.idle = undefined;
  }

  private giveUp(inputId: string): void {
    const entry = this.open.get(inputId);
    this.open.delete(inputId);
    if (entry) this.doubt(entry);
  }

  private doubt(entry: OpenInput): void {
    if (entry.doubted) return;
    entry.doubted = true;
    for (const report of entry.reports) reportReceipt(report, 'unconfirmed');
  }
}
