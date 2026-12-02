/** Main-owned local MCP value editing. No IPC, provider lookup, launch or recovery here. */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomBytes, randomUUID } from 'crypto';
import { CODEX_MCP_EDIT_LIMITS, planCodexMcpEdits, type LocalCodexMcpView, type LocalCodexMcpSave } from '../../shared/codex-mcp-edit';

export interface LocalCodexMcpSelection {
  root: string; key: string;
  /** Original selected provider/agent/document witness, checked synchronously at publication/replacement. */
  current(): void;
  /** Re-resolve asynchronous selection facts before the final synchronous fence. */
  prepare?(): Promise<void>;
}
const fail = (): never => { throw new Error('codex_mcp_edit_unavailable'); };
const identity = (s: fs.BigIntStats) => `${s.dev}:${s.ino}`;
const version = (s: fs.BigIntStats) => `${identity(s)}:${s.mode}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
function bytes(file: string, expected?: fs.BigIntStats): { bytes: Buffer; stat: fs.BigIntStats } {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(CODEX_MCP_EDIT_LIMITS.bytes)
    || expected && version(expected) !== version(before)) return fail();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true }); if (version(stat) !== version(before)) return fail();
    const out = Buffer.alloc(Number(stat.size) + 1); let size = 0;
    while (size < out.length) { const count = fs.readSync(fd, out, size, out.length - size, size); if (!count) break; size += count; }
    if (size !== Number(stat.size) || version(fs.fstatSync(fd, { bigint: true })) !== version(stat)
      || version(fs.lstatSync(file, { bigint: true })) !== version(stat)) return fail();
    return { bytes: out.subarray(0, size), stat };
  } finally { fs.closeSync(fd); }
}
function capture(selection: LocalCodexMcpSelection) {
  selection.current(); if (!path.isAbsolute(selection.root) || !selection.key) return fail();
  const anchor = fs.realpathSync(selection.root), root = fs.lstatSync(anchor, { bigint: true });
  const directory = path.join(anchor, '.codex'), parent = fs.lstatSync(directory, { bigint: true });
  if (!root.isDirectory() || !parent.isDirectory() || parent.isSymbolicLink()) return fail();
  const file = path.join(directory, 'config.toml'), original = bytes(file);
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original.bytes);
  const plan = planCodexMcpEdits(raw);
  const namespace = () => {
    selection.current();
    const nowRoot = fs.lstatSync(anchor, { bigint: true }), nowParent = fs.lstatSync(directory, { bigint: true });
    if (fs.realpathSync(selection.root) !== anchor || !nowRoot.isDirectory() || identity(nowRoot) !== identity(root)
      || !nowParent.isDirectory() || nowParent.isSymbolicLink() || identity(nowParent) !== identity(parent)) return fail();
  };
  const current = () => { namespace(); if (!bytes(file, original.stat).bytes.equals(original.bytes)) return fail(); };
  current(); return { file, directory, original, raw, plan, namespace, current };
}
type Source = ReturnType<typeof capture>;
interface Row { owner: object; selection: LocalCodexMcpSelection; source: Source; expires: number; active: boolean }

export function createLocalCodexMcpEditor(now = Date.now) {
  const ownerEpochs = new WeakMap<object, number>(); let epoch = 0;
  const rows = new Map<string, Row>(), inflight = new Set<Row>(), locks = new Map<string, Promise<unknown>>();
  const expire = () => { for (const [token, row] of rows) if (row.expires <= now()) { row.active = false; rows.delete(token); } };
  const retire = (owner: object) => {
    ownerEpochs.set(owner, (ownerEpochs.get(owner) ?? 0) + 1);
    for (const [token, row] of rows) if (row.owner === owner) { row.active = false; rows.delete(token); }
    for (const row of inflight) if (row.owner === owner) row.active = false;
  };
  async function read(owner: object, selection: LocalCodexMcpSelection): Promise<LocalCodexMcpView> {
    try {
      selection = Object.freeze({ ...selection });
      const originalEpoch = epoch, originalOwner = ownerEpochs.get(owner) ?? 0;
      expire(); if (rows.size + inflight.size >= 32) return fail();
      await selection.prepare?.(); selection.current();
      if (originalEpoch !== epoch || originalOwner !== (ownerEpochs.get(owner) ?? 0)) return fail();
      if (rows.size + inflight.size >= 32) return fail();
      const source = capture(selection), token = randomBytes(32).toString('hex');
      source.current(); rows.set(token, { owner, selection: { ...selection }, source, expires: now() + 5 * 60_000, active: true });
      return { token, values: source.plan.values };
    } catch {
      // telemetry-exempt: bounded refusal only; native paths/content/parser diagnostics stay private.
      return fail();
    }
  }
  async function replace(row: Row, next: string, selected: LocalCodexMcpSelection): Promise<LocalCodexMcpSave> {
    const { source } = row;
    const current = () => { if (!row.active || row.expires <= now()) return fail(); selected.current(); source.current(); };
    let temporary: string | undefined, owned: string | undefined, attempted = false, committed = false, cleanupFailed = false;
    let result: LocalCodexMcpSave = { status: 'not_applied' };
    try {
      await selected.prepare?.(); await row.selection.prepare?.(); current();
      if (next === source.raw) return { status: 'unchanged' };
      temporary = path.join(source.directory, `.clubhouse-codex-mcp-${randomUUID()}.tmp`);
      const out = await fsp.open(temporary, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      try {
        owned = identity(await out.stat({ bigint: true })); current();
        await out.writeFile(next, 'utf8'); await out.sync(); current();
      } finally { await out.close(); }
      const staged = bytes(temporary);
      if (identity(staged.stat) !== owned || !staged.bytes.equals(Buffer.from(next, 'utf8'))) return fail();
      await selected.prepare?.(); await row.selection.prepare?.(); current();
      // Final expected-content and namespace checks and atomic rename share one synchronous turn.
      const fd = fs.openSync(temporary, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (version(fs.fstatSync(fd, { bigint: true })) !== version(staged.stat) || version(fs.lstatSync(temporary, { bigint: true })) !== version(staged.stat)) return fail();
        fs.fsyncSync(fd);
        current();
        const finalTemp = bytes(temporary);
        if (identity(finalTemp.stat) !== owned || !finalTemp.bytes.equals(Buffer.from(next, 'utf8'))) return fail();
        fs.fchmodSync(fd, Number(source.original.stat.mode) & 0o777);
        attempted = true; fs.renameSync(temporary, source.file); committed = true;
      } finally {
        if (!committed) {
          try {
            const temp = fs.lstatSync(temporary, { bigint: true }), held = fs.fstatSync(fd, { bigint: true });
            // Never change a committed primary or a replacement inode. An orphaned draft stays private.
            if (temp.isFile() && !temp.isSymbolicLink() && temp.nlink === 1n && identity(temp) === owned && identity(held) === owned) fs.fchmodSync(fd, 0o600);
          } catch { /* telemetry-exempt: an absent/moved/replaced temporary is not ours to chmod by name */ }
        }
        fs.closeSync(fd);
      }
      if (!row.active) return fail(); selected.current(); source.namespace();
      const applied = bytes(source.file);
      if (identity(applied.stat) !== owned || !applied.bytes.equals(Buffer.from(next, 'utf8'))) return fail();
      result = { status: 'saved' };
    } catch {
      // telemetry-exempt: sanitized native outcome is returned; never log config values or filesystem paths.
      if (attempted || committed) result = { status: 'unknown' };
      else {
        try { current(); result = { status: 'not_applied' }; } catch {
          // telemetry-exempt: a failed original witness becomes a bounded stale result.
          result = { status: 'stale' };
        }
      }
    } finally {
      if (temporary) {
        try {
          source.namespace(); const stat = fs.lstatSync(temporary, { bigint: true });
          if (!owned || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || identity(stat) !== owned) cleanupFailed = true;
          else fs.unlinkSync(temporary);
        } catch (error) {
          // telemetry-exempt: report withheld cleanup in the result without exposing native details.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupFailed = true;
        }
      }
    }
    return { ...result, ...(cleanupFailed && { cleanupFailed }) };
  }
  async function save(owner: object, token: string, changes: unknown, selection: LocalCodexMcpSelection): Promise<LocalCodexMcpSave> {
    selection = Object.freeze({ ...selection });
    expire(); const row = rows.get(token);
    if (!row || row.owner !== owner) return { status: 'read_retired' };
    rows.delete(token); // One admission, including concurrent duplicates and uncertain native outcomes.
    if (selection.key !== row.selection.key || selection.root !== row.selection.root) return { status: 'stale' };
    let next: string;
    try { next = row.source.plan.apply(changes); } catch {
      // telemetry-exempt: malformed/unsupported proposals have a bounded no-effect result.
      return { status: 'not_applied' };
    }
    inflight.add(row);
    const key = row.source.file, prior = locks.get(key) ?? Promise.resolve();
    const work = prior.catch(() => {}).then(() => replace(row, next, selection)); locks.set(key, work);
    try { return await work; } finally { inflight.delete(row); row.active = false; if (locks.get(key) === work) locks.delete(key); }
  }
  return { read, save, retire, close: () => { epoch++; for (const row of [...rows.values(), ...inflight]) row.active = false; rows.clear(); } };
}
