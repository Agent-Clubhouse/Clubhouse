/**
 * Read-only Antigravity profile reads (#3794): names only from the global MCP
 * config, BOM and comment tolerant, all under a temp
 * HOME whose bytes must not change.
 */
import { removeTestTempDir } from '../../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  memberOf, parseJsonc, readGlobalMcpServerNames, serverNamesOf, toPlain,
} from './profile-reads';

let home: string;
const mcpFile = () => path.join(home, '.gemini', 'config', 'mcp_config.json');
const put = async (file: string, text: string) => { await fsp.mkdir(path.dirname(file), { recursive: true }); await fsp.writeFile(file, text); };

beforeEach(async () => { home = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-profile-')); });
afterEach(async () => { await removeTestTempDir(home); });

describe('parseJsonc', () => {
  it('accepts a BOM, line and block comments, and trailing commas', () => {
    const text = '﻿// head\n{ /* a */ "a": [1, 2,], "b": {"c": "//not a comment",}, }';
    const root = parseJsonc(text);
    expect(toPlain(root)).toEqual({ a: [1, 2], b: { c: '//not a comment' } });
    const a = memberOf(root, 'a');
    expect(a && a !== 'duplicate' && text.slice(a.keyStart, a.keyStart + 3)).toBe('"a"');
  });

  it.each(['{', '{"a" 1}', '{a: 1}', '{"a": 1} x', '/* open', '{"a": "\n"}'])('rejects %j', (text) => {
    expect(() => parseJsonc(text)).toThrow();
  });

  it('reports duplicate keys', () => {
    expect(memberOf(parseJsonc('{"a": 1, "a": 2}'), 'a')).toBe('duplicate');
  });
});

describe('readGlobalMcpServerNames', () => {
  it('returns names only', async () => {
    await put(mcpFile(), '﻿{/* x */ "mcpServers": {"a": {"command": "c", "env": {"K": "SECRET"}}, "b": {"serverUrl": "u", "headers": {"H": "SECRET"}},}}');
    const result = await readGlobalMcpServerNames(home);
    expect(result).toEqual({ status: 'ok', names: ['a', 'b'] });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('absent and unreadable', async () => {
    expect(await readGlobalMcpServerNames(home)).toEqual({ status: 'absent' });
    expect(serverNamesOf('{"mcpServers": [] }')).toMatchObject({ status: 'unreadable' });
    expect(serverNamesOf('{"mcpServers": {}, "mcpServers": {}}')).toMatchObject({ status: 'unreadable' });
    expect(serverNamesOf('{}')).toEqual({ status: 'ok', names: [] });
    await put(mcpFile(), 'nope');
    expect(await readGlobalMcpServerNames(home)).toMatchObject({ status: 'unreadable' });
  });

  it('treats an empty or whitespace-only file as no servers, and still rejects invalid JSON', async () => {
    for (const text of ['', '   \n\t\r\n', '\uFEFF']) {
      await put(mcpFile(), text);
      expect(await readGlobalMcpServerNames(home)).toEqual({ status: 'ok', names: [] });
      expect(fs.readFileSync(mcpFile(), 'utf8')).toBe(text);
    }
    await put(mcpFile(), '{"mcpServers": {"a": {"command": "c"}}}');
    expect(await readGlobalMcpServerNames(home)).toEqual({ status: 'ok', names: ['a'] });
    await put(mcpFile(), '{"mcpServers": ');
    expect(await readGlobalMcpServerNames(home)).toEqual({ status: 'unreadable', reason: 'not valid JSON' });
  });
});

