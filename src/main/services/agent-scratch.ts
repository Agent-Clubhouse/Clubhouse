import * as fsp from 'fs/promises';
import * as path from 'path';
import { orIfMissing } from '../util/missing-file';
import { getBaseDirPath } from './base-dir';

export function scratchRoot(): string {
  return path.join(getBaseDirPath(), 'scratch');
}

/** One private, disposable path per agent. Created on first use, including by git worktree add (#5269). */
export function agentScratchDir(agentId: string): string | null {
  if (typeof agentId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(agentId)) return null;
  const root = scratchRoot();
  const dir = path.join(root, agentId);
  return path.relative(root, dir) === agentId ? dir : null;
}

/** Apply last, even after a launch wrapper. Windows treats env keys case-insensitively. */
export function setAgentScratchEnv(env: Record<string, string>, agentId: string): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'CLUBHOUSE_SCRATCH_DIR') delete env[key];
  }
  const dir = agentScratchDir(agentId);
  if (dir) env.CLUBHOUSE_SCRATCH_DIR = dir;
}

/** Also reaches agents without the managed Clubhouse basics block, including quick runs in another agent's folder. */
export function scratchInstructions(agentId: string): string | undefined {
  const dir = agentScratchDir(agentId);
  if (!dir) return undefined;
  return `Use your own $CLUBHOUSE_SCRATCH_DIR (${dir}) even in another agent's workspace. Create it as needed for temporary build caches, DerivedData, build logs, screenshots and raw traces. Scratch is deleted on disposal. Keep durable outputs in repos, PRs or published artifacts.`;
}

/** Check every Clubhouse-owned directory from the base down, before reading its children. */
export async function existingScratchRoot(): Promise<string | undefined> {
  const root = scratchRoot();
  if (!path.isAbsolute(root)) return undefined;
  for (const dir of [path.dirname(root), root]) {
    const stat = await orIfMissing(fsp.lstat(dir), null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return undefined;
  }
  return root;
}

export interface ScratchDirectory {
  agentId: string;
  dir: string;
  dev: bigint;
  ino: bigint;
}

/** Pin the directory that passed worktree checks. A replacement doesn't inherit permission to delete. */
export async function existingScratchDirectory(agentId: string): Promise<ScratchDirectory | undefined> {
  const dir = agentScratchDir(agentId);
  if (!dir || !await existingScratchRoot()) return undefined;
  const stat = await orIfMissing(fsp.lstat(dir, { bigint: true }), null);
  if (!stat?.isDirectory() || stat.isSymbolicLink() || !stat.ino) return undefined;
  return { agentId, dir, dev: stat.dev, ino: stat.ino };
}

export async function sameScratchDirectory(scratch: ScratchDirectory): Promise<boolean> {
  const now = await existingScratchDirectory(scratch.agentId);
  return !!now && now.dir === scratch.dir && now.dev === scratch.dev && now.ino === scratch.ino;
}
