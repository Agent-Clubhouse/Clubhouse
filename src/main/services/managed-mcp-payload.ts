/** MCP's native grammar, bounded only by the staging transport's byte admission. */
import { visit, type JSONPath } from 'jsonc-parser';
import { HostOperationError } from './annex-host-operations';
import { validatePayload, nameIssues } from './asset-catalog/validation';
import { MANAGED_PAYLOAD_LIMITS } from '../../shared/remote-managed-payloads';
import { MANAGED_MCPS_PREFIX as PREFIX, isManagedMcpDraft, type ManagedMcpDraft } from '../../shared/remote-managed-mcps';
import type { McpAssetPayload } from '../../shared/asset-catalog-types';
const fail = (): never => { throw new HostOperationError(PREFIX + '_invalid_payload'); };
const busy = (): never => { throw new HostOperationError(PREFIX + '_staging_busy'); };
/** Count JSON bytes without first allocating an oversized escaped string or whole envelope. */
export function encodeManagedMcpDraft(draft: ManagedMcpDraft): Buffer {
  if (!isManagedMcpDraft(draft)) return fail();
  let total = 0;
  const add = (n: number) => { total += n; if (total > MANAGED_PAYLOAD_LIMITS.payloadBytes) return busy(); };
  const string = (s: string) => {
    add(2);
    if (s.length > MANAGED_PAYLOAD_LIMITS.payloadBytes - total) return busy();
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 34 || c === 92 || (c === 8 || c === 9 || c === 10 || c === 12 || c === 13)) add(2);
      else if (c < 32) add(6);
      else if (c < 128) add(1);
      else if (c < 2048) add(2);
      else if (c >= 0xd800 && c <= 0xdbff && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) { add(4); i++; }
      else add(c >= 0xd800 && c <= 0xdfff ? 6 : 3);
    }
  };
  const value = (v: unknown): void => {
    if (typeof v === 'string') return string(v);
    if (Array.isArray(v)) { add(2 + Math.max(0, v.length - 1)); for (const item of v) value(item); return; }
    const entries = Object.entries(v as Record<string, unknown>).filter(([, item]) => item !== undefined);
    add(2 + Math.max(0, entries.length - 1));
    for (const [key, item] of entries) { string(key); add(1); value(item); }
  };
  value(draft);
  return Buffer.from(JSON.stringify(draft));
}
/** Closed native-depth grammar before JSON.parse allocates an object tree; no argument/env/string counts. */
function parse(bytes: Buffer, container: 'content' | 'payload'): Record<string, unknown> {
  if (bytes.length > MANAGED_PAYLOAD_LIMITS.payloadBytes) return busy();
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { /* telemetry-exempt: malformed private bytes never enter a refusal. */ return fail(); }
  const properties = new Map<string, Set<string>>();
  const payload = (p: JSONPath) => p.length === 1 && p[0] === container;
  const nested = (p: JSONPath) => container === 'payload' && p.length === 2 && p[0] === container && (p[1] === 'env' || p[1] === 'upstream');
  visit(text, {
    onObjectBegin(_o, _l, _line, _c, path) { const p = path(); if (!(p.length === 0 || payload(p) || nested(p))) return fail(); },
    onObjectProperty(property, _o, _l, _line, _c, path) {
      const p = path(), key = JSON.stringify(p);
      const allowed = p.length === 0 ? container === 'content' ? ['name', 'description', 'content'] : ['assetId', 'kind', 'revision', 'contentHash', 'payload']
        : payload(p) ? ['serverKey', 'transport', 'command', 'args', 'url', 'envVars', ...(container === 'payload' ? ['env', 'auth', 'upstream'] : [])]
          : p[1] === 'upstream' ? ['package', 'version'] : null;
      let seen = properties.get(key); if (!seen) { seen = new Set(); properties.set(key, seen); }
      if (['__proto__', 'constructor', 'prototype'].includes(property) || allowed && !allowed.includes(property) || seen.has(property)) return fail();
      seen.add(property);
    },
    onArrayBegin(_o, _l, _line, _c, path) { const p = path(); if (!(p.length === 2 && p[0] === container && (p[1] === 'args' || p[1] === 'envVars'))) return fail(); },
    onLiteralValue(value, _o, _l, _line, _c, path) {
      const p = path();
      if (container === 'payload' && p.length === 1 && p[0] === 'revision') { if (!Number.isSafeInteger(value) || Number(value) < 1) return fail(); return; }
      if (typeof value !== 'string') return fail();
      if (p.length === 1 && (container === 'payload' ? ['assetId', 'kind', 'contentHash'].includes(String(p[0])) : ['name', 'description'].includes(String(p[0])))) return;
      if (p[0] === container && (p.length === 2 && ['serverKey', 'transport', 'command', 'url', ...(container === 'payload' ? ['auth'] : [])].includes(String(p[1]))
        || p.length === 3 && (['args', 'envVars'].includes(String(p[1])) && Number.isInteger(p[2]) || nested(p.slice(0, 2))))) return;
      return fail();
    },
    onError() { return fail(); },
  }, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { /* telemetry-exempt: no payload is echoed. */ return fail(); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail();
  return raw as Record<string, unknown>;
}
export function parseManagedMcpDraft(bytes: Buffer, options: { builtin?: boolean; preserve?: boolean } = {}): ManagedMcpDraft {
  const raw = parse(bytes, 'content');
  if (!isManagedMcpDraft(raw) || nameIssues(raw.name.trim()).length) return fail();
  const checked = validatePayload('mcp', raw.content, options.builtin); if (!checked.ok) return fail();
  return { name: options.preserve ? raw.name : raw.name.trim(), description: options.preserve ? raw.description : raw.description.trim(), content: options.preserve ? raw.content : checked.payload };
}
/** Hidden saved env/auth/upstream stay host-only; the complete raw payload still binds the immutable head hash. */
export function parseManagedMcpRevision(bytes: Buffer, _builtin = false) {
  const raw = parse(bytes, 'payload');
  if (typeof raw.assetId !== 'string' || raw.kind !== 'mcp' || !Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1 || !raw.payload || typeof raw.payload !== 'object' || Array.isArray(raw.payload)) return fail();
  return { assetId: raw.assetId, revision: Number(raw.revision), payload: raw.payload as McpAssetPayload };
}
