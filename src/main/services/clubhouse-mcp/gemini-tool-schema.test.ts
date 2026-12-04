import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeGeminiToolSchema } from './gemini-tool-schema';
import * as registry from './tool-registry';
import { registerClubhouseMcpTools } from './tools/register-all';

/** Independent check of the conservative function_declarations subset we serve. */
function compatibilityIssues(schema: Record<string, unknown>, top = true, path = '$'): string[] {
  const issues: string[] = [];
  const allowed = new Set(['type', 'title', 'description', 'nullable', 'format', 'enum', 'items', 'properties', 'required',
    'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength']);
  for (const key of Object.keys(schema)) if (!allowed.has(key)) issues.push(`${path}.${key}: unsupported keyword`);
  if (!['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(schema.type as string)) issues.push(`${path}.type: needs one concrete type`);
  if (schema.enum !== undefined && (schema.type !== 'string' || !Array.isArray(schema.enum) || !schema.enum.length || schema.enum.some(v => typeof v !== 'string' || !v.length))) issues.push(`${path}.enum: needs nonempty strings`);
  if (schema.format !== undefined && !({ string: ['enum', 'date-time'], number: ['float', 'double'], integer: ['int32', 'int64'] }[schema.type as string] ?? []).includes(schema.format as string)) issues.push(`${path}.format: unsupported format`);
  if (schema.type === 'array') {
    if (!schema.items || typeof schema.items !== 'object' || Array.isArray(schema.items)) issues.push(`${path}.items: missing item schema`);
    else issues.push(...compatibilityIssues(schema.items as Record<string, unknown>, false, `${path}.items`));
  }
  if (schema.type === 'object') {
    const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
    if (properties && Object.keys(properties).length === 0 || !top && !properties) issues.push(`${path}.properties: empty object`);
    for (const key of (schema.required ?? []) as string[]) if (!properties || !Object.prototype.hasOwnProperty.call(properties, key)) issues.push(`${path}.required: unknown property ${key}`);
    for (const [key, child] of Object.entries(properties ?? {})) issues.push(...compatibilityIssues(child, false, `${path}.${key}`));
  }
  return issues;
}

describe('Gemini tool schema presentation', () => {
  it('drops empty enums, keeps numeric argument types and records constraints in descriptions', () => {
    const schema = sanitizeGeminiToolSchema({ type: 'object', properties: {
      color: { type: 'string', enum: ['', 'red', 'none'] }, days: { type: 'number', enum: [1, 7] }, empty: { type: 'string', enum: [''] },
    } });
    expect(schema.properties?.color).toMatchObject({ enum: ['red', 'none'] });
    expect(schema.properties?.days).toEqual({ type: 'number', description: 'Allowed values: [1,7].' });
    expect(schema.properties?.empty).not.toHaveProperty('enum');
    expect(compatibilityIssues(schema)).toEqual([]);
  });

  it('recurses through properties/items, strips unknown keywords and unsupported formats, and fills missing array items', () => {
    const input = { type: 'object', $schema: 'draft', additionalProperties: false, properties: {
      rows: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {
        id: { type: 'string', format: 'uuid', const: 'x' }, when: { type: 'string', format: 'date-time' },
      } } }, unknown: { type: 'array' }, dictionary: { type: 'object', properties: {}, additionalProperties: { type: 'string' } },
    }, required: ['rows', 'stale'] };
    const before = JSON.stringify(input);
    const output = sanitizeGeminiToolSchema(input);
    expect(compatibilityIssues(output)).toEqual([]);
    expect(output.required).toEqual(['rows']);
    expect(output.properties?.unknown).toEqual({ type: 'array', items: { type: 'string' } });
    expect(JSON.stringify(output)).toContain('date-time');
    expect(JSON.stringify(output)).not.toContain('uuid');
    expect(JSON.stringify(input)).toBe(before);
    expect(sanitizeGeminiToolSchema(output)).toEqual(output);
  });

  it('presents nullable and mixed unions as a concrete branch with the original alternatives described', () => {
    const output = sanitizeGeminiToolSchema({ type: 'object', properties: {
      context: { type: ['string', 'null'] }, time: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
      nested: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
    } });
    expect(output.properties?.context).toMatchObject({ type: 'string', nullable: true });
    expect(output.properties?.time).toMatchObject({ type: 'number', nullable: true, description: expect.stringContaining('Accepted alternatives:') });
    expect(output.properties?.nested).toMatchObject({ type: 'array', nullable: true, items: { type: 'string' } });
    expect(compatibilityIssues(output)).toEqual([]);
  });

  it('resolves local references, tolerates recursive/external references and boolean schemas', () => {
    const output = sanitizeGeminiToolSchema({ type: 'object', $defs: { item: { type: 'integer', minimum: 1 }, recursive: { $ref: '#/$defs/recursive' } }, properties: {
      count: { $ref: '#/$defs/item' }, loop: { $ref: '#/$defs/recursive' }, external: { $ref: 'external.json' }, arbitrary: true,
    } });
    expect(output.properties?.count).toEqual({ type: 'integer', minimum: 1 });
    expect(compatibilityIssues(output)).toEqual([]);
  });

  it('omits empty root properties for tools that take no arguments', () => {
    expect(sanitizeGeminiToolSchema({ type: 'object', properties: {}, additionalProperties: false })).toEqual({ type: 'object' });
  });
});

describe('entire registered Clubhouse MCP schema inventory (#4537)', () => {
  beforeEach(() => registry._resetForTesting());

  it('checks every global and template, including tools hidden by runtime grants and groups', () => {
    const globals = vi.spyOn(registry, 'registerGlobalTool');
    const templates = vi.spyOn(registry, 'registerToolTemplate');
    registerClubhouseMcpTools();
    const tools = [
      ...globals.mock.calls.map(([name, definition]) => ({ name: `global:${name}`, schema: definition.inputSchema })),
      ...templates.mock.calls.map(([kind, name, definition]) => ({ name: `${kind}:${name}`, schema: definition.inputSchema })),
    ];
    expect(tools.length).toBeGreaterThan(100);
    expect(tools.length).toBe(registry.listToolGrants().length);
    const audit: Record<string, string[]> = {};
    for (const { name, schema } of tools) {
      const original = JSON.stringify(schema);
      const sanitized = sanitizeGeminiToolSchema(schema);
      expect(compatibilityIssues(sanitized), name).toEqual([]);
      expect(JSON.stringify(schema), `${name}: original must not change`).toBe(original);
      const issues = compatibilityIssues(schema);
      if (issues.length) audit[name] = issues;
    }
    // A reviewable audit of presentation-only adaptations; the color source
    // fix is separately enforced by appearance-tools.test.ts.
    expect(audit).toMatchSnapshot();
  });
});
