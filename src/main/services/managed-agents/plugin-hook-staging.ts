/** Private immutable snapshots. No provider directory is a staging or cleanup target. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { ExecutionPlanDigest } from '../../../shared/managed-agents-types';
import type { SkillFile } from '../../../shared/asset-catalog-types';
import { canonicalInventory, confinedMember, inventoryBytes } from './execution-plan';

const identity = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs, s.mode].join(':');
const directoryIdentity = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs, s.mode].join(':');
export interface HookStageReceipt { readonly id: string; readonly executionPlanDigest: ExecutionPlanDigest }
interface OwnedStage {
  root: string; directories: Array<{ path: string; identity: string }>;
  files: Array<{ relative: string; fd: number; identity: string; sha256: string }>;
  retired: boolean;
}
export class PluginHookStaging {
  private readonly stages = new Map<HookStageReceipt, OwnedStage>();
  private readonly anchorPins: Array<{ path: string; identity: string }> = [];
  constructor(private readonly registeredPrivateAnchor: string) {
    if (process.platform === 'win32' || !fs.constants.O_NOFOLLOW) throw new Error('Hook private staging is unsupported on this platform.');
    const absolute = path.resolve(registeredPrivateAnchor);
    if (absolute !== registeredPrivateAnchor) throw new Error('Hook staging requires a registered absolute anchor.');
    let current = path.parse(absolute).root;
    for (const segment of absolute.slice(current.length).split(path.sep)) {
      if (!segment) continue;
      current = path.join(current, segment);
      const stat = fs.lstatSync(current, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Hook staging anchor is not confined.');
      this.anchorPins.push({ path: current, identity: directoryIdentity(stat) });
    }
    const anchor = fs.lstatSync(absolute, { bigint: true });
    if ((Number(anchor.mode) & 0o077) !== 0 || process.getuid && anchor.uid !== BigInt(process.getuid())) {
      throw new Error('Hook staging anchor must be host-owned and private.');
    }
  }
  private anchors(): void {
    for (const pin of this.anchorPins) {
      const stat = fs.lstatSync(pin.path, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || directoryIdentity(stat) !== pin.identity) throw new Error('Hook staging anchor changed.');
    }
  }
  stage(digest: ExecutionPlanDigest, files: readonly SkillFile[], current: () => void): HookStageReceipt {
    const inventory = canonicalInventory(files);
    if (this.stages.size >= 64) throw new Error('Hook staging capacity is unavailable.');
    current(); this.anchors();
    const receipt: HookStageReceipt = Object.freeze({ id: randomUUID(), executionPlanDigest: digest });
    const root = path.join(this.registeredPrivateAnchor, receipt.id);
    fs.mkdirSync(root, { mode: 0o700 });
    const owned: OwnedStage = { root, directories: [{ path: root, identity: directoryIdentity(fs.lstatSync(root, { bigint: true })) }], files: [], retired: false };
    this.stages.set(receipt, owned);
    try {
      for (let i = 0; i < files.length; i++) {
        current(); this.anchors();
        const file = files[i], member = confinedMember(file.path);
        let parent = root;
        for (const segment of member.split('/').slice(0, -1)) {
          parent = path.join(parent, segment);
          if (!owned.directories.some(d => d.path === parent)) {
            fs.mkdirSync(parent, { mode: 0o700 });
            const stat = fs.lstatSync(parent, { bigint: true });
            if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Hook staging directory changed.');
            owned.directories.push({ path: parent, identity: directoryIdentity(stat) });
          }
        }
        this.checkDirectories(owned);
        const fd = fs.openSync(path.join(root, member), fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
        try {
          fs.writeFileSync(fd, inventoryBytes(file)); fs.fsyncSync(fd);
          // Executability is part of the review, but the snapshot is data for the confined interpreter.
          fs.fchmodSync(fd, file.executable ? 0o500 : 0o400);
          const stat = fs.fstatSync(fd, { bigint: true });
          if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Hook staging file identity is unavailable.');
          const readOnly = fs.openSync(path.join(root, member), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          const opened = fs.fstatSync(readOnly, { bigint: true });
          if (identity(opened) !== identity(stat)) { fs.closeSync(readOnly); throw new Error('Hook staging read handle changed.'); }
          owned.files.push({ relative: member, fd: readOnly, identity: identity(stat), sha256: inventory[i].sha256 });
        } finally { fs.closeSync(fd); }
      }
      current(); this.verify(receipt); return receipt;
    } catch { // telemetry-exempt: retain uncertain private artifacts, never recursively delete a replacement
      this.retire(receipt); throw new Error('Hook snapshot could not be staged safely. Retained artifacts require host cleanup.');
    }
  }
  private checkDirectories(stage: OwnedStage): void {
    this.anchors();
    for (const directory of stage.directories) {
      const stat = fs.lstatSync(directory.path, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || directoryIdentity(stat) !== directory.identity) throw new Error('Hook staged directory changed.');
    }
  }
  verify(receipt: HookStageReceipt): void {
    const stage = this.stages.get(receipt);
    if (!stage || stage.retired) throw new Error('Hook execution generation is retired.');
    this.checkDirectories(stage);
    const expected = new Set(stage.files.map(f => f.relative));
    let found = 0, entries = 0;
    const visit = (directory: string, prefix: string) => {
      const handle = fs.opendirSync(directory);
      try {
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        if (++entries > 2000) throw new Error('Hook staged inventory exceeds the entry limit.');
        const name = entry.name;
        const relative = prefix ? `${prefix}/${name}` : name;
        confinedMember(relative);
        const stat = fs.lstatSync(path.join(directory, name), { bigint: true });
        if (stat.isSymbolicLink()) throw new Error('Hook staged member became a link.');
        if (stat.isDirectory() && stage.directories.some(d => d.path === path.join(directory, name))) visit(path.join(directory, name), relative);
        else if (stat.isFile() && expected.has(relative)) found++;
        else throw new Error('Hook staged inventory changed.');
      }
      } finally { handle.closeSync(); }
    };
    visit(stage.root, '');
    if (found !== stage.files.length) throw new Error('Hook staged inventory is incomplete.');
    for (const file of stage.files) {
      const stat = fs.fstatSync(file.fd, { bigint: true }), named = fs.lstatSync(path.join(stage.root, file.relative), { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || named.isSymbolicLink() || identity(stat) !== file.identity || identity(named) !== file.identity) {
        throw new Error('Hook staged file identity changed.');
      }
      const bytes = Buffer.alloc(Number(stat.size));
      if (fs.readSync(file.fd, bytes, 0, bytes.length, 0) !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== file.sha256
        || identity(fs.fstatSync(file.fd, { bigint: true })) !== file.identity) throw new Error('Hook staged bytes changed.');
    }
    this.checkDirectories(stage);
  }
  /** Only a verified native confinement backend receives paths/handles, never a DTO or callback. */
  withVerifiedSnapshot<T>(receipt: HookStageReceipt, use: (snapshot: { root: string; files: ReadonlyArray<{ relative: string; fd: number }> }) => T): T {
    this.verify(receipt);
    const stage = this.stages.get(receipt)!;
    return use({ root: stage.root, files: stage.files.map(file => ({ relative: file.relative, fd: file.fd })) });
  }
  retire(receipt: HookStageReceipt): { cleanup: 'retained'; reason: 'atomic_owned_unlink_unavailable' } {
    const stage = this.stages.get(receipt);
    if (stage && !stage.retired) { stage.retired = true; for (const file of stage.files) fs.closeSync(file.fd); }
    // Node has no identity-conditional unlink. Do not claim cleanup or delete human-edited artifacts.
    return { cleanup: 'retained', reason: 'atomic_owned_unlink_unavailable' };
  }
}
