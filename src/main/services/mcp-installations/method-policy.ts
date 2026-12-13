import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { isSecretKey, redactSecretValues } from '../../telemetry/diag-redaction';

export type ValueSchema =
  | { readonly type: 'string'; readonly maxLength: number }
  | { readonly type: 'integer'; readonly min: number; readonly max: number }
  | { readonly type: 'boolean' }
  | { readonly type: 'array'; readonly maxItems: number; readonly items: ValueSchema }
  | ObjectSchema;

interface ObjectSchema {
  readonly type: 'object';
  readonly additionalProperties: false;
  readonly fields: readonly { readonly name: string; readonly optional?: boolean; readonly value: ValueSchema }[];
}

type VersionedSchema = ObjectSchema & { readonly version: number };

/** A structured profile requires both representations of the same result.
 * Only these required top-level sources can contribute to the text sent on. */
export interface StructuredProjection {
  readonly schema: VersionedSchema;
  readonly fields: readonly {
    readonly name: string;
    readonly source: string;
    readonly kind: 'integer' | 'boolean' | 'count';
  }[];
}

export interface ToolMethod {
  readonly name: string;
  readonly schema: VersionedSchema;
  readonly projection: {
    readonly version: number; readonly type: 'text';
    readonly maxItems: number; readonly maxItemBytes: number; readonly maxBytes: number;
    readonly structured?: StructuredProjection;
  };
}

export interface ReviewedTool extends ToolMethod {
  readonly grant: 'allow' | 'ask' | 'deny';
  readonly actor: boolean;
  readonly target: boolean;
  readonly action: boolean;
  readonly serviceScope: boolean;
}

export type ToolValue = string | number | boolean | readonly ToolValue[] | ToolArguments;
export interface ToolArguments { readonly [key: string]: ToolValue }
export type ProjectedResult = { readonly content: readonly { readonly type: 'text'; readonly text: string }[] };

const maxDepth = 6;
const maxValues = 128;
const maxBytes = 8192;

/** Per representation, in addition to the schema and the text block limits. */
export const structuredLimits = Object.freeze({
  maxDepth, maxValues, maxKeys: 64, maxKeyBytes: 32, maxStringBytes: 4096, maxBytes: 8192,
});

function invalid(): never {
  throw new Error('Unsupported tool data');
}

export function publicName(name: string): boolean {
  return typeof name === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(name)
    && !name.includes('__') && !name.endsWith('_') && name !== 'constructor' && name !== 'prototype';
}

const own = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

/** Reject accessors, hidden fields and proxies before reading data. */
export function dataRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || types.isProxy(input) || Array.isArray(input)) invalid();
  const proto = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) invalid();
  const keys = Reflect.ownKeys(input);
  if (keys.length > 16) invalid();
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || !desc?.enumerable || !('value' in desc)) invalid();
  }
  return input as Record<string, unknown>;
}

function exact(input: unknown, keys: readonly string[]) {
  const record = dataRecord(input);
  if (Object.keys(record).length !== keys.length || keys.some(key => !own(record, key))) invalid();
}

function list(input: unknown, max: number): unknown[] {
  if (types.isProxy(input) || !Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype
    || input.length > max || Reflect.ownKeys(input).length !== input.length + 1) invalid();
  for (let i = 0; i < input.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(input, i);
    if (!desc?.enumerable || !('value' in desc)) invalid();
  }
  return input;
}

function bound(n: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(n) || n < 1 || n > max) invalid();
  return n;
}

const routing = new Set(['recipient', 'registration', 'binding', 'endpoint', 'resource', 'url', 'uri', 'header', 'headers',
  'installation', 'installationid', 'session', 'sessionid', 'launch', 'generation', 'transport', 'issuer', 'method',
  'identity', 'identityid', 'accountid', 'groupid', 'family', 'familyid', 'proof', 'dpop', 'callback', 'authority']);

function fieldName(name: string) {
  return publicName(name) && !isSecretKey(name) && !routing.has(name.replace(/_/g, ''));
}

function schemaSnapshot(root: VersionedSchema): VersionedSchema {
  let count = 0;
  const copy = (schema: ValueSchema, depth: number): ValueSchema => {
    if (depth > maxDepth || ++count > maxValues) invalid();
    dataRecord(schema);
    const { type } = schema;
    switch (type) {
      case 'boolean':
        exact(schema, ['type']);
        return Object.freeze({ type });
      case 'integer':
        exact(schema, ['type', 'min', 'max']);
        if (!Number.isSafeInteger(schema.min) || !Number.isSafeInteger(schema.max) || schema.min > schema.max) invalid();
        return Object.freeze({ type, min: schema.min, max: schema.max });
      case 'string':
        exact(schema, ['type', 'maxLength']);
        return Object.freeze({ type, maxLength: bound(schema.maxLength, 4096) });
      case 'array':
        exact(schema, ['type', 'maxItems', 'items']);
        return Object.freeze({ type, maxItems: bound(schema.maxItems, 32), items: copy(schema.items, depth + 1) });
      case 'object': {
        exact(schema, ['type', 'fields', 'additionalProperties', ...(depth === 1 ? ['version'] : [])]);
        if (schema.additionalProperties !== false) invalid();
        list(schema.fields, 16);
        const fields = schema.fields.map(field => {
          exact(field, own(field, 'optional') ? ['name', 'value', 'optional'] : ['name', 'value']);
          const { name, optional = false } = field;
          if (!fieldName(name) || typeof optional !== 'boolean') invalid();
          return Object.freeze({ name, optional, value: copy(field.value, depth + 1) });
        }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        if (new Set(fields.map(f => f.name)).size !== fields.length) invalid();
        return Object.freeze({ type, additionalProperties: false, fields: Object.freeze(fields) });
      }
      default: invalid();
    }
  };
  const schema = copy(root, 1);
  if (schema.type !== 'object') invalid();
  return Object.freeze({ ...schema, version: bound(root.version) });
}

function structuredSnapshot(input: StructuredProjection): StructuredProjection {
  exact(input, ['schema', 'fields']);
  const schema = schemaSnapshot(input.schema);
  if (!list(input.fields, 16).length) invalid();
  const names = new Set<string>();
  const fields = input.fields.map(field => {
    exact(field, ['name', 'source', 'kind']);
    const { name, source, kind } = field;
    const from = schema.fields.find(item => item.name === source);
    if (!fieldName(name) || names.has(name) || !from || from.optional
      || (kind !== 'integer' && kind !== 'boolean' && kind !== 'count')
      || from.value.type !== (kind === 'count' ? 'array' : kind)) invalid();
    names.add(name);
    return Object.freeze({ name, source, kind });
  });
  return Object.freeze({ schema, fields: Object.freeze(fields) });
}

/** Resolve the local grant for this installation and resource. Discovery never supplies a profile. */
export function permittedMethods(manifest: readonly ReviewedTool[]): readonly ToolMethod[] {
  list(manifest, 64);
  const names = new Set<string>();
  const allowed: ToolMethod[] = [];
  for (const tool of manifest) {
    exact(tool, ['name', 'grant', 'actor', 'target', 'action', 'serviceScope', 'schema', 'projection']);
    const { name, schema, projection, grant, actor, target, action, serviceScope } = tool;
    if (!publicName(name) || names.has(name)) invalid();
    names.add(name);
    if (grant !== 'allow' || actor !== true || target !== true || action !== true || serviceScope !== true) continue;
    const structured = own(dataRecord(projection), 'structured');
    exact(projection, ['version', 'type', 'maxItems', 'maxItemBytes', 'maxBytes', ...(structured ? ['structured'] : [])]);
    if (projection.type !== 'text') invalid();
    allowed.push(Object.freeze({
      name, schema: schemaSnapshot(schema),
      projection: Object.freeze({ version: bound(projection.version), type: 'text',
        maxItems: bound(projection.maxItems, 8), maxItemBytes: bound(projection.maxItemBytes, 4096),
        maxBytes: bound(projection.maxBytes, 16384),
        ...(structured && { structured: structuredSnapshot(projection.structured) }) }),
    }));
  }
  return Object.freeze(allowed.sort((a, b) => a.name < b.name ? -1 : 1));
}

function checkedText(input: unknown, max: number): string {
  if (typeof input !== 'string' || !input.length || input.length > max || !input.trim()
    || /[\p{Cs}\u{E0000}-\u{E007F}]|(?![\u00AD\u200C\u200D])\p{Cf}/u.test(input)
    || /[\p{Cc}]/u.test(input.replace(/[\n\r\t]/g, ''))
    || containsControl(input)) invalid();
  return input;
}

function containsControl(text: string): boolean {
  // A scheme or a field label alone is ordinary text. Look for a literal
  // token or compact signature, including across projected text blocks.
  if (/\b(?:(?:bearer|dpop)\s+|(?:bearer|dpop|authorization|callback|attestation|revocation|proof)\s*[:=]\s*)["']?(?:[a-z0-9_-]{16,}|[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)/i.test(text)) return true;
  if (/\b(?:set-cookie|x-api-key|(?:access|refresh)[_-]?token|key[_-]?ref)\s*[:=]\s*\S/i.test(text)) return true;
  // Diagnostic redaction also matches short bearer prose and arbitrary
  // authorization labels. Check its other secret patterns independently.
  const remaining = text.replace(/\b(?:bearer(?=\s)|authorization(?=\s*[:=]))/gi, 'label');
  return redactSecretValues(remaining) !== remaining;
}

export interface CheckedArguments {
  readonly args: ToolArguments;
  readonly json: string;
}

// Only re-use the encoding for our own deeply frozen, schema-bound snapshots.
const encodings = new WeakMap<ToolArguments, { method: ToolMethod; value: CheckedArguments }>();

export function checkedFor(method: ToolMethod, value: CheckedArguments): boolean {
  const encoding = encodings.get(value.args);
  return encoding?.method === method && encoding.value === value;
}

/** SDK objects are already decoded. Copy by schema, without coercion,
 * default values, getters, or a JSON round trip. No input alias survives.
 */
export function snapshotArguments(method: ToolMethod, input: unknown): CheckedArguments {
  let count = 0;
  let bytes = 0;
  const copy = (schema: ValueSchema, raw: unknown, depth: number): ToolValue => {
    if (++count > maxValues || depth > maxDepth) invalid();
    switch (schema.type) {
      case 'boolean':
        if (typeof raw !== 'boolean') invalid();
        return raw;
      case 'integer':
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || Object.is(raw, -0) || raw < schema.min || raw > schema.max) invalid();
        return raw;
      case 'string': {
        const text = checkedText(raw, schema.maxLength);
        bytes += Buffer.byteLength(text);
        if (bytes > maxBytes) invalid();
        return text;
      }
      case 'array': {
        const values = list(raw, schema.maxItems);
        if (!values.length) invalid();
        return Object.freeze(values.map(value => copy(schema.items, value, depth + 1)));
      }
      case 'object': {
        const record = dataRecord(raw);
        const out: Record<string, ToolValue> = {};
        for (const field of schema.fields) {
          if (own(record, field.name)) out[field.name] = copy(field.value, record[field.name], depth + 1);
          else if (!field.optional) invalid();
        }
        if (Object.keys(record).length !== Object.keys(out).length) invalid();
        return Object.freeze(out);
      }
    }
  };
  const args = copy(method.schema, input, 1) as ToolArguments;
  const prior = encodings.get(input as ToolArguments);
  const json = prior?.method === method ? prior.value.json : JSON.stringify(args);
  if (Buffer.byteLength(json) > maxBytes) invalid();
  const value = Object.freeze({ args, json });
  encodings.set(args, { method, value });
  return value;
}

export function argumentDigest(snapshot: CheckedArguments): string {
  return createHash('sha256').update(snapshot.json).digest('hex');
}

export function projectResult(limits: ToolMethod['projection'], raw: unknown): ProjectedResult {
  const blocks = list(raw, limits.maxItems);
  if (!blocks.length) invalid();
  let total = 0;
  const content = blocks.map(item => {
    exact(item, ['type', 'text']);
    const block = item as Record<string, unknown>;
    if (block.type !== 'text') invalid();
    const text = checkedText(block.text, limits.maxItemBytes);
    const bytes = Buffer.byteLength(text);
    total += bytes;
    if (bytes > limits.maxItemBytes || total > limits.maxBytes) invalid();
    return Object.freeze({ type: 'text' as const, text });
  });
  const joined = content.map(block => block.text).join('');
  if (containsControl(joined)) invalid();
  return Object.freeze({ content: Object.freeze(content) });
}

/** Called only after streaming schema validation of both copies. Never
 * serialize either input, even if all its fields were selected. */
export function projectStructuredResult(limits: ToolMethod['projection'], result: ToolArguments): ProjectedResult {
  if (!own(limits, 'structured') || !limits.structured) invalid();
  const output: Record<string, number | boolean> = Object.create(null);
  for (const { name, source, kind } of limits.structured.fields) {
    const value = result[source];
    if (kind === 'count' && Array.isArray(value)) output[name] = value.length;
    else if (kind === 'integer' && typeof value === 'number') output[name] = value;
    else if (kind === 'boolean' && typeof value === 'boolean') output[name] = value;
    else invalid();
  }
  return projectResult(limits, [{ type: 'text', text: JSON.stringify(output) }]);
}

/** Bound replay memory without evicting a still usable request ID. */
export class RequestIds {
  readonly #seen = new Set<string | number>();

  take(id: unknown): boolean {
    if (typeof id !== 'string' && typeof id !== 'number') return false;
    if (typeof id === 'string' ? !/^[\w.:-]{1,128}$/.test(id) : !Number.isSafeInteger(id) || id < 0) return false;
    if (this.#seen.size >= 4096 || this.#seen.has(id)) return false;
    this.#seen.add(id);
    return true;
  }
}
