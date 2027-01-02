import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANTIGRAVITY_MCP_ISOLATION_NOTE, effectiveIsolateMcps } from '../../shared/managed-agents-types';
import { ANTIGRAVITY_PROVIDER_ID } from '../../shared/providers/antigravity';
import { buildMcpIsolation } from './mcp-isolation';
import * as readOnlyFile from './read-only-worktree-file';

let root: string;
let cwd: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(process.env.CLUBHOUSE_SCRATCH_DIR ?? os.tmpdir(), 'mcp-isolation-'));
  cwd = path.join(root, 'project', 'nested');
  await fs.mkdir(cwd, { recursive: true });
  await write('project/.git', 'gitdir: elsewhere');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function write(relative: string, contents: string): Promise<string> {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
  return file;
}

const opts = () => ({ isolateMcps: true, managedServerNames: ['attached'], env: { HOME: root }, cwd });

describe('managed MCP isolation', () => {
  it('defaults old managed agents On, allows an explicit opt-out and leaves plain launches alone', async () => {
    expect(effectiveIsolateMcps({ managed: {} })).toBe(true);
    expect(effectiveIsolateMcps({ managed: {}, isolateMcps: false })).toBe(false);
    expect(effectiveIsolateMcps({ isolateMcps: true })).toBe(false);
    expect(effectiveIsolateMcps(null)).toBe(false);
    await write('.codex/config.toml', 'malformed');
    await expect(buildMcpIsolation('codex-cli', { ...opts(), isolateMcps: false })).resolves.toEqual({ extraArgs: [], env: {} });
  });

  it('uses explicit Claude config and no Chrome while preserving normal settings sources', async () => {
    const mcpConfigPath = path.join(cwd, '.mcp.json');
    expect(await buildMcpIsolation('claude-code', { ...opts(), mcpConfigPath })).toEqual({
      extraArgs: ['--strict-mcp-config', '--no-chrome', '--mcp-config', mcpConfigPath],
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
      claudeStrictMcpConfig: true,
    });
    expect((await buildMcpIsolation('claude-code', opts())).extraArgs).toEqual(['--strict-mcp-config', '--no-chrome']);
  });

  it('disables Codex surfaces and names from ordinary and inline config without writing them', async () => {
    const body = 'mcp_servers = { user = { command = "fixture" } }';
    const custom = await write('custom-codex/config.toml', body);
    await write('.codex/config.toml', '[mcp_servers.wrong_home]\ncommand="ignore"');
    await write('project/.codex/config.toml', '[mcp_servers."azure-devops"]\nurl="https://example.test/mcp"');
    await write('project/nested/.codex/config.toml', 'mcp_servers.playwright.command = "fixture"');
    const launch = await buildMcpIsolation('codex-cli', { ...opts(), env: { HOME: root, CODEX_HOME: path.dirname(custom) } });
    expect(launch.extraArgs).toEqual([
      '--disable', 'apps', '--disable', 'plugins', '--disable', 'remote_plugin', '--disable', 'computer_use',
      '--disable', 'browser_use', '--disable', 'browser_use_external', '--disable', 'in_app_browser',
      '--disable', 'browser_use_full_cdp_access', '--disable', 'in_app_local_automation',
      '-c', 'mcp_servers.azure-devops.enabled=false', '-c', 'mcp_servers.azure-devops.url="http://127.0.0.1:1/mcp"',
      '-c', 'mcp_servers.playwright.enabled=false', '-c', 'mcp_servers.playwright.command=""',
      '-c', 'mcp_servers.user.enabled=false',
    ]);
    expect(launch.codexMcpIsolation).toEqual({
      disabledServers: {
        'azure-devops': { enabled: false, url: 'http://127.0.0.1:1/mcp' }, playwright: { enabled: false, command: '' }, user: { enabled: false },
      },
      disabledFeatures: ['apps', 'plugins', 'remote_plugin', 'computer_use', 'browser_use', 'browser_use_external',
        'in_app_browser', 'browser_use_full_cdp_access', 'in_app_local_automation'],
    });
    expect(await fs.readFile(custom, 'utf-8')).toBe(body);
  });

  it.each(['claude-code', 'codex-cli', 'copilot-cli'])('leaves the Clubhouse bridge, which carries an agent\'s remote servers, on for %s', async (provider) => {
    await write('.codex/config.toml', '[mcp_servers.other]\ncommand = "x"\n');
    await write('.copilot/mcp-config.json', '{"mcpServers":{"other":{"command":"x"}}}');
    const launch = await buildMcpIsolation(provider, opts());
    // Nothing turns it off, and no remote server or sign-in is in the launch at all.
    expect(launch.extraArgs.join(' ')).not.toMatch(/clubhouse|remote__|Bearer/);
  });

  it('refuses a Codex name collision instead of starting a managed MCP with merged native config', async () => {
    await write('.codex/config.toml', '[mcp_servers.attached]\ncommand="ambient"\nenabled=false');
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow('names shared by native and managed config (attached)');
    await write('.codex/config.toml', '[mcp_servers.clubhouse]\ncommand="ambient"');
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow('names shared by native and managed config (clubhouse)');
  });

  it('disables Copilot built-ins, plugins and trusted workspace/user servers while keeping attached names', async () => {
    const body = '{"mcpServers":{"personal":{},"attached":{},"clubhouse":{}}}';
    const file = await write('copilot-custom/mcp-config.json', body);
    await write('project/.github/mcp.json', '{"project-parent":{}}');
    await write('project/nested/.mcp.json', '{"mcpServers":{"project-child":{},"attached":{}}}');
    const launch = await buildMcpIsolation('copilot-cli', { ...opts(), env: { HOME: root, COPILOT_HOME: path.dirname(file) } });
    expect(launch.extraArgs).toEqual(['--disable-builtin-mcps', ...[
      'WorkIQ', 'browser-use', 'computer-use', 'github-copilot-browser', 'github-mcp-server', 'githubiq', 'personal', 'project-child', 'project-parent',
    ].flatMap((name) => ['--disable-mcp-server', name])]);
    expect(launch.env).toEqual({ COPILOT_PLUGIN_DIR_ONLY: 'true' });
    expect(launch.copilotDisabledMcpServers).toContain('personal');
    expect(launch.copilotDisabledMcpServers).not.toContain('attached');
    expect(await fs.readFile(file, 'utf-8')).toBe(body);
  });

  it('allows missing configs and refuses unreadable, malformed or unsafe configs without echoing contents', async () => {
    await expect(buildMcpIsolation('copilot-cli', opts())).resolves.toMatchObject({ extraArgs: expect.arrayContaining(['--disable-builtin-mcps']) });
    const bad = '{"mcpServers":{"--example=private":{}}}';
    const file = await write('.copilot/mcp-config.json', bad);
    await expect(buildMcpIsolation('copilot-cli', opts())).rejects.toThrow(/^Could not verify Copilot MCP configuration for Isolate MCPs\./);
    expect(await fs.readFile(file, 'utf-8')).toBe(bad);
    await write('.codex/config.toml', '[unclosed private');
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow(/^Could not verify Codex MCP configuration for Isolate MCPs\./);
  });

  it('refuses symlinked files and config directories in the user and workspace inventories', async () => {
    const target = await write('outside/config.toml', '[mcp_servers.private]\ncommand="fixture"');
    const userConfig = path.join(root, '.codex');
    await fs.mkdir(userConfig);
    await fs.symlink(target, path.join(userConfig, 'config.toml'));
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow('without symbolic links');

    await write('outside/mcp.json', '{"mcpServers":{"personal":{}}}');
    await fs.symlink(path.dirname(target), path.join(cwd, '.github'), 'dir');
    await expect(buildMcpIsolation('copilot-cli', opts())).rejects.toThrow('without symbolic links');
  });

  it('refuses oversized config, aggregate inventories and argv without echoing private data', async () => {
    const makeEntries = (count: number, prefix: string) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, {}]));
    await write('.copilot/mcp-config.json', ' '.repeat(256 * 1024) + '{}');
    await expect(buildMcpIsolation('copilot-cli', opts())).rejects.toThrow('256 KiB');
    await write('.copilot/mcp-config.json', JSON.stringify({ mcpServers: makeEntries(129, 'user') }));
    await expect(buildMcpIsolation('copilot-cli', opts())).rejects.toThrow('128 server names');
    await write('.copilot/mcp-config.json', JSON.stringify({ mcpServers: makeEntries(80, 'user') }));
    await write('project/.mcp.json', JSON.stringify(makeEntries(80, 'workspace')));
    await expect(buildMcpIsolation('copilot-cli', opts())).rejects.toThrow('128 server names');
    await write('.codex/config.toml', `[mcp_servers.${'name'.repeat(6400)}]\ncommand="fixture"`);
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow('launch argument limit');
  });

  it('reads valid workspace JSONC and refuses malformed JSONC', async () => {
    await write('project/.github/mcp.json', '{ /* comment */ "mcpServers": { "project": {}, // comment\n }, }');
    expect((await buildMcpIsolation('copilot-cli', opts())).copilotDisabledMcpServers).toContain('project');
    await write('project/.github/mcp.json', '{ "mcpServers": { /* unclosed');
    await expect(buildMcpIsolation('copilot-cli', opts())).rejects.toThrow('valid config files');
  });

  it('surfaces Antigravity’s provider limitation without changing its config or environment', async () => {
    expect(await buildMcpIsolation(ANTIGRAVITY_PROVIDER_ID, opts())).toEqual({
      env: {}, extraArgs: [], limitationNote: ANTIGRAVITY_MCP_ISOLATION_NOTE,
    });
    expect(await buildMcpIsolation('unknown-provider', opts())).toEqual({ env: {}, extraArgs: [] });
  });

  it('retries transient unreadable snapshots without retrying non-transient refusals (#6966)', async () => {
    const userConfig = await write('.codex/config.toml', '[mcp_servers.personal]\ncommand="fixture"');
    const canonical = process.platform === 'darwin' && /^\/(?:etc|tmp|var)\//.test(userConfig) ? `/private${userConfig}` : userConfig;
    const expectedRelative = path.relative(path.parse(canonical).root, canonical).split(path.sep).join('/');
    const actual = readOnlyFile.readOnlyWorktreeFile;
    let transientCalls = 0;
    const spy = vi.spyOn(readOnlyFile, 'readOnlyWorktreeFile').mockImplementation(async (anchor, relative, maxBytes, options) => {
      if (relative === expectedRelative && transientCalls < 2) {
        transientCalls++;
        return { state: 'unreadable' };
      }
      return actual(anchor, relative, maxBytes, options);
    });

    const launch = await buildMcpIsolation('codex-cli', opts());
    expect(transientCalls).toBe(2);
    expect(launch.codexMcpIsolation?.disabledServers).toEqual({ personal: { enabled: false } });

    // Sustained unreadable fails closed after bounded retries and names the exact file and check.
    spy.mockImplementation(async (anchor, relative, maxBytes, options) => {
      if (relative === expectedRelative) return { state: 'unreadable' };
      return actual(anchor, relative, maxBytes, options);
    });
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow(
      `Failed check: file or parent directory could not be read consistently (${userConfig}).`,
    );

    // Non-transient unsafe (symlink) fails immediately without retrying.
    let unsafeCalls = 0;
    spy.mockImplementation(async (anchor, relative, maxBytes, options) => {
      if (relative === expectedRelative) {
        unsafeCalls++;
        return { state: 'unsafe' };
      }
      return actual(anchor, relative, maxBytes, options);
    });
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow(
      `Failed check: symbolic link or unsafe path (${userConfig}).`,
    );
    expect(unsafeCalls).toBe(1);
  });

  it('names the failing file and check without echoing private config contents (#6966)', async () => {
    const rejectedMessage = async (promise: Promise<unknown>): Promise<string> => {
      try {
        await promise;
      } catch (err) {
        if (err instanceof Error) return err.message;
        throw err;
      }
      throw new Error('Expected buildMcpIsolation to reject');
    };

    const codexFile = await write('.codex/config.toml', '[unclosed private_secret_token');
    const syntaxMessage = await rejectedMessage(buildMcpIsolation('codex-cli', opts()));
    expect(syntaxMessage).toContain(`Failed check: malformed configuration syntax (${codexFile}).`);
    expect(syntaxMessage).not.toContain('private_secret_token');

    await write('.codex/config.toml', 'mcp_servers = "not-a-table"');
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow(
      `Failed check: invalid MCP server table (${codexFile}).`,
    );

    await fs.writeFile(codexFile, Buffer.from([0xff, 0xfe, 0xfd]));
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow(
      `Failed check: invalid UTF-8 (${codexFile}).`,
    );

    await fs.rm(codexFile);
    await fs.mkdir(codexFile);
    await expect(buildMcpIsolation('codex-cli', opts())).rejects.toThrow(
      `Failed check: expected file, found directory (${codexFile}).`,
    );
    await fs.rmdir(codexFile);

    const copilotFile = await write('.copilot/mcp-config.json', '{"mcpServers":{"--example=private":{}}}');
    const nameMessage = await rejectedMessage(buildMcpIsolation('copilot-cli', opts()));
    expect(nameMessage).toContain(`Failed check: unsupported MCP server name (${copilotFile}).`);
    expect(nameMessage).not.toContain('--example=private');

    await write('.copilot/mcp-config.json', ' '.repeat(256 * 1024) + '{}');
    await expect(buildMcpIsolation('copilot-cli', opts())).rejects.toThrow(
      `Failed check: file exceeds 256 KiB limit (${copilotFile}).`,
    );
  });
});
