import { describe, expect, it } from 'vitest';
import {
  adoptNativeMcpServer,
  isAssetId,
  isCatalogId,
  MAX_SKILL_FILE_BYTES,
  nameIssues,
  ownerIssues,
  sourceIssues,
  validatePayload,
} from './validation';
import type { ValidationCode, ValidationIssue } from '../../../shared/asset-catalog-types';

/** Synthetic: the shape of a real token, with no real credential behind it. */
const FAKE_GH_TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
const FAKE_JWT = `eyJhbGciOiJub25l.${'eyJzdWIiOiIxIn0'}.${'c2lnbmF0dXJl'}`;
const FAKE_PEM = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';

function issuesOf(result: { ok: boolean; issues?: ValidationIssue[] }): ValidationIssue[] {
  return result.ok ? [] : result.issues ?? [];
}

function codes(result: { ok: boolean; issues?: ValidationIssue[] }): ValidationCode[] {
  return issuesOf(result).map((issue) => issue.code);
}

const stdio = { serverKey: 'workiq', transport: 'stdio', command: 'npx', args: ['-y', '@microsoft/workiq', 'mcp'] };
const skill = { skillName: 'code-review', files: [{ path: 'SKILL.md', content: '# Review' }] };
describe('MCP definitions', () => {
  it('accepts stdio and URL transports and rejects mismatched fields', () => {
    expect(validatePayload('mcp', stdio).ok).toBe(true);
    expect(validatePayload('mcp', { serverKey: 'a', transport: 'http', url: 'https://example.test/mcp' }).ok).toBe(true);
    expect(codes(validatePayload('mcp', { serverKey: 'a', transport: 'stdio', url: 'https://example.test' }))).toContain('invalid_transport_fields');
    expect(codes(validatePayload('mcp', { serverKey: 'a', transport: 'http', command: 'x', url: 'https://example.test' }))).toContain('invalid_transport_fields');
    expect(codes(validatePayload('mcp', { serverKey: 'a', transport: 'sse', url: 'file:///etc/passwd' }))).toContain('invalid_url');
  });

  it('rejects an unknown field: a schema with a gap would let a header or provider through', () => {
    expect(codes(validatePayload('mcp', { ...stdio, headers: { Authorization: 'x' } }))).toContain('unknown_field');
  });

  it('reserves Clubhouse namespaces for built-ins', () => {
    for (const serverKey of ['clubhouse', 'Clubhouse-bridge', 'clubhouse_x', 'clubhouse.y']) {
      expect(codes(validatePayload('mcp', { ...stdio, serverKey }))).toContain('reserved_namespace');
      expect(validatePayload('mcp', { ...stdio, serverKey }, true).ok).toBe(true);
    }
    expect(validatePayload('mcp', { ...stdio, serverKey: 'clubhouses' }).ok).toBe(true);
    expect(codes(validatePayload('mcp', { ...stdio, env: { CLUBHOUSE_NONCE: '1' } }))).toContain('reserved_namespace');
    expect(codes(validatePayload('mcp', { ...stdio, envVars: ['CLUBHOUSE_NONCE'] }))).toContain('reserved_namespace');
  });

  it('rejects object-key traps in ids and env names', () => {
    expect(codes(validatePayload('mcp', { ...stdio, serverKey: '__proto__' }))).not.toEqual([]);
    expect(codes(validatePayload('mcp', { ...stdio, env: JSON.parse('{"__proto__":"x"}') }))).toContain('invalid_identifier');
  });

  describe('secrets', () => {
    it.each([
      ['a secret-named env literal', { env: { API_TOKEN: 'abc' } }, 'env.API_TOKEN'],
      ['a token value under an innocent name', { env: { NOTE: FAKE_GH_TOKEN } }, 'env.NOTE'],
      ['a flag with a value after it', { args: ['--token', 'abc'] }, 'args[0]'],
      ['a flag with an inline value', { args: ['--api-key=abc'] }, 'args[0]'],
      ['a bare token argument', { args: [FAKE_JWT] }, 'args[0]'],
      ['a token in the command', { command: `run ${FAKE_GH_TOKEN}` }, 'command'],
    ])('rejects %s, naming the place and not the value', (_label, patch, path) => {
      const result = validatePayload('mcp', { ...stdio, ...patch });
      expect(issuesOf(result)).toContainEqual({ code: 'secret_value', path });
      expect(JSON.stringify(result)).not.toContain('abc');
      expect(JSON.stringify(result)).not.toContain(FAKE_GH_TOKEN);
      expect(JSON.stringify(result)).not.toContain(FAKE_JWT);
    });

    it.each(['OPENAI_KEY', 'DB_PASS', 'db_pwd', 'GH_PAT', 'SLACK_TOKEN', 'PAT', 'creds', 'Pass'])('rejects a literal under the secret env name %s (D47)', (name) => {
      expect(issuesOf(validatePayload('mcp', { ...stdio, env: { [name]: 'abc' } }))).toContainEqual({ code: 'secret_value', path: `env.${name}` });
    });

    it.each(['MONKEY', 'KEYBOARD_LAYOUT', 'PATH_PREFIX', 'PASSIVE_MODE', 'MODE'])('accepts a literal under the ordinary env name %s', (name) => {
      expect(validatePayload('mcp', { ...stdio, env: { [name]: 'abc' } }).ok).toBe(true);
    });

    it('accepts a whole number under a secret env name, as it does for flags', () => {
      expect(validatePayload('mcp', { ...stdio, env: { MAX_TOKEN: '4000' } }).ok).toBe(true);
    });

    it.each([
      ['--token plain', ['--token', 'plain']],
      ['--password -x, whose value starts with a dash', ['--password', '-x']],
      ['--pass x', ['--pass', 'x']],
      ['--pwd=x', ['--pwd=x']],
      ['--key x', ['--key', 'x']],
    ])('rejects the argument %s', (_label, args) => {
      expect(issuesOf(validatePayload('mcp', { ...stdio, args }))).toContainEqual({ code: 'secret_value', path: 'args[0]' });
    });

    it.each([
      ['a fragment', 'https://example.test/#access_token=hunter2'],
      ['a matrix parameter', 'https://example.test/a;token=hunter2'],
    ])('rejects a credential in %s of a URL', (_label, url) => {
      expect(issuesOf(validatePayload('mcp', { serverKey: 'a', transport: 'http', url }))).toContainEqual({ code: 'secret_value', path: 'url' });
    });

    it.each([
      ['a key in the query', 'https://example.test/mcp?key=abc123'],
      ['a password short form in the query', 'https://example.test/mcp?pwd=abc123'],
      ['a Slack webhook', 'https://hooks.slack.com/services/T000/B000/XXXXXXXX'],
      ['a Discord webhook', 'https://discord.com/api/webhooks/123/abc'],
      ['an Office webhook', 'https://contoso.webhook.office.com/webhookb2/abc'],
    ])('rejects %s', (_label, url) => {
      expect(issuesOf(validatePayload('mcp', { serverKey: 'a', transport: 'http', url }))).toContainEqual({ code: 'secret_value', path: 'url' });
    });

    it('rejects credentials in a URL', () => {
      const http = { serverKey: 'a', transport: 'http' };
      expect(issuesOf(validatePayload('mcp', { ...http, url: 'https://user:hunter2@example.test/' }))).toContainEqual({ code: 'secret_value', path: 'url' });
      expect(issuesOf(validatePayload('mcp', { ...http, url: 'https://example.test/?api_key=hunter2' }))).toContainEqual({ code: 'secret_value', path: 'url' });
    });

    it('rejects credentials in an upstream package source', () => {
      const upstream = { package: 'https://user:hunter2@registry.example.test/pkg' };
      expect(issuesOf(validatePayload('mcp', { ...stdio, upstream }))).toContainEqual({ code: 'secret_value', path: 'upstream' });
    });

    it('allows a forwarded reference, and counts that are not secrets', () => {
      expect(validatePayload('mcp', { ...stdio, envVars: ['GITHUB_TOKEN'] }).ok).toBe(true);
      expect(validatePayload('mcp', { ...stdio, env: { MAX_TOKENS: '4000', LOG_LEVEL: 'debug' } }).ok).toBe(true);
      expect(validatePayload('mcp', { ...stdio, args: ['--max-tokens', '4000', '--verbose'] }).ok).toBe(true);
    });

    it('a name is either literal or forwarded, not both', () => {
      expect(validatePayload('mcp', { ...stdio, env: { LOG_LEVEL: 'x' }, envVars: ['LOG_LEVEL'] }).ok).toBe(false);
    });
  });

  it('marks an upstream version as floating unless it is exact', () => {
    const projection = (version?: string) => {
      const result = validatePayload('mcp', { ...stdio, upstream: { package: '@microsoft/workiq', ...(version && { version }) } });
      if (result.ok !== true || result.projection.kind !== 'mcp') throw new Error('expected a valid mcp');
      return result.projection.upstream;
    };
    expect(projection()?.floating).toBe(true);
    expect(projection('latest')?.floating).toBe(true);
    expect(projection('^1.2.0')?.floating).toBe(true);
    expect(projection('1.2.0')?.floating).toBe(false);
  });
});

describe('native MCP adoption', () => {
  it('turns a same-name reference into the forwarded reference, and keeps plain literals', () => {
    const result = adoptNativeMcpServer('github', { command: 'gh-mcp', env: { GITHUB_TOKEN: '${GITHUB_TOKEN}', LOG_LEVEL: 'debug' } });
    expect(result).toMatchObject({ ok: true, payload: { envVars: ['GITHUB_TOKEN'], env: { LOG_LEVEL: 'debug' } } });
    expect(JSON.stringify(result)).not.toContain('${GITHUB_TOKEN}');
  });

  it('keeps native env_vars and infers the transport', () => {
    expect(adoptNativeMcpServer('a', { command: 'x', env_vars: ['FOO'] })).toMatchObject({ ok: true, payload: { transport: 'stdio', envVars: ['FOO'] } });
    expect(adoptNativeMcpServer('a', { url: 'https://example.test' })).toMatchObject({ ok: true, payload: { transport: 'http' } });
    expect(adoptNativeMcpServer('a', { type: 'sse', url: 'https://example.test' })).toMatchObject({ ok: true, payload: { transport: 'sse' } });
  });

  it.each([
    ['a literal secret', { command: 'x', env: { API_KEY: 'abc123' } }, 'env.API_KEY', 'secret_value'],
    ['a reference under another name', { command: 'x', env: { API_KEY: '${OTHER}' } }, 'env.API_KEY', 'secret_value'],
    ['auth headers', { url: 'https://example.test', headers: { Authorization: 'Bearer abc123' } }, 'headers', 'secret_value'],
    ['a field this catalog does not model', { command: 'x', timeout: 5 }, 'timeout', 'unsupported_native_field'],
    ['an unknown transport', { command: 'x', type: 'pipe' }, 'type', 'unsupported_native_field'],
  ])('blocks %s rather than dropping or copying it', (_label, raw, path, code) => {
    const result = adoptNativeMcpServer('a', raw);
    expect(result.ok).toBe(false);
    expect(issuesOf(result)).toContainEqual({ code, path });
    expect(JSON.stringify(result)).not.toContain('abc123');
  });

  it('never adopts over the Clubhouse bridge key', () => {
    expect(codes(adoptNativeMcpServer('clubhouse', { command: 'x' }))).toContain('reserved_namespace');
  });
});

describe('skill bundles', () => {
  it('requires a complete bundle', () => {
    expect(validatePayload('skill', skill).ok).toBe(true);
    expect(codes(validatePayload('skill', { skillName: 'a', files: [{ path: 'notes.md', content: 'x' }] }))).toContain('missing_skill_entrypoint');
    expect(codes(validatePayload('skill', { skillName: 'a', files: 'nope' }))).toContain('invalid_shape');
  });

  it('sorts files, so the same bundle always hashes the same', () => {
    const result = validatePayload('skill', { skillName: 'a', files: [{ path: 'b.md', content: '' }, { path: 'SKILL.md', content: '' }, { path: 'a/c.md', content: '' }] });
    expect(result.ok === true && result.payload.files.map((file) => file.path)).toEqual(['SKILL.md', 'a/c.md', 'b.md']);
  });

  it.each([
    '../evil.md', 'a/../../evil.md', '/etc/passwd', 'C:\\evil.md', 'C:/evil.md', 'a\\b.md', 'a//b.md', 'a/./b.md',
    'CON', 'nul.txt', 'lpt1/x.md', 'trailing.', 'trailing /x', 'stream:ads', 'what?.md', 'tab\there',
  ])('rejects the unsafe or non-portable path %j', (path) => {
    const files = [{ path: 'SKILL.md', content: '' }, { path, content: '' }];
    expect(codes(validatePayload('skill', { skillName: 'a', files }))).toContain('invalid_skill_path');
  });

  it('rejects paths that collide on a case-insensitive disk, and a file beside its own directory', () => {
    const base = { path: 'SKILL.md', content: '' };
    expect(codes(validatePayload('skill', { skillName: 'a', files: [base, { path: 'A.md', content: '' }, { path: 'a.md', content: '' }] }))).toContain('duplicate_skill_path');
    expect(codes(validatePayload('skill', { skillName: 'a', files: [base, { path: 'd', content: '' }, { path: 'd/x.md', content: '' }] }))).toContain('duplicate_skill_path');
  });

  it('rejects an unsafe skill name, which becomes a directory', () => {
    for (const skillName of ['../x', 'a/b', 'aux', 'x.', '__proto__']) {
      expect(codes(validatePayload('skill', { ...skill, skillName }))).toContain('invalid_identifier');
    }
    expect(codes(validatePayload('skill', { ...skill, skillName: 'clubhouse-mission' }))).toContain('reserved_namespace');
  });

  it('rejects credential files and token content, including in base64', () => {
    const base = { path: 'SKILL.md', content: '' };
    for (const path of ['.env', '.env.local', 'config/.npmrc', 'id_rsa', 'deploy.pem', 'credentials.json']) {
      expect(codes(validatePayload('skill', { skillName: 'a', files: [base, { path, content: '' }] }))).toContain('credential_file');
    }
    expect(codes(validatePayload('skill', { skillName: 'a', files: [{ path: 'SKILL.md', content: FAKE_GH_TOKEN }] }))).toContain('secret_value');
    const encoded = Buffer.from(FAKE_PEM).toString('base64');
    expect(codes(validatePayload('skill', { skillName: 'a', files: [base, { path: 'x.bin', content: encoded, encoding: 'base64' }] }))).toContain('secret_value');
  });

  it('rejects invalid base64 and oversized files', () => {
    const base = { path: 'SKILL.md', content: '' };
    expect(codes(validatePayload('skill', { skillName: 'a', files: [base, { path: 'x.bin', content: '***', encoding: 'base64' }] }))).toContain('invalid_encoding');
    expect(codes(validatePayload('skill', { skillName: 'a', files: [base, { path: 'x.md', content: 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) }] }))).toContain('too_large');
  });
});

describe('blocks', () => {
  it('accepts wildcards as written and rejects empty text', () => {
    const result = validatePayload('block', { content: 'You are @@AgentName in @@Path.' });
    expect(result.ok === true && result.payload.content).toBe('You are @@AgentName in @@Path.');
    expect(validatePayload('block', { content: '  \n' }).ok).toBe(false);
  });

  it('projects a size and no text', () => {
    const result = validatePayload('block', { content: 'distinctive-text é' });
    expect(result.ok === true && result.projection).toEqual({ kind: 'block', bytes: Buffer.byteLength('distinctive-text é') });
  });

  it('rejects a token, which immutable revisions could never give back', () => {
    expect(codes(validatePayload('block', { content: `key ${FAKE_PEM}` }))).toContain('secret_value');
  });

  it('allows prose about secrets', () => {
    expect(validatePayload('block', { content: 'Never print a token: ask for the password instead.' }).ok).toBe(true);
  });

  it('rejects persona front matter: launch settings stay out of blocks', () => {
    expect(codes(validatePayload('block', { content: '---\nmodel: claude-opus-4-8\n---\nBody' }))).toContain('launch_settings_in_instruction');
    expect(codes(validatePayload('block', { content: '---\norchestrator: codex-cli\n---\nBody' }))).toContain('launch_settings_in_instruction');
    expect(validatePayload('block', { content: '---\nA rule, then text\n---\nBody' }).ok).toBe(true);
  });
});

describe('nothing shaped like a credential is taken as an identifier', () => {
  const token = `sk-${'a'.repeat(20)}`;
  const aws = `AKIA${'A'.repeat(16)}`;

  it('refuses it as an id, a server key, an env name, a skill name or a path', () => {
    expect(isCatalogId(token)).toBe(false);
    expect(isAssetId(token)).toBe(false);
    expect(codes(validatePayload('mcp', { ...stdio, serverKey: token }))).toContain('invalid_identifier');
    expect(codes(validatePayload('mcp', { ...stdio, envVars: [aws] }))).toContain('invalid_identifier');
    expect(codes(validatePayload('mcp', { ...stdio, env: { [aws]: 'x' } }))).toContain('invalid_identifier');
    expect(codes(validatePayload('skill', { ...skill, skillName: token }))).toContain('invalid_identifier');
    expect(codes(validatePayload('skill', { skillName: 'a', files: [...skill.files, { path: `${token}.md`, content: '' }] }))).toContain('secret_value');
  });

  it('asset ids are lower case only: two differing by case would be one directory on macOS and Windows', () => {
    expect(isAssetId('same')).toBe(true);
    expect(isAssetId('Same')).toBe(false);
  });
});

describe('closed provenance and ownership', () => {
  it('an owner holds nothing extra', () => {
    expect(ownerIssues({ kind: 'library' })).toEqual([]);
    expect(ownerIssues({ kind: 'agent', agentId: 'a' })).toEqual([]);
    expect(ownerIssues({ kind: 'project', projectId: 'p' })).toEqual([]);
    for (const owner of [{ kind: 'library', extra: 'x' }, { kind: 'agent', agentId: 'a', extra: 'x' }, { kind: 'agent' }, { kind: 'mystery' }, null]) {
      expect(ownerIssues(owner)).not.toEqual([]);
    }
  });

  it('a built-in source is only for the installer', () => {
    expect(sourceIssues({ kind: 'builtin', builtinId: 'orchestrator' })).not.toEqual([]);
    expect(sourceIssues({ kind: 'builtin', builtinId: 'orchestrator' }, true)).toEqual([]);
  });
});

describe('names and provenance', () => {
  it('checks names', () => {
    expect(nameIssues('Release notes')).toEqual([]);
    expect(nameIssues('')).toEqual([{ code: 'invalid_name', path: 'name' }]);
    expect(nameIssues('a\nb')).toEqual([{ code: 'invalid_name', path: 'name' }]);
    expect(nameIssues(FAKE_GH_TOKEN)).toEqual([{ code: 'secret_value', path: 'name' }]);
  });

  it('keeps provenance to ids, and copies out of saves', () => {
    expect(sourceIssues({ kind: 'user' })).toEqual([]);
    expect(sourceIssues({ kind: 'import', from: 'project-skill', projectId: 'p1', nativeName: 'code-review' })).toEqual([]);
    expect(sourceIssues({ kind: 'import', from: 'native-subagent', nativeName: 'tester' })).toEqual([]);
    expect(sourceIssues({ kind: 'import', from: 'project-skill', nativeName: '/Users/someone/skill' })).not.toEqual([]);
    expect(sourceIssues({ kind: 'import', from: 'project-skill', path: '/Users/someone' })).not.toEqual([]);
    expect(sourceIssues({ kind: 'copy', originAssetId: 'a', originRevision: 1 })).not.toEqual([]);
    expect(sourceIssues({ kind: 'project', projectId: 'p1', key: 'skill:review' })).toEqual([]);
    expect(sourceIssues({ kind: 'project', projectId: 'p1', key: '/Users/someone/.clubhouse/parts/skills/review' })).not.toEqual([]);
    expect(sourceIssues({ kind: 'project', projectId: 'p1', key: 'skill:review', path: '/repo' })).not.toEqual([]);
  });
});

describe('canonical managed plugin schemas (#6004)', () => {
  const hash = 'a'.repeat(64);
  const plugin = { schemaVersion: 1, scope: { kind: 'app' }, description: 'Review', inventoryFiles: [], constituents: [], bundleSha256: hash,
    provenance: { format: 'claude-code', importerVersion: 1, sourceKey: 'selected-source', manifestSha256: hash, sourceSnapshotSha256: hash } };
  it('keeps application plugin sources distinct from managed imports', () => {
    expect(sourceIssues({ kind: 'managed-plugin-import', format: 'claude-code', sourceKey: 'source-1' })).toEqual([]);
    expect(sourceIssues({ kind: 'plugin', pluginId: 'app-plugin', projectId: 'p1', key: 'instructions' })).toEqual([]);
    expect(sourceIssues({ kind: 'plugin', format: 'claude-code', sourceKey: 'source-1' })).not.toEqual([]);
  });
  it('requires immutable revision/hash pins and rejects nested plugins', () => {
    expect(validatePayload('plugin', plugin).ok).toBe(true);
    for (const pin of [{ key: 'nested', kind: 'plugin', assetId: 'child', revision: 1, sha256: hash }, { key: 'skill', kind: 'skill', assetId: 'child' }]) {
      expect(validatePayload('plugin', { ...plugin, constituents: [pin] }).ok).toBe(false);
    }
    expect(validatePayload('plugin', { ...plugin, schemaVersion: 2 }).ok).toBe(false);
  });
  it.each(['/Users/somebody/private', 'C:\\private', '\\\\server\\share', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'])('refuses unsafe provenance without echoing values', value => {
    const result = validatePayload('plugin', { ...plugin, provenance: { ...plugin.provenance, sourceKey: value } });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(value);
  });
  it.each(['http://example.com/repo', 'https://user:password@example.com/repo', 'https://example.com/repo?token=value', 'file:///private/repo'])('refuses secret/non-public provenance URLs: %s', repositoryUrl => {
    expect(validatePayload('plugin', { ...plugin, provenance: { ...plugin.provenance, repositoryUrl } }).ok).toBe(false);
  });
  it('projects hooks without command/script bodies or metadata, and refuses env values', () => {
    const hook = { event: 'tool.before', sourceEvent: 'PreToolUse', sourceContract: 'claude-code', command: 'sh run.sh', files: [{ path: 'run.sh', content: 'script-body', executable: true }], envVars: ['TOKEN'] };
    const result = validatePayload('hook', hook);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.projection).toEqual({ kind: 'hook', event: 'tool.before', sourceContract: 'claude-code', filePaths: ['run.sh'], envVars: ['TOKEN'] });
      expect(JSON.stringify(result.projection)).not.toContain('script-body');
    }
    expect(validatePayload('hook', { ...hook, env: { TOKEN: 'literal' } }).ok).toBe(false);
    expect(validatePayload('hook', { ...hook, event: 'PreToolUse' }).ok).toBe(false);
    expect(validatePayload('hook', { ...hook, files: [{ path: '../run.sh', content: 'script' }] }).ok).toBe(false);
  });
  it('preserves normalized rule scopes and never exposes rule text in projections', () => {
    const rule = { content: 'Rule body', sourceLocation: 'rules/style.md', originalTrigger: { globs: ['src/**'] }, activation: 'glob', globs: ['src/**'] };
    const result = validatePayload('rule', rule);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.projection).toEqual({ kind: 'rule', bytes: 9, activation: 'glob' });
    expect(validatePayload('rule', { ...rule, globs: ['../outside'] }).ok).toBe(false);
    expect(validatePayload('rule', { ...rule, activation: 'glob', globs: [] }).ok).toBe(false);
  });
});

describe('canonical composite inventory validation (#6004 review)', () => {
  const hash = 'a'.repeat(64);
  const plugin = { schemaVersion: 1, scope: { kind: 'app' }, description: '', constituents: [], bundleSha256: hash,
    inventoryFiles: [{ path: 'support.bin', content: 'AP8R', encoding: 'base64', executable: true }],
    provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'source', manifestSha256: hash, sourceSnapshotSha256: hash } };
  it('requires a bounded immutable inventory and keeps it out of projections', () => {
    const result = validatePayload('plugin', plugin);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.inventoryFiles).toEqual(plugin.inventoryFiles);
      expect(result.projection).not.toHaveProperty('inventoryFiles');
    }
    expect(validatePayload('plugin', { ...plugin, inventoryFiles: undefined }).ok).toBe(false);
    for (const inventoryFiles of [
      [{ path: '../escape', content: 'x' }],
      [{ path: '/absolute', content: 'x' }],
      [{ path: 'Support', content: 'x' }, { path: 'support', content: 'y' }],
      [{ path: 'caf\u00e9', content: 'x' }, { path: 'cafe\u0301', content: 'y' }],
      [{ path: 'plugin.json', content: 'x'.repeat(1024 * 1024 + 1) }],
      [{ path: `${Array(17).fill('deep').join('/')}/data`, content: 'x' }],
      Array.from({ length: 1001 }, (_, i) => ({ path: `f${i}`, content: 'x' })),
      Array.from({ length: 501 }, (_, i) => ({ path: `a${i}/b/c/data`, content: 'x' })),
    ]) expect(validatePayload('plugin', { ...plugin, inventoryFiles }).ok).toBe(false);
  });
});
