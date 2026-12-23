/**
 * Read-only access to the user's Antigravity profile (#3794).
 *
 * Clubhouse never writes under `~/.gemini`. It reads one documented file,
 * `~/.gemini/config/mcp_config.json`, for the server names only, so the
 * `clubhouse` collision check can run (https://antigravity.google/docs/mcp/).
 * Values, env, headers and every other key are never returned or logged.
 *
 * The file may start with a UTF-8 BOM and may hold comments, so the parser
 * below accepts both, plus trailing commas. It also reports the position of
 * every object member, which the workspace merge in mcp-config.ts uses to
 * insert and remove its entry without rewriting the user's bytes.
 */
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { tel } from '../../telemetry/facade';
import { ANTIGRAVITY_GLOBAL_PATHS } from '../../../shared/providers/antigravity';

// ── JSONC parser with member spans ─────────────────────────────────────────

export interface JsoncMember {
  key: string;
  /** Offset of the key's opening quote. */
  keyStart: number;
  value: JsoncNode;
}

export type JsoncNode =
  | { kind: 'object'; start: number; end: number; members: JsoncMember[] }
  | { kind: 'array'; start: number; end: number; items: JsoncNode[] }
  | { kind: 'value'; start: number; end: number; value: string | number | boolean | null };

export class JsoncError extends Error {}

/** Parse JSON with an optional BOM, comments and trailing commas. Offsets index `text` as given. */
export function parseJsonc(text: string): JsoncNode {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const fail = (what: string): never => { throw new JsoncError(`${what} at offset ${i}`); };

  const skip = (): void => {
    for (;;) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
      if (c === '/' && text[i + 1] === '/') {
        while (i < text.length && text[i] !== '\n') i++;
        continue;
      }
      if (c === '/' && text[i + 1] === '*') {
        const close = text.indexOf('*/', i + 2);
        if (close < 0) fail('unterminated comment');
        i = close + 2;
        continue;
      }
      return;
    }
  };

  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\\') i++;
      if (text[i] === '\n') fail('newline in string');
      i++;
    }
    if (i >= text.length) fail('unterminated string');
    i++;
    try { return JSON.parse(text.slice(start, i)) as string; }
    catch {
      // telemetry-exempt: invalid JSON is converted into a parser error for the caller.
      return fail('invalid string');
    }
  };

  const value = (depth: number): JsoncNode => {
    if (depth > 64) fail('nesting too deep');
    skip();
    const start = i;
    const c = text[i];
    if (c === '{') {
      i++;
      const members: JsoncMember[] = [];
      for (;;) {
        skip();
        if (text[i] === '}') { i++; break; }
        if (text[i] !== '"') fail('expected key');
        const keyStart = i;
        const key = str();
        skip();
        if (text[i] !== ':') fail('expected colon');
        i++;
        members.push({ key, keyStart, value: value(depth + 1) });
        skip();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; break; }
        fail('expected comma or }');
      }
      return { kind: 'object', start, end: i, members };
    }
    if (c === '[') {
      i++;
      const items: JsoncNode[] = [];
      for (;;) {
        skip();
        if (text[i] === ']') { i++; break; }
        items.push(value(depth + 1));
        skip();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; break; }
        fail('expected comma or ]');
      }
      return { kind: 'array', start, end: i, items };
    }
    if (c === '"') return { kind: 'value', start, end: (str(), i), value: JSON.parse(text.slice(start, i)) as string };
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
    if (!m) return fail('unexpected token');
    i += m[0].length;
    return { kind: 'value', start, end: i, value: JSON.parse(m[0]) as number | boolean | null };
  };

  const root = value(0);
  skip();
  if (i !== text.length) fail('trailing content');
  return root;
}

/** The member named `key`, or 'duplicate' when the object names it more than once. */
export function memberOf(node: JsoncNode, key: string): JsoncMember | undefined | 'duplicate' {
  if (node.kind !== 'object') return undefined;
  const found = node.members.filter((m) => m.key === key);
  return found.length > 1 ? 'duplicate' : found[0];
}

/** `text` without these ranges, which don't overlap. */
export function cutRanges(text: string, ranges: Array<[number, number]>): string {
  let out = text;
  for (const [a, b] of [...ranges].sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + out.slice(b);
  return out;
}

/** Plain JS value of a node (for small, already allowlisted reads). */
export function toPlain(node: JsoncNode): unknown {
  if (node.kind === 'value') return node.value;
  if (node.kind === 'array') return node.items.map(toPlain);
  const out: Record<string, unknown> = {};
  for (const m of node.members) out[m.key] = toPlain(m.value);
  return out;
}

// ── Documented profile paths ───────────────────────────────────────────────

const fromHome = (rel: string, home: string = os.homedir()): string => path.join(home, ...rel.split('/'));

export function globalMcpConfigPath(home?: string): string {
  return fromHome(ANTIGRAVITY_GLOBAL_PATHS.globalMcp, home);
}

/** Bounded read; larger files count as unreadable. */
const MAX_PROFILE_BYTES = 1024 * 1024;

async function readBounded(file: string): Promise<{ status: 'absent' } | { status: 'unreadable' } | { status: 'ok'; text: string }> {
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size > MAX_PROFILE_BYTES) return { status: 'unreadable' };
    return { status: 'ok', text: await fsp.readFile(file, 'utf-8') };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'absent' };
    tel.exception(Object.assign(new Error('antigravity_profile_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
    return { status: 'unreadable' };
  }
}

// ── Global MCP config: names only ──────────────────────────────────────────

export type GlobalMcpNamesRead =
  | { status: 'absent' }
  | { status: 'ok'; names: string[] }
  /** The collision check can't pass on this: the start is refused with the reason. */
  | { status: 'unreadable'; reason: string };

/** Server names under `mcpServers` in the global MCP config. Never returns or logs a server's definition. */
export async function readGlobalMcpServerNames(home?: string): Promise<GlobalMcpNamesRead> {
  const read = await readBounded(globalMcpConfigPath(home));
  if (read.status === 'absent') return { status: 'absent' };
  if (read.status !== 'ok') return { status: 'unreadable', reason: 'could not read the file' };
  return serverNamesOf(read.text);
}

/** `mcpServers` member names of a JSONC MCP config text. */
export function serverNamesOf(text: string): GlobalMcpNamesRead {
  // Antigravity's own setup can leave the file empty: that's a config with no servers.
  if (text.replace(/^\uFEFF/, '').trim() === '') return { status: 'ok', names: [] };
  let root: JsoncNode;
  try { root = parseJsonc(text); }
  catch {
    // telemetry-exempt: invalid user configuration is returned as unreadable.
    return { status: 'unreadable', reason: 'not valid JSON' };
  }
  if (root.kind !== 'object') return { status: 'unreadable', reason: 'top level is not an object' };
  const servers = memberOf(root, 'mcpServers');
  if (servers === 'duplicate') return { status: 'unreadable', reason: 'mcpServers appears more than once' };
  if (!servers) return { status: 'ok', names: [] };
  if (servers.value.kind !== 'object') return { status: 'unreadable', reason: 'mcpServers is not an object' };
  return { status: 'ok', names: servers.value.members.map((m) => m.key) };
}

