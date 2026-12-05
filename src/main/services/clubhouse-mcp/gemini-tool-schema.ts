/**
 * Presentation only for Antigravity's Gemini function_declarations (#4537).
 * These use the OpenAPI Schema subset, not arbitrary JSON Schema:
 * https://ai.google.dev/api/caching#Schema
 * Never register these approximations: callTool must validate the original.
 */
import type { McpToolDefinition } from './types';

type Schema = Record<string, unknown>;
const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
const FORMATS: Record<string, readonly string[]> = {
  string: ['enum', 'date-time'], number: ['float', 'double'], integer: ['int32', 'int64'],
};
const NUMERIC_FIELDS = ['minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength'] as const;
const record = (value: unknown): Schema | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Schema : undefined;

/** A new tree: neither the registry nor its cached tool list may be mutated. */
export function sanitizeGeminiToolSchema(input: unknown): McpToolDefinition['inputSchema'] {
  const root = record(input) ?? {};
  const ancestors = new Set<unknown>();
  const visit = (value: unknown, top = false, depth = 0): Schema => {
    if (depth > 32 || ancestors.has(value)) return { type: 'string', description: 'See the tool description for this value.' };
    ancestors.add(value);
    let source = record(value) ?? {};
    // Resolve local references before stripping the keyword. Recursive/external
    // references fall back to a plain value rather than poisoning the whole list.
    if (typeof source.$ref === 'string' && source.$ref.startsWith('#/')) {
      let target: unknown = root;
      for (const key of source.$ref.slice(2).split('/')) target = record(target)?.[key.replace(/~1/g, '/').replace(/~0/g, '~')];
      if (record(target) && !ancestors.has(target)) {
        const resolved = visit(target, top, depth + 1);
        source = { ...resolved, ...source, $ref: undefined };
      }
    }
    const alternatives = [source.anyOf, source.oneOf, source.allOf].find(Array.isArray) as unknown[] | undefined;
    let nullable = source.nullable === true;
    const notes: string[] = [];
    if (alternatives) {
      const branches = alternatives.map(record).filter((s): s is Schema => !!s);
      nullable ||= branches.some(s => s.type === 'null');
      const branch = branches.find(s => s.type !== 'null');
      if (branch) source = { ...visit(branch, top, depth + 1), ...source };
      notes.push(`Accepted alternatives: ${JSON.stringify(alternatives)}.`);
    }
    let type = source.type;
    if (Array.isArray(type)) {
      nullable ||= type.includes('null');
      notes.push(`Accepted types: ${type.join(', ')}.`);
      type = type.find(t => TYPES.has(t));
    }
    if (type === 'null') { nullable = true; type = 'string'; }
    if (typeof type !== 'string' || !TYPES.has(type)) {
      type = source.properties || source.additionalProperties ? 'object' : source.items ? 'array'
        : Array.isArray(source.enum) && typeof source.enum[0] === 'number' ? 'number' : 'string';
    }
    if (top) type = 'object';
    const out: Schema = { type };
    for (const key of ['title', 'description'] as const) if (typeof source[key] === 'string') out[key] = source[key];
    if (nullable) out.nullable = true;
    for (const key of NUMERIC_FIELDS) if (typeof source[key] === 'number' && Number.isFinite(source[key])) out[key] = source[key];
    if (typeof source.format === 'string' && FORMATS[type as string]?.includes(source.format)) out.format = source.format;
    if (Array.isArray(source.enum)) {
      const strings = source.enum.filter((v): v is string => typeof v === 'string' && v.length > 0);
      if (type === 'string' && strings.length > 0) out.enum = [...new Set(strings)];
      // Do not stringify numeric enums: handlers still require numbers.
      if (strings.length !== source.enum.length || type !== 'string') notes.push(`Allowed values: ${JSON.stringify(source.enum)}.`);
    }
    if (source.const !== undefined) notes.push(`Required value: ${JSON.stringify(source.const)}.`);
    if (type === 'array') {
      out.items = visit(Array.isArray(source.items) ? source.items[0] : source.items, false, depth + 1);
    }
    if (type === 'object') {
      const properties = record(source.properties) ?? {};
      const entries = Object.entries(properties).map(([key, child]) => [key, visit(child, false, depth + 1)]);
      if (entries.length) {
        out.properties = Object.fromEntries(entries);
        if (source.additionalProperties === true || record(source.additionalProperties)) {
          out.additionalProperties = true;
        }
        if (Array.isArray(source.required)) {
          const required = source.required.filter((key): key is string => typeof key === 'string' && Object.prototype.hasOwnProperty.call(properties, key));
          if (required.length) out.required = [...new Set(required)];
        }
      } else if (!top) {
        // Gemini rejects a nested OBJECT without named properties. Keep its
        // JSON object shape (never require callers to encode it as a string).
        // This optional sentinel is presentation only and must never be sent;
        // additionalProperties: true keeps strict validators (such as
        // Antigravity CLI's client-side validator, #4724) from treating the
        // placeholder-only properties map as closed.
        out.properties = { _clubhouse_omit: { type: 'string', description: 'Compatibility placeholder. Omit this key; use the object keys described by the tool.' } };
        if (source.additionalProperties !== false) out.additionalProperties = true;
        notes.push('Free-form JSON object; use the keys described by the tool.');
      }
      if (record(source.additionalProperties)) notes.push(`Object values follow: ${JSON.stringify(source.additionalProperties)}.`);
    }
    if (notes.length) out.description = [out.description, ...notes].filter(Boolean).join(' ');
    ancestors.delete(value);
    return out;
  };
  return visit(root, true) as McpToolDefinition['inputSchema'];
}
