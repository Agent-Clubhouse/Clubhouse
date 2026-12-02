/** Main-private pinned legacy export base. No refs or live index are changed. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readOnlyGit } from './read-only-repository-changes';
import { LegacyPlainPatchError } from './legacy-plain-patch';
const refuse = (): never => { throw new LegacyPlainPatchError('legacy_patch_base_unprovable'); };
export async function captureLegacyPatchBase(root: string, branch: string | undefined, recorded: string | undefined, current: () => void) {
  current();
  if (recorded) { if (!/^[a-f0-9]{40}$/.test(recorded)) refuse(); return { base: recorded, current }; }
  if (!branch) refuse();
  await readOnlyGit(root, ['check-ref-format', `refs/heads/${branch}`]); current();
  const common = (await readOnlyGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).toString().trim(); current();
  const names = [path.join(common, 'packed-refs'), ...['main', 'master', branch!].map(name => path.join(common, 'refs/heads', name))];
  const witnesses = new Map<string, string | null>();
  const sample = (name: string) => {
    try { const s = fs.lstatSync(name, { bigint: true }); if (s.isSymbolicLink() || !s.isFile() && !s.isDirectory() || s.isFile() && s.size > 8n * 1024n ** 2n) refuse();
      return `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.mode}:${s.isFile() ? `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${createHash('sha256').update(fs.readFileSync(name)).digest('hex')}` : ''}`;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  };
  for (const name of names) { let p = name; for (;;) { witnesses.set(p, sample(p)); if (p === common) break; const parent = path.dirname(p); if (parent === p || !p.startsWith(common + path.sep)) refuse(); p = parent; } }
  let retired = false;
  const check = () => { current(); if (retired) refuse(); for (const [name, expected] of witnesses) if (sample(name) !== expected) { retired = true; refuse(); } current(); };
  check();
  const head = (await readOnlyGit(root, ['rev-parse', '--verify', 'HEAD'])).toString().trim(); check();
  const rows = (await readOnlyGit(root, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/main', 'refs/heads/master', `refs/heads/${branch}`])).toString().trim().split('\n'); check();
  const refs = new Map(rows.filter(Boolean).map(row => { const match = /^([a-f0-9]{40}) (refs\/heads\/.+)$/.exec(row); if (!match) refuse(); return [match![2], match![1]]; }));
  if (refs.get(`refs/heads/${branch}`) !== head) refuse();
  const trunk = refs.get('refs/heads/main') ?? refs.get('refs/heads/master'); if (!trunk) refuse();
  const bases = (await readOnlyGit(root, ['merge-base', '--all', head, trunk!])).toString().trim().split('\n'); check();
  if (bases.length !== 1 || !/^[a-f0-9]{40}$/.test(bases[0])) refuse();
  return { base: bases[0], current: check };
}
