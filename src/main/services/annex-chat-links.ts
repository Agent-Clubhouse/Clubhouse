import * as fsp from 'fs/promises';
import * as path from 'path';
import { inspectChatLink } from './agent-runtime/chat-files';

/** A folder's listing page stops here and says it was cut short, with a cursor for the next page. */
export const MOBILE_LINK_MAX_ENTRIES = 500;
/** More entries than this in one folder and the listing is refused whole, rather than answered from a part of it. */
export const MOBILE_LINK_MAX_SCANNED = 200_000;
/** Longest `cursor` query value: a name of 255 bytes, base64url encoded, with room. */
const MAX_CURSOR_LENGTH = 1400;
/** Longer than desktop resolution takes: the href is refused as `not_allowed`, not looked up. */
const MAX_HREF_LENGTH = 1024;

/** A request the route can't take: the phone sent something it shouldn't have. */
export class MobileLinkQueryError extends Error {}

/** A name's cursor is the name itself, base64url: stable when the folder changes, unlike an offset. */
export const encodeLinkCursor = (name: string): string => Buffer.from(name, 'utf8').toString('base64url');
function decodeLinkCursor(cursor: string): string {
  if (!cursor || cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new MobileLinkQueryError('Invalid cursor');
  const name = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!name || name.includes('\0') || encodeLinkCursor(name) !== cursor) throw new MobileLinkQueryError('Invalid cursor');
  return name;
}

export type MobileLinkEntry = { name: string; kind: 'file' | 'directory' | 'symlink' | 'other'; size?: number };

/**
 * Where a chat link points, for a phone (#3208): `GET /api/v1/mobile/agents/:id/link?href=`.
 * Resolved exactly as desktop chat links are (`inspectChatLink`, behind
 * `resolveChatLink`): relative against the agent's worktree, absolute as is,
 * percent-decoded, `#heading` dropped, network and device paths refused,
 * symlinks resolved. No folder confinement (#2478), as for `/content`. A
 * folder comes with a bounded listing, a page at a time: `cursor` (from the
 * last page) continues after the last name it listed. Behind the same rich content setting
 * as `/content`, rechecked after the read.
 */
export async function readMobileChatLink(query: URLSearchParams, agentId: string, enabled: () => boolean) {
  if (!enabled()) throw new Error('Rich content disabled');
  const href = query.get('href');
  if ([...query.keys()].some((key) => key !== 'href' && key !== 'cursor') || query.getAll('href').length !== 1 || query.getAll('cursor').length > 1 || !href) {
    throw new MobileLinkQueryError('Invalid link request');
  }
  const cursor = query.get('cursor');
  const after = cursor === null ? undefined : decodeLinkCursor(cursor);
  const target = href.length > MAX_HREF_LENGTH ? { type: 'not_allowed' as const } : await inspectChatLink(agentId, href);
  let result;
  if (target.type === 'file') {
    result = { version: 1, type: 'file', path: target.path, name: path.basename(target.path), kind: target.kind, size: target.size };
  } else if (target.type === 'directory') {
    const listing = await listFolder(target.path, MOBILE_LINK_MAX_ENTRIES, after);
    result = listing
      ? { version: 1, type: 'directory', path: target.path, name: path.basename(target.path), ...listing }
      : { version: 1, type: 'not_allowed' };
  } else {
    result = { version: 1, type: target.type, ...(target.type === 'missing' && { error: 'not_found' }) };
  }
  if (!enabled()) throw new Error('Rich content disabled');
  return result;
}

/**
 * Up to `max` entries of a folder, sorted by name, from the first name after `after`
 * (or the start), or undefined when it can't be read. The page is the smallest names,
 * so continuing from the last one lists every entry once, whatever order the OS reads
 * the folder in; only `max + 1` names are held at a time. `truncated` says there are
 * more, and `cursor` continues. A folder of more than MOBILE_LINK_MAX_SCANNED entries
 * is answered with no entries, `truncated`, `tooManyEntries` and no cursor: no page of
 * it could be told apart from a part of the folder. Symlinks are listed as themselves,
 * not followed: one could name a network path. Sizes are for regular files only.
 */
export async function listFolder(dir: string, max: number, after?: string): Promise<{ entries: MobileLinkEntry[]; truncated: boolean; cursor?: string; tooManyEntries?: true } | undefined> {
  let handle;
  try {
    handle = await fsp.opendir(dir);
  } catch {
    // telemetry-exempt: the folder is answered as not_allowed.
    return undefined;
  }
  const found: Array<{ name: string; kind: MobileLinkEntry['kind'] }> = [];
  let scanned = 0;
  try {
    // Leaving the loop early closes the handle.
    for await (const entry of handle) {
      if (++scanned > MOBILE_LINK_MAX_SCANNED) return { entries: [], truncated: true, tooManyEntries: true };
      if (after !== undefined && entry.name <= after) continue;
      if (found.length > max && entry.name > found[found.length - 1].name) continue;
      const kind = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other';
      let at = found.length;
      while (at > 0 && found[at - 1].name > entry.name) at--;
      found.splice(at, 0, { name: entry.name, kind });
      if (found.length > max + 1) found.pop();
    }
  } catch {
    // telemetry-exempt: a folder that fails partway is answered as not_allowed.
    return undefined;
  }
  const truncated = found.length > max;
  const page = found.slice(0, max);
  const entries = await Promise.all(page.map(async (entry): Promise<MobileLinkEntry> => {
    if (entry.kind !== 'file') return entry;
    const st = await fsp.lstat(path.join(dir, entry.name)).catch((): null => null);
    return st ? { ...entry, size: st.size } : entry;
  }));
  return { entries, truncated, ...(truncated && { cursor: encodeLinkCursor(page[page.length - 1].name) }) };
}
