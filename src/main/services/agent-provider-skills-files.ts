/** Ordinary provider-owned files only. No CLI request, managed delivery or remote registration. */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { MANAGED_SKILLS_MANIFEST, MAX_LISTED_SKILLS, skillsFolderOf } from '../../shared/skills-folder';
import { captureAgentInstructionsTarget } from './agent-instructions-target';
import { captureInstructionDisplayWitness } from './instruction-display-witness';
import { captureInstructionParents } from '../orchestrators/instruction-file-create';
import { withAgentTransition } from './agent-transition';
import { isAgentRunning } from './agent-system';
import { isProviderSkillName } from '../../shared/remote-agent-provider-skills';
export { isProviderSkillName } from '../../shared/remote-agent-provider-skills';

export const PROVIDER_SKILL_TEXT_BYTES = 32 * 1024;
const fail = (reason = 'unavailable'): never => { throw new Error(`agent_provider_skills_${reason}`); };

/** Bounded full UTF8, with no link/special-file reads and metadata-only publication receipts. */
async function readFile(root: string, relative: string, maximum: number) {
  const witness = captureInstructionDisplayWitness(root, relative), file = path.join(root, relative);
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maximum)) return fail();
  const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let content: string;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino) return fail();
    const bytes = Buffer.alloc(maximum + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = await handle.read(bytes, size, bytes.length - size, size);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    if (size > maximum) return fail();
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  } finally { await handle.close(); }
  const current = () => {
    try { return fs.lstatSync(file, { bigint: true }).nlink === 1n && witness.current(); }
    catch { return false; }
  };
  if (!current()) return fail('changed');
  return { content, before, current };
}

/** Missing manifest means ordinary files; an unreadable/malformed manifest never authorizes editing. */
async function managedFolders(root: string, folder: string) {
  const relative = path.join(folder, MANAGED_SKILLS_MANIFEST), witness = captureInstructionDisplayWitness(root, relative);
  try { fs.lstatSync(path.join(root, relative)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { names: new Set<string>(), current: witness.current };
  }
  const file = await readFile(root, relative, 64 * 1024), parsed: unknown = JSON.parse(file.content);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail();
  const names = (parsed as { skills?: unknown }).skills;
  if (!Array.isArray(names) || names.length > 4096 || !names.every(isProviderSkillName)) return fail();
  return { names: new Set((names as string[]).map(name => name.toLowerCase())), current: file.current };
}

/** Injectable capture is for inert fixtures; production uses the existing registered ordinary target lease. */
export type ProviderSkillsFileDeps = {
  capture: typeof captureAgentInstructionsTarget;
  running: typeof isAgentRunning;
  transition: typeof withAgentTransition;
};
const defaults: ProviderSkillsFileDeps = { capture: captureAgentInstructionsTarget, running: isAgentRunning, transition: withAgentTransition };

export async function captureAgentProviderSkills(projectPath: string, agentId: string, authorized: () => void, deps: ProviderSkillsFileDeps = defaults) {
  authorized();
  const native = await deps.capture(projectPath, agentId);
  try {
    authorized(); native.current();
    const folder = skillsFolderOf(native.provider.conventions);
    // Validate the provider convention even for a missing directory, without creating it.
    const absent = captureInstructionDisplayWitness(native.root, path.join(folder, '.inventory-witness'));
    const manifest = await managedFolders(native.root, folder);
    const directory = path.join(native.root, folder);
    const entries = () => {
      try { return fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    };
    const names = entries(), signature = JSON.stringify(names);
    if (names.length > 4096) return fail('limit');
    const current = () => {
      authorized(); native.publicationCurrent();
      if (!absent.current() || !manifest.current() || signature !== JSON.stringify(entries())) return fail('changed');
    };
    current();
    const rows = names.filter(isProviderSkillName).slice(0, MAX_LISTED_SKILLS).map(name => ({ name, managed: manifest.names.has(name.toLowerCase()) }));
    return { projectId: native.project.id, provider: native.provider.id, scope: native.scope, relative: folder.replace(/\\/g, '/'), rows, total: names.length, omitted: names.length - rows.length,
      current, close: native.close };
  } catch (error) { await native.close(); throw error; }
}

/** Existing SKILL.md only. No create/delete, plugin/managed part edits or installation. */
export async function captureAgentProviderSkillFile(projectPath: string, agentId: string, name: string, authorized: () => void, deps: ProviderSkillsFileDeps = defaults) {
  if (!isProviderSkillName(name)) return fail('invalid');
  authorized();
  const native = await deps.capture(projectPath, agentId);
  try {
    authorized(); native.current();
    const folder = skillsFolderOf(native.provider.conventions), relative = path.join(folder, name, 'SKILL.md');
    const manifest = await managedFolders(native.root, folder);
    if (manifest.names.has(name.toLowerCase())) return fail('managed');
    // Filesystem lookup can accept aliases on case-insensitive/Windows volumes.
    // Only an exact real directory entry is an editable skill selection.
    const exactName = () => fs.readdirSync(path.join(native.root, folder), { withFileTypes: true }).some(entry => entry.isDirectory() && entry.name === name);
    if (!exactName()) return fail('name_changed');
    const source = await readFile(native.root, relative, PROVIDER_SKILL_TEXT_BYTES);
    const file = path.join(native.root, relative), parents = captureInstructionParents(native.root, file);
    const check = (targetCurrent: () => void) => {
      authorized(); targetCurrent();
      if (!source.current() || !manifest.current() || !parents() || !exactName()) return fail('changed');
    };
    const current = () => check(native.current), publicationCurrent = () => check(native.publicationCurrent);
    current();
    const revision = createHash('sha256').update(JSON.stringify([native.project, native.agent, native.provider.id, relative, parents.signature,
      String(source.before.dev), String(source.before.ino), String(source.before.mtimeNs), String(source.before.ctimeNs), source.content])).digest('hex');
    return { projectId: native.project.id, provider: native.provider.id, scope: native.scope, relative: relative.replace(/\\/g, '/'), name, revision, content: source.content,
      editable: !deps.running(agentId), current, publicationCurrent, close: native.close,
      async replace(content: string, beforeReplace: () => void) {
        if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > PROVIDER_SKILL_TEXT_BYTES
          || Buffer.from(content, 'utf8').toString('utf8') !== content) return fail('invalid');
        return deps.transition(agentId, async () => {
          const editable = () => { current(); if (deps.running(agentId)) return fail('agent_running'); };
          const temporary = `${file}.${randomUUID()}.tmp`;
          try {
            editable();
            await fsp.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
            const owned = fs.lstatSync(temporary, { bigint: true });
            editable();
            const fd = fs.openSync(temporary, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            try {
              const staged = fs.fstatSync(fd, { bigint: true });
              if (!staged.isFile() || staged.nlink !== 1n || staged.dev !== owned.dev || staged.ino !== owned.ino || staged.size !== owned.size
                || staged.mtimeNs !== owned.mtimeNs || staged.ctimeNs !== owned.ctimeNs) return fail('changed');
              const expected = Buffer.from(content, 'utf8'), bytes = Buffer.alloc(expected.length + 1);
              let size = 0;
              while (size < bytes.length) {
                const read = fs.readSync(fd, bytes, size, bytes.length - size, size);
                if (!read) break;
                size += read;
              }
              if (size !== expected.length || !bytes.subarray(0, size).equals(expected)) return fail('changed');
              editable(); beforeReplace();
              fs.fchmodSync(fd, Number(source.before.mode) & 0o777);
            } finally { fs.closeSync(fd); }
            await fsp.rename(temporary, file);
            return true;
          } catch (error) {
            if (parents()) await fsp.rm(temporary, { force: true }).catch(() => {});
            throw error;
          }
        });
      } };
  } catch (error) { await native.close(); throw error; }
}
