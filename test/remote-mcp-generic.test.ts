/**
 * Remote MCP servers are generic: no product is named in the app because of
 * them, and their sign-in rules can't be loosened outside a test.
 */
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const NAME = /agora/i;
/** Named before remote servers existed, as an example of a personal connector and in help about it. */
const NAMED_BEFORE = ['src/renderer/features/help/content/agents-managed.chrome.md', 'src/renderer/features/managed/settings-fields.tsx'];

function files(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]));
}
const sources = files('src').filter((file) => /\.(tsx?|jsx?|mjs|cjs|css|html|json|md|feature)$/.test(file));
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');

describe('remote MCP servers name no product', () => {
  it('has no product name in any source file or UI text beyond the two that had one', () => {
    expect(sources.filter((file) => NAME.test(file) || NAME.test(read(file))).sort()).toEqual(NAMED_BEFORE);
  });

  it('has none in the files made for them', () => {
    const own = sources.filter((file) => /remote-?mcp/i.test(file));
    expect(own.length).toBeGreaterThan(20);
    expect(own.filter((file) => NAME.test(read(file)))).toEqual([]);
    expect(read('docs/remote-oauth-mcp.md')).not.toMatch(NAME);
  });
});

it('never lets the app use plain http or this computer’s own addresses for a sign-in', () => {
  const uses = sources.filter((file) => file.startsWith('src/main') && !/\.test\.ts$/.test(file) && /allowLoopbackHttp\s*:\s*true/.test(read(file)));
  expect(uses).toEqual([]);
  expect(read('src/main/services/remote-mcp/index.ts')).not.toContain('allowLoopbackHttp');
});
