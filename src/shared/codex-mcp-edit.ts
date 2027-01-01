import { parse as parseNativeToml } from 'smol-toml';
import { parseTOML, getStaticTOMLValue, type AST } from 'toml-eslint-parser';
import { parseCodexMcpConfig } from './codex-mcp-config';
import { isRecord } from './records';

export const CODEX_MCP_EDIT_LIMITS = { bytes: 2 * 1024 * 1024, changes: 128 } as const;
export interface CodexMcpEditableValue {
  id: string; path: string[]; value: string; kind: 'string' | 'boolean' | 'strings';
  editable: boolean; reason?: 'contains_comments';
}
interface CodexMcpValueChange { id: string; value: string }
export class CodexMcpEditError extends Error {
  constructor(readonly code: 'invalid' | 'unsupported' | 'too_large') { super(`codex_mcp_edit_${code}`); }
}
const fail = (code: CodexMcpEditError['code'] = 'unsupported'): never => { throw new CodexMcpEditError(code); };
function isCodexMcpChanges(v: unknown): v is CodexMcpValueChange[] {
  return Array.isArray(v) && v.length <= CODEX_MCP_EDIT_LIMITS.changes && v.every(c => isRecord(c)
    && Object.keys(c).length === 2 && typeof c.id === 'string' && c.id.length <= 8192 && typeof c.value === 'string'
    && c.value.length <= CODEX_MCP_EDIT_LIMITS.bytes) && new Set(v.map(c => c.id)).size === v.length;
}
function bounded(raw: string) {
  const bytes = new TextEncoder().encode(raw);
  if (bytes.length > CODEX_MCP_EDIT_LIMITS.bytes) return fail('too_large');
  if (new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) !== raw) return fail('invalid');
}
function ast(raw: string) {
  try { return parseTOML(raw, { tomlVersion: '1.0.0' }); } catch { /* telemetry-exempt: rethrown as a typed CodexMcpEditError by fail(). */ return fail('unsupported'); }
}
function kind(path: string[]): CodexMcpEditableValue['kind'] | undefined {
  if (path[0] !== 'mcp_servers' || path.length < 3) return;
  if (path.length === 3) {
    if (['command', 'url'].includes(path[2])) return 'string';
    if (['enabled', 'required'].includes(path[2])) return 'boolean';
    if (path[2] === 'args') return 'strings';
  }
  if (path.length === 4 && ['env', 'http_headers', 'env_http_headers'].includes(path[2])) return 'string';
}
function matches(value: unknown, type: CodexMcpEditableValue['kind']) {
  return type === 'strings' ? Array.isArray(value) && value.every(v => typeof v === 'string') : typeof value === type;
}
const keys = (key: AST.TOMLKey) => key.keys.map(k => k.type === 'TOMLBare' ? k.name : k.value);
function lookup(value: unknown, path: string[]): unknown {
  for (const key of path) {
    if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, key)) return fail();
    value = value[key];
  }
  return value;
}
/** Compare native values without JSON coercion (dates, bigint, NaN and signed zero).
 * Mask only the exact approved value subtrees when proving all other paths unchanged.
 */
function sameNative(a: unknown, b: unknown, ignored = new Set<string>(), path: string[] = []): boolean {
  if (ignored.has(JSON.stringify(path)) || Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)
    || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date || b instanceof Date) {
    if (!(a instanceof Date) || !(b instanceof Date) || !Object.is(Date.prototype.getTime.call(a), Date.prototype.getTime.call(b))) return false;
  }
  const left = Object.keys(a), right = Object.keys(b);
  if (left.length !== right.length || Array.isArray(a) && (a as unknown[]).length !== (b as unknown[]).length) return false;
  return left.every(key => Object.prototype.hasOwnProperty.call(b, key)
    && sameNative((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], ignored, [...path, key]));
}
function nativeDocument(raw: string): unknown {
  try { return parseNativeToml(raw, { integersAsBigInt: 'asNeeded' }); } catch { /* telemetry-exempt: rethrown as a typed CodexMcpEditError by fail(). */ return fail('invalid'); }
}
function astDocument(tree: AST.TOMLProgram): unknown {
  try { return getStaticTOMLValue(tree); } catch { /* telemetry-exempt: rethrown as a typed CodexMcpEditError by fail(). */ return fail('unsupported'); }
}

/** Native source is retained verbatim. Ranges and parsed native values never cross IPC. */
export function planCodexMcpEdits(raw: string) {
  bounded(raw);
  let semantic: ReturnType<typeof parseCodexMcpConfig>;
  try { semantic = parseCodexMcpConfig(raw); } catch { /* telemetry-exempt: rethrown as a typed CodexMcpEditError by fail(). */ return fail('invalid'); }
  const tree = ast(raw), originalNative = nativeDocument(raw), originalAst = astDocument(tree);
  const slots = new Map<string, { row: CodexMcpEditableValue; range: [number, number]; semantic: unknown }>();
  const visit = (entry: AST.TOMLKeyValue, prefix: (string | number)[]) => {
    const full = [...prefix, ...keys(entry.key)];
    if (full.some(p => typeof p !== 'string')) return; // Unknown array-table fields are immutable.
    const path = full as string[], type = kind(path), node = entry.value;
    if (type) {
      const id = JSON.stringify(path), value = getStaticTOMLValue(node), expected = lookup({ mcp_servers: semantic.servers }, path);
      if (!matches(value, type) || !sameNative(value, expected) || slots.has(id)) return fail();
      const comments = tree.comments.some(c => c.range[0] < node.range[1] && c.range[1] > node.range[0]);
      slots.set(id, { row: { id, path, kind: type, value: raw.slice(...node.range), editable: !comments,
        ...(comments && { reason: 'contains_comments' as const }) }, range: node.range, semantic: expected });
    } else if (node.type === 'TOMLInlineTable') for (const child of node.body) visit(child, path);
  };
  for (const entry of tree.body[0].body) {
    if (entry.type === 'TOMLKeyValue') visit(entry, []);
    else for (const child of entry.body) visit(child, entry.resolvedKey);
  }
  const values = [...slots.values()].map(s => structuredClone(s.row));
  return { values, apply(changes: unknown): string {
    if (!isCodexMcpChanges(changes)) return fail('invalid');
    const edits = changes.map(change => {
      bounded(change.value); const slot = slots.get(change.id);
      if (!slot || !slot.row.editable) return fail();
      if (change.value === slot.row.value) return { range: slot.range, value: change.value, path: slot.row.path, requested: slot.semantic };
      // Literal CR/CRLF string normalization differs between the parsers; never introduce it.
      if (change.value.includes('\r')) return fail('unsupported');
      // One complete value only: no added assignments, tables, comments or whitespace outside its token.
      const probe = ast(`value = ${change.value}\n`), body = probe.body[0].body;
      if (probe.comments.length || body.length !== 1 || body[0].type !== 'TOMLKeyValue') return fail('invalid');
      const node = body[0].value;
      if (node.range[0] !== 8 || node.range[1] !== 8 + change.value.length || !matches(getStaticTOMLValue(node), slot.row.kind)) return fail('invalid');
      const requested = lookup(nativeDocument(`value = ${change.value}\n`), ['value']);
      if (!sameNative(requested, getStaticTOMLValue(node))) return fail('unsupported');
      return { range: slot.range, value: change.value, path: slot.row.path, requested };
    }).sort((a, b) => a.range[0] - b.range[0]);
    let next = '', cursor = 0;
    for (const edit of edits) {
      if (edit.range[0] < cursor) return fail();
      next += raw.slice(cursor, edit.range[0]) + edit.value; cursor = edit.range[1];
    }
    next += raw.slice(cursor); bounded(next);
    // Both parsers must accept the whole result. No whole-document serializer is used.
    try { parseCodexMcpConfig(next); } catch { /* telemetry-exempt: rethrown as a typed CodexMcpEditError by fail(). */ return fail('invalid'); }
    const finishedNative = nativeDocument(next), finishedAst = astDocument(ast(next));
    for (const edit of edits) {
      const native = lookup(finishedNative, edit.path), ranged = lookup(finishedAst, edit.path);
      if (!sameNative(native, ranged) || !sameNative(native, edit.requested)) return fail('unsupported');
    }
    const edited = new Set(edits.map(edit => JSON.stringify(edit.path)));
    if (!sameNative(originalNative, finishedNative, edited) || !sameNative(originalAst, finishedAst, edited)) return fail('unsupported');
    return next;
  } };
}

/** Accept a reviewed full-text proposal only when the local value planner can produce
 * those exact bytes. Unrelated keys, whitespace and comments remain immutable.
 */
export function validateCodexMcpReplacement(original: string, next: string): void {
  const before = planCodexMcpEdits(original), after = planCodexMcpEdits(next);
  const proposed = new Map(after.values.map(value => [value.id, value]));
  const changes: CodexMcpValueChange[] = [];
  for (const value of before.values) {
    const replacement = proposed.get(value.id);
    if (!replacement) return fail('unsupported');
    if (replacement.value !== value.value) changes.push({ id: value.id, value: replacement.value });
  }
  if (before.apply(changes) !== next) return fail('unsupported');
}
