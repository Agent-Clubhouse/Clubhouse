import * as fs from 'fs/promises';
import * as path from 'path';
import { parse as parseToml } from 'smol-toml';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import type { CliConfigProvider, CliConfigScope, CliConfigScopes } from '../../shared/cli-config-scopes';
import { cliStateDir, launchEnvValue } from '../orchestrators/shared';
import { readOnlyWorktreeFile } from './read-only-worktree-file';
import { isShellEnvironmentCached } from '../util/shell';

export const CLI_CONFIG_MAX_BYTES = 256 * 1024;
/** Closed projection: no arbitrary keys, nested blocks, commands, env, auth, MCP or hooks. */
export const CLI_CONFIG_KEYS: Record<CliConfigProvider, readonly string[]> = {
  'claude-code': ['model', 'effortLevel', 'language', 'theme', 'outputStyle', 'alwaysThinkingEnabled', 'autoUpdatesChannel', 'showTurnDuration', 'spinnerTipsEnabled', 'respectGitignore'],
  'codex-cli': ['model', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity', 'approval_policy', 'sandbox_mode', 'personality', 'web_search', 'check_for_update_on_startup', 'hide_agent_reasoning', 'allowed_approval_policies', 'allowed_sandbox_modes', 'allowed_web_search_modes'],
  'copilot-cli': ['model', 'effortLevel', 'contextTier', 'autoTier', 'theme', 'screenReader', 'stream', 'render_markdown', 'enable_streaming'],
};
type Source = Omit<CliConfigScope, 'state' | 'values'> & { format: 'json' | 'jsonc' | 'toml' };
interface Locations {
  platform: string; claudeHome: string; codexHome: string; copilotHome: string;
  programFiles: string; programData: string;
}
const user = (root: string, name: string, format: Source['format']): Source => ({ scope: 'global', owner: 'user', readOnly: true, label: 'Global user configuration', file: path.join(root, name), format });
const managed = (file: string, format: Source['format'], label = 'Managed policy file'): Source => ({ scope: 'managed', owner: 'admin', readOnly: true, label, file, format });
const CLI_CONFIG_SOURCES: Record<CliConfigProvider, (locations: Locations) => Source[]> = {
  'claude-code': ({ platform, claudeHome, programFiles }) => [
    managed(path.join(platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : platform === 'win32' ? path.join(programFiles, 'ClaudeCode') : '/etc/claude-code', 'managed-settings.json'), 'json'),
    user(claudeHome, 'settings.json', 'json'),
  ],
  'codex-cli': ({ platform, codexHome, programData }) => {
    const system = platform === 'win32' ? path.join(programData, 'OpenAI', 'Codex') : '/etc/codex';
    return [managed(path.join(system, 'requirements.toml'), 'toml'),
      managed(path.join(system, 'config.toml'), 'toml', 'System defaults (admin-owned)'),
      ...(platform === 'win32' ? [] : [managed(path.join(system, 'managed_config.toml'), 'toml', 'Legacy managed policy file')]),
      user(codexHome, 'config.toml', 'toml')];
  },
  'copilot-cli': ({ platform, copilotHome, programFiles }) => [
    managed(path.join(platform === 'darwin' ? '/Library/Application Support/GitHubCopilot' : platform === 'win32' ? path.join(programFiles, 'GitHubCopilot') : '/etc/github-copilot', 'managed-settings.json'), 'json'),
    user(copilotHome, 'settings.json', 'jsonc'), // config.json contains auth/internal state: NEVER open it.
  ],
};
/** Paths are supplied by main's CLI environment conventions, never an IPC argument. */
export function cliConfigSources(provider: CliConfigProvider, locations: Locations): Source[] {
  // Any other id reads as Copilot; an inherited key is never called.
  const sources = Object.prototype.hasOwnProperty.call(CLI_CONFIG_SOURCES, provider) ? CLI_CONFIG_SOURCES[provider] : CLI_CONFIG_SOURCES['copilot-cli'];
  return sources(locations);
}

const secret = /(?:secret|password|credential|authorization|bearer|private[ _-]?key|\btoken\b|sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|-----BEGIN|https?:\/\/[^\s/]*@|[?&](?:key|token|auth)=|[A-Za-z0-9+/=_-]{40,})/i;
/** Values only: key names are fixed, and complex or unknown shapes never cross IPC. */
export function projectCliConfig(provider: CliConfigProvider, parsed: unknown): CliConfigScope['values'] {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
  const source = parsed as Record<string, unknown>, values: CliConfigScope['values'] = [];
  for (const key of CLI_CONFIG_KEYS[provider]) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const value = source[key];
    const safeScalar = (v: unknown): v is string | boolean | number => typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v);
    if (!safeScalar(value) && !(Array.isArray(value) && value.length <= 16 && value.every(safeScalar))) continue;
    const text = JSON.stringify(value);
    const controls = (Array.isArray(value) ? value : [value]).some(item => typeof item === 'string'
      && Array.from(item).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127));
    values.push({ key, value: text.length > 256 || secret.test(text) || controls ? '[redacted]' : text });
  }
  return values;
}

export async function readCliConfigFile(provider: CliConfigProvider, source: Source): Promise<CliConfigScope> {
  const { format, ...metadata } = source;
  const result = (state: CliConfigScope['state'], values: CliConfigScope['values'] = []): CliConfigScope => ({ ...metadata, state, values });
  if (!path.isAbsolute(source.file)) return result('unavailable');
  try {
    const parent = path.dirname(source.file), anchor = await fs.realpath(parent), before = await fs.stat(anchor, { bigint: true });
    const read = await readOnlyWorktreeFile(anchor, path.basename(source.file), CLI_CONFIG_MAX_BYTES);
    const after = await fs.stat(parent, { bigint: true });
    if (await fs.realpath(parent) !== anchor || before.dev !== after.dev || before.ino !== after.ino) return result('unreadable');
    if (read.state !== 'ok') return result(read.state);
    let parsed: unknown;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
      if (format === 'toml') parsed = parseToml(text, { integersAsBigInt: 'asNeeded' });
      else if (format === 'json') parsed = JSON.parse(text);
      else {
        const errors: ParseError[] = [];
        parsed = parseJsonc(text, errors, { allowTrailingComma: true });
        if (errors.length) return result('invalid');
      }
      return result('ok', projectCliConfig(provider, parsed));
    } catch {
      // telemetry-exempt: invalid source is an explicit state; never emit native parser diagnostics.
      return result('invalid');
    }
  } catch (error) {
    // telemetry-exempt: only the bounded read state leaves main; never native exceptions or source contents.
    return result((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable');
  }
}

export async function readCliConfigScopes(provider: CliConfigProvider): Promise<CliConfigScopes> {
  // No await separates readiness from root resolution: a cold POSIX display read must
  // never execute a login shell or join/initialize a pending warm-up. Windows is passive.
  if (!isShellEnvironmentCached()) return { status: 'unavailable', scopes: [] };
  const sources = cliConfigSources(provider, { platform: process.platform,
    claudeHome: cliStateDir('CLAUDE_CONFIG_DIR', '.claude'), codexHome: cliStateDir('CODEX_HOME', '.codex'), copilotHome: cliStateDir('COPILOT_HOME', '.copilot'),
    programFiles: launchEnvValue('ProgramFiles') || 'C:\\Program Files', programData: launchEnvValue('ProgramData') || 'C:\\ProgramData' });
  // A relative CLI home is cwd-dependent; do not guess a user/global destination.
  return { status: 'ok', scopes: await Promise.all(sources.map(source => readCliConfigFile(provider, source))) };
}
