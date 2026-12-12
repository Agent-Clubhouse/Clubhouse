import { readHandoffMetadata } from './handoff-metadata-read';
import { assertHandoffControlAuthority, handoffControlPrecondition } from './handoff-control-authority';
import { HANDOFF_LIMITS } from '../../shared/handoffs';
import { parseHandoffCancellation, type HandoffCancellation, type HandoffCommandStorage } from './handoff-coordinator';
import { createSettingsStore, type SettingsStore } from './settings-store';

interface Notice { key: string; version: number; state: 'claimed' | 'delivered' }
/** An undelivered claim older than this may be sent again. Nothing downstream drops a repeat, so it is well above a normal send. */
const NOTICE_CLAIM_MS = 2 * 60_000;
interface CommandFile { v: 1; commands: HandoffCancellation[]; notices: Notice[]; acknowledgements?: Record<string, number>; undelivered?: string[] }

/** Passive committed read; a phone GET never repairs or initializes the command host. */
export function inspectHandoffCancellations(): HandoffCancellation[] {
  const raw = readHandoffMetadata('handoff-commands.json', 8 * 1024 * 1024);
  if (raw === undefined) return [];
  return parseFile(raw).commands;
}

function parseFile(raw: unknown): CommandFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid handoff commands.');
  const value = raw as CommandFile;
  if (value.v !== 1 || Object.keys(value).some((key) => !['v', 'commands', 'notices', 'acknowledgements', 'undelivered'].includes(key))
    || !Array.isArray(value.commands) || value.commands.length > HANDOFF_LIMITS.records
    || !Array.isArray(value.notices) || value.notices.length > HANDOFF_LIMITS.records * 2) throw new Error('Invalid handoff commands.');
  const commands = value.commands.map(parseHandoffCancellation);
  if (new Set(commands.map((command) => command.id)).size !== commands.length) throw new Error('Invalid handoff commands.');
  for (const notice of value.notices) {
    if (!notice || typeof notice !== 'object' || Object.keys(notice).some((key) => !['key', 'version', 'state'].includes(key))
      || typeof notice.key !== 'string' || !notice.key || notice.key.length > 256 || notice.key.includes('\0')
      || !Number.isInteger(notice.version) || notice.version < 1 || notice.version > HANDOFF_LIMITS.history
      || !['claimed', 'delivered'].includes(notice.state)) throw new Error('Invalid handoff commands.');
  }
  if (new Set(value.notices.map((notice) => notice.key)).size !== value.notices.length) throw new Error('Invalid handoff commands.');
  const acknowledgements = value.acknowledgements ?? {};
  const undelivered = value.undelivered ?? [];
  const uuid = /^[0-9a-f-]{36}$/;
  if (!acknowledgements || typeof acknowledgements !== 'object' || Array.isArray(acknowledgements) || Object.keys(acknowledgements).length > HANDOFF_LIMITS.records
    || Object.entries(acknowledgements).some(([id, version]) => !uuid.test(id) || !Number.isInteger(version) || version < 1 || version > HANDOFF_LIMITS.history)
    || !Array.isArray(undelivered) || undelivered.length > HANDOFF_LIMITS.records || undelivered.some((id) => typeof id !== 'string' || !uuid.test(id))) throw new Error('Invalid handoff commands.');
  return structuredClone({ v: 1, commands, notices: value.notices, acknowledgements, undelivered });
}

/** Cancellation and notice claims are durable before any network/runtime side effect.
 * Only a delivered notice is final. Claim times stay in memory, so a claim left by
 * an earlier launch is retried at once and the saved file keeps its shape. */
export class HandoffCommandStore implements HandoffCommandStorage {
  private readonly disk: SettingsStore<CommandFile>;
  private committed: CommandFile | undefined;
  private loadFailed = false;
  private lock: Promise<unknown> = Promise.resolve();
  private readonly claimedAt = new Map<string, number>();
  constructor() {
    this.disk = createSettingsStore('handoff-commands.json', { v: 1, commands: [], notices: [] }, parseFile, {
      atomic: true, mode: 0o600, rollBackFailedSaves: true,
      onLoad: (result) => {
        if ('error' in result) this.loadFailed = (result.error as NodeJS.ErrnoException)?.code !== 'ENOENT';
        else {
          try { parseFile(JSON.parse(result.raw)); }
          catch {
            // telemetry-exempt: fail closed below; never log raw commands
            this.loadFailed = true;
          }
        }
      },
    });
  }
  private snapshot(): CommandFile {
    if (!this.committed) {
      const raw = this.disk.get();
      if (this.loadFailed) throw new Error('Handoff commands are unreadable; they have not been overwritten.');
      this.committed = parseFile(raw);
    }
    return this.committed;
  }
  /** Publish any retry-clock change under the same lock, only once the notice is durable. */
  private change(update: (file: CommandFile) => void | (() => void), beforeChange?: () => void): Promise<void> {
    const precondition = handoffControlPrecondition();
    const work = async () => {
      assertHandoffControlAuthority();
      beforeChange?.();
      const next = structuredClone(this.snapshot());
      const afterSave = update(next);
      const checked = parseFile(next);
      await this.disk.save(checked, precondition);
      this.committed = checked;
      if (afterSave) afterSave();
    };
    const result = this.lock.then(work, work);
    this.lock = result;
    return result;
  }
  list(): HandoffCancellation[] { return structuredClone(this.snapshot().commands); }
  put(raw: HandoffCancellation): Promise<void> {
    const command = parseHandoffCancellation(raw);
    return this.change((file) => {
      const existing = file.commands.find((item) => item.id === command.id);
      if (existing && JSON.stringify(existing) !== JSON.stringify(command)) throw new Error('Conflicting handoff cancellation.');
      if (!existing) file.commands.push(command);
    });
  }
  remove(operationId: string, beforeChange?: () => void): Promise<void> {
    return this.change((file) => { file.commands = file.commands.filter((command) => command.operationId !== operationId); }, beforeChange);
  }
  isUndelivered(id: string): boolean { return this.snapshot().undelivered?.includes(id) ?? false; }
  markUndelivered(id: string): Promise<void> { return this.change((file) => { file.undelivered = [...new Set([...(file.undelivered ?? []), id])]; }); }
  markAttempted(id: string): Promise<void> { return this.change((file) => { file.undelivered = file.undelivered?.filter((entry) => entry !== id); }); }
  acknowledged(id: string): number | undefined { return this.snapshot().acknowledgements?.[id]; }
  acknowledge(id: string, version: number, beforeChange?: () => void): Promise<void> { return this.change((file) => { (file.acknowledgements ??= {})[id] = version; }, beforeChange); }
  prune(retained: ReadonlySet<string>): Promise<void> {
    return this.change((file) => {
      file.notices = file.notices.filter((notice) => retained.has(notice.key.split(':')[0]));
      file.acknowledgements = Object.fromEntries(Object.entries(file.acknowledgements ?? {}).filter(([id]) => retained.has(id)));
      file.undelivered = file.undelivered?.filter((id) => retained.has(id));
      return () => {
        const pending = new Set(file.notices.filter((notice) => notice.state === 'claimed').map((notice) => `${notice.key}:${notice.version}`));
        for (const key of this.claimedAt.keys()) if (!pending.has(key)) this.claimedAt.delete(key);
      };
    });
  }
  async claimNotice(key: string, version: number): Promise<boolean> {
    let claimed = false;
    await this.change((file) => {
      const notice = file.notices.find((item) => item.key === key);
      const now = Date.now(), since = now - (this.claimedAt.get(`${key}:${version}`) ?? -Infinity);
      if (notice && (notice.version > version
        || notice.version === version && (notice.state === 'delivered' || since >= 0 && since < NOTICE_CLAIM_MS))) return;
      file.notices = file.notices.filter((item) => item.key !== key);
      file.notices.push({ key, version, state: 'claimed' });
      return () => {
        if (notice) this.claimedAt.delete(`${key}:${notice.version}`);
        this.claimedAt.set(`${key}:${version}`, Date.now());
        claimed = true;
      };
    });
    return claimed;
  }
  deliveredNotice(key: string, version: number): Promise<void> {
    return this.change((file) => {
      const notice = file.notices.find((item) => item.key === key && item.version === version);
      if (notice) notice.state = 'delivered';
      return () => { this.claimedAt.delete(`${key}:${version}`); };
    });
  }
  hasNotice(key: string, version: number): boolean {
    return this.snapshot().notices.some((notice) => notice.key === key && notice.version >= version && notice.state === 'delivered');
  }
}
