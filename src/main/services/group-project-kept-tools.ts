/**
 * Tools kept off on this computer for members of its copies, beyond what the copy's record says: what a host accepted
 * that the copy hasn't caught up with, and what stays off here because the host didn't take the change.
 */
import { applyMemberToolChange, type QueuedWrite, type WriteResult } from '../../shared/group-project-network';
import { keyedSerialQueue } from '../util/serial-queue';
import { NETWORK_STATE, storedList } from './group-project-json-file';
import { networkAcceptedPath, networkKeptToolsPath } from './group-project-paths';
import { sameJson, switchChanges, turnedOff } from './group-project-write-rules';

/** Tools kept off on this copy for one member, because its host didn't take the change. */
interface KeptToolsRow { groupProjectId: string; address: string; tools: string[] }

/** A member's tools off by a change the host applied at `seq`. */
interface AcceptedTools { groupProjectId: string; address: string; tools: string[]; seq: number }

/** Rows of members' turned-off tools. One wrong row makes the file unreadable, so a copy holds its tools off. */
function memberToolRows<T extends KeptToolsRow>(rows: T[], valid: (row: T) => boolean = () => true): T[] {
  if (!rows.every((row) => row && typeof row.groupProjectId === 'string' && typeof row.address === 'string'
    && Array.isArray(row.tools) && row.tools.every((tool) => typeof tool === 'string') && valid(row))) {
    throw new Error('Saved tool switches are unreadable.');
  }
  return rows;
}

export class KeptTools {
  private kept = storedList<KeptToolsRow>(networkKeptToolsPath, NETWORK_STATE, { rows: (saved) => memberToolRows(saved) });

  /**
   * A missing file reads as empty by design: it is first written when a host applies a switch
   * change, so before that there is nothing to hold. A file that is there but wrong throws.
   */
  private accepted = storedList<AcceptedTools>(networkAcceptedPath, NETWORK_STATE, {
    rows: (saved) => memberToolRows(saved, (row) => Number.isSafeInteger(row.seq)),
  });
  /** Every read-modify-write of these two files. */
  private files = keyedSerialQueue();

  load(): Promise<KeptToolsRow[]> { return this.kept.load(); }

  loadAccepted(): Promise<AcceptedTools[]> { return this.accepted.load(); }

  /**
   * Keep what an applied switch change turned off until the copy here has
   * caught up with it: until then its record is the one from before. Saved
   * before the change leaves the outbox.
   */
  async keepAccepted(batch: QueuedWrite[], results: readonly WriteResult[], seqOf: (groupProjectId: string) => Promise<number>): Promise<void> {
    for (const result of results) {
      const item = batch.find((entry) => entry.id === result.id);
      if (result.status !== 'applied' || !item) continue;
      const changes = switchChanges(item.write);
      if (changes.length === 0) continue;
      await this.files('accepted', async () => {
        const id = item.groupProjectId;
        const synced = await seqOf(id);
        let items = await this.accepted.load();
        for (const [address, change] of changes) {
          const same = (e: AcceptedTools) => e.groupProjectId === id && e.address === address;
          const earlier = items.find(same);
          // The latest answer for a member stands.
          if (earlier && earlier.seq > result.seq) continue;
          const tools = 'list' in change ? change.list : applyMemberToolChange(earlier && earlier.seq > synced ? earlier.tools : [], change);
          items = [...items.filter((e) => !same(e)), ...(tools.length > 0 ? [{ groupProjectId: id, address, tools, seq: result.seq }] : [])];
        }
        await this.accepted.save(items);
      });
    }
  }

  /** A change's outcome here: what it turned off stays off unless the host took it; what the host took is its to say. */
  async keepSwitches(item: QueuedWrite, taken: boolean, assertCurrent?: () => void): Promise<void> {
    const changes = switchChanges(item.write);
    if (changes.length === 0) return;
    await this.files('kept-tools', async () => {
      const byMember = new Map((await this.kept.load()).map((entry) => [`${entry.groupProjectId}\n${entry.address}`, entry]));
      for (const [address, change] of changes) {
        const key = `${item.groupProjectId}\n${address}`;
        const had = byMember.get(key)?.tools ?? [];
        // An older whole list the host took says everything about that member.
        const decided = 'list' in change ? new Set([...had, ...change.list]) : new Set([...turnedOff(change), ...change.on]);
        const tools = taken ? had.filter((tool) => !decided.has(tool)) : [...new Set([...had, ...turnedOff(change)])];
        if (tools.length > 0) byMember.set(key, { groupProjectId: item.groupProjectId, address, tools });
        else byMember.delete(key);
      }
      // Never trimmed: a row that goes turns its tools back on here.
      const items = [...byMember.values()];
      if (sameJson(items, await this.kept.load())) return;
      // Turning back on needs the answer to still hold; keeping off doesn't.
      if (taken) assertCurrent?.();
      await this.kept.save(items);
    });
  }
}
