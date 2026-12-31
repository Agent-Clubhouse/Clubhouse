/** Where a CLI reads its files from in an agent's folder, and paths as they are shown. */
import * as os from 'os';
import * as path from 'path';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { appLog } from '../log-service';
import { isCopilotWorkspaceMcpPath } from '../workspace-config-path';
import { trackedFiles } from './worktree-paths';

export function insideDir(dir: string, rel: string): string {
  const target = path.resolve(dir, rel);
  if (target !== dir && !target.startsWith(dir + path.sep)) throw new Error(`skill file escapes its folder: ${rel}`);
  return target;
}

export const CLAUDE_CODE_ID = 'claude-code';
export const COPILOT_ID = 'copilot-cli';

export function forwardSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Where the CLI's instructions file is, relative to the worktree with forward slashes: Copilot's is in its config folder, the others' at the root. */
export function instructionsFileRel(provider: OrchestratorProvider): string {
  const conv = provider.conventions;
  const inConfigFolder = provider.id === COPILOT_ID && conv.configDir && conv.legacyInstructionsFile;
  return inConfigFolder ? forwardSlashes(path.join(conv.configDir, conv.legacyInstructionsFile)) : conv.legacyInstructionsFile;
}

/**
 * The root files Clubhouse delivers for a CLI, relative to the worktree with
 * forward slashes: the instructions file, the MCP file for a file-backed CLI,
 * and Claude Code's local settings,
 * which hold the `claudeMdExcludes` entries (D49).
 */
export function rootFileCandidates(provider: OrchestratorProvider): string[] {
  const conv = provider.conventions;
  const rels = [instructionsFileRel(provider)];
  if (conv.settingsFormat !== 'toml' && !isCopilotWorkspaceMcpPath(conv.mcpConfigFile)) rels.push(forwardSlashes(conv.mcpConfigFile));
  if (provider.id === CLAUDE_CODE_ID) rels.push(forwardSlashes(path.join(conv.configDir, conv.localSettingsFile)));
  return rels;
}

/**
 * The `.git/info/exclude` patterns that keep the root files Clubhouse
 * delivers out of commits (D97), leaving out any the worktree tracks:
 * excluding a tracked file does nothing. Anchored to the root, since the
 * exclude file is shared by every worktree and the main checkout, and a bare
 * name would hide every untracked file of that name at any depth. When git
 * can't say, all of them are listed, as a pattern for a tracked file is harmless.
 */
export async function rootFileExcludes(worktree: string, provider: OrchestratorProvider): Promise<string[]> {
  const rels = rootFileCandidates(provider);
  const listed = await trackedFiles(worktree, rels);
  if (listed.ok === false) {
    appLog('core:managed', 'warn', 'git could not say whether the delivered root files are tracked; they are excluded', { meta: { code: listed.code } });
    return rels.map((r) => `/${r}`);
  }
  return rels.filter((r) => !listed.files.includes(r)).map((r) => `/${r}`);
}

/** Instruction files in the worktree, other than the one Clubhouse writes, that Copilot also reads. Only the ones git tracks: Clubhouse wrote none of them. */
export async function copilotRepoInstructions(worktree: string, provider: OrchestratorProvider): Promise<string[]> {
  const own = instructionsFileRel(provider);
  const listed = await trackedFiles(worktree, ['CLAUDE.md', 'AGENTS.md', '.claude/rules']);
  const tracked = listed.ok ? listed.files : [];
  return tracked.filter((f) => f !== own).sort((a, b) => a.localeCompare(b));
}

/** A parent file for showing: relative to the project when inside it, else with the home folder as ~. */
export function displayPath(projectPath: string, abs: string, folder: boolean): string {
  const rel = path.relative(projectPath, abs);
  const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    ? rel
    : abs.startsWith(os.homedir() + path.sep) ? `~${abs.slice(os.homedir().length)}` : abs;
  return forwardSlashes(shown) + (folder ? '/' : '');
}

/** Whether git tracks `rel` in `worktree`; null when git can't say. */
export async function isTrackedFile(worktree: string, rel: string): Promise<boolean | null> {
  const listed = await trackedFiles(worktree, [rel]);
  return listed.ok ? listed.files.includes(rel) : null;
}
