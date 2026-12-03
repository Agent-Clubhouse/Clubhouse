/** Complete skill draft parsing, with structural bounds before object-tree allocation. */
import { visit, type JSONPath } from 'jsonc-parser';
import { HostOperationError } from './annex-host-operations';
import { validatePayload, nameIssues, MAX_SKILL_FILE_BYTES, MAX_SKILL_BUNDLE_BYTES, MAX_SKILL_FILES } from './asset-catalog/validation';
import { MANAGED_SKILLS_PREFIX as PREFIX, MANAGED_PAYLOAD_LIMITS, type ManagedSkillDraft } from '../../shared/remote-managed-payloads';
const fail = (): never => { throw new HostOperationError(PREFIX + '_invalid_payload'); };
/** Header metadata and native file strings are bounded while visiting, before JSON.parse builds arrays/objects. */
function parse(bytes: Buffer, container: 'content' | 'payload'): Record<string, unknown> {
  if (bytes.length > MANAGED_PAYLOAD_LIMITS.payloadBytes) return fail();
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { /* telemetry-exempt: no private parser bytes or native paths leave the host. */ return fail(); }
  const properties = new Map<string, Set<string>>(); let contentBytes = 0;
  const fileObject = (p: JSONPath) => p.length === 3 && p[0] === container && p[1] === 'files' && Number.isInteger(p[2]) && Number(p[2]) >= 0 && Number(p[2]) < MAX_SKILL_FILES;
  visit(text, {
    onObjectBegin(_offset, _length, _line, _character, path) {
      const p = path(); if (!(p.length === 0 || p.length === 1 && p[0] === container || fileObject(p))) return fail();
    },
    onObjectProperty(property, _offset, _length, _line, _character, path) {
      const p = path(), key = JSON.stringify(p), allowed = p.length === 0 ? container === 'content' ? ['name', 'description', 'content'] : ['assetId', 'kind', 'revision', 'contentHash', 'payload'] : p.length === 1 ? ['skillName', 'files'] : ['path', 'content', 'encoding', 'executable'];
      let seen = properties.get(key); if (!seen) { seen = new Set(); properties.set(key, seen); }
      if (!allowed.includes(property) || seen.has(property)) return fail(); seen.add(property);
    },
    onArrayBegin(_offset, _length, _line, _character, path) { const p = path(); if (!(p.length === 2 && p[0] === container && p[1] === 'files')) return fail(); },
    onLiteralValue(value: unknown, _offset, _length, _line, _character, path) {
      const p = path();
      if (container === 'payload' && p.length === 1) {
        if (p[0] === 'revision') { if (!Number.isSafeInteger(value) || Number(value) < 1) return fail(); }
        else if (typeof value !== 'string' || value.length > 128 || !['assetId', 'kind', 'contentHash'].includes(String(p[0]))) return fail();
        return;
      }
      if (p.length === 1 && (p[0] === 'name' || p[0] === 'description')) {
        if (typeof value !== 'string' || value.length > (p[0] === 'name' ? 200 : 2000)) return fail(); return;
      }
      if (p.length === 2 && p[0] === container && p[1] === 'skillName') { if (typeof value !== 'string' || value.length > 64) return fail(); return; }
      if (p.length !== 4 || !fileObject(p.slice(0, 3))) return fail();
      const key = p[3];
      if (key === 'executable') { if (typeof value !== 'boolean') return fail(); return; }
      if (typeof value !== 'string') return fail();
      if (key === 'path') { if (value.length > 200) return fail(); }
      else if (key === 'encoding') { if (value !== 'utf8' && value !== 'base64') return fail(); }
      else if (key === 'content') {
        const size = Buffer.byteLength(value, 'utf8'); contentBytes += size;
        // Base64 can be larger than the decoded native limit; the native parser
        // below checks actual encoding, canonical padding and decoded bytes.
        if (size > 4 * Math.ceil(MAX_SKILL_FILE_BYTES / 3) || contentBytes > 4 * Math.ceil(MAX_SKILL_BUNDLE_BYTES / 3) + 4 * MAX_SKILL_FILES) return fail();
      } else return fail();
    },
    onError() { return fail(); },
  }, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  let draft: unknown;
  try { draft = JSON.parse(text); } catch { /* telemetry-exempt: a coded refusal never echoes private draft bytes. */ return fail(); }
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return fail();
  return draft as Record<string, unknown>;
}
export function parseManagedSkillDraft(bytes: Buffer, options: { builtin?: boolean; preserve?: boolean } = {}): ManagedSkillDraft {
  const raw = parse(bytes, 'content');
  if (typeof raw.name !== 'string' || typeof raw.description !== 'string' || nameIssues(raw.name.trim()).length) return fail();
  const validation = validatePayload('skill', raw.content, options.builtin);
  if (!validation.ok) return fail();
  return { name: options.preserve ? raw.name : raw.name.trim(), description: options.preserve ? raw.description : raw.description.trim(),
    content: options.preserve ? raw.content as ManagedSkillDraft['content'] : validation.payload };
}
/** Immutable native revision envelope; the catalog's head hash is checked by the reader. */
export function parseManagedSkillRevision(bytes: Buffer, builtin = false) {
  const raw = parse(bytes, 'payload');
  if (typeof raw.assetId !== 'string' || !Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1) return fail();
  const validation = validatePayload('skill', raw.payload, builtin);
  if (!validation.ok) return fail();
  // Reads preserve the saved literal flags; native validation remains authoritative on a later write.
  return { assetId: raw.assetId, revision: Number(raw.revision), payload: raw.payload as ManagedSkillDraft['content'] };
}
