import Ajv from 'ajv';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeGeminiToolSchema } from './gemini-tool-schema';
import * as registry from './tool-registry';
import { registerClubhouseMcpTools } from './tools/register-all';

/**
 * Model Antigravity CLI's strict closed-by-default JSON Schema validator (#4724):
 * any object schema declaring `properties` without an explicit `additionalProperties`
 * rejects unknown keys. Also strip OpenAPI `nullable` so strict Draft-07 Ajv compiles.
 */
function toStrictAntigravityValidatorSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === 'nullable') continue;
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      out.properties = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, child]) => [k, toStrictAntigravityValidatorSchema(child)]),
      );
    } else if (key === 'items' && value && typeof value === 'object' && !Array.isArray(value)) {
      out.items = toStrictAntigravityValidatorSchema(value);
    } else {
      out[key] = value;
    }
  }
  if (out.type === 'object' && out.properties && out.additionalProperties === undefined) {
    out.additionalProperties = false;
  }
  return out;
}

function collectPlaceholderPaths(schema: unknown, path = '$'): Array<{ path: string; node: Record<string, unknown> }> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [];
  const rec = schema as Record<string, unknown>;
  const found: Array<{ path: string; node: Record<string, unknown> }> = [];
  const props = rec.properties as Record<string, unknown> | undefined;
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    if (Object.prototype.hasOwnProperty.call(props, '_clubhouse_omit')) {
      found.push({ path, node: rec });
    }
    for (const [key, child] of Object.entries(props)) {
      found.push(...collectPlaceholderPaths(child, `${path}.${key}`));
    }
  }
  if (rec.items && typeof rec.items === 'object' && !Array.isArray(rec.items)) {
    found.push(...collectPlaceholderPaths(rec.items, `${path}.items`));
  }
  return found;
}

/** Independent check of the conservative function_declarations subset we serve. */
function compatibilityIssues(schema: Record<string, unknown>, top = true, path = '$'): string[] {
  const issues: string[] = [];
  const allowed = new Set(['type', 'title', 'description', 'nullable', 'format', 'enum', 'items', 'properties', 'required',
    'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength']);
  for (const key of Object.keys(schema)) {
    if (key === 'additionalProperties' && schema[key] === true) continue;
    if (!allowed.has(key)) issues.push(`${path}.${key}: unsupported keyword`);
  }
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
    expect((output.properties?.rows as { items: Record<string, unknown> }).items.additionalProperties).toBe(true);
    expect((output.properties?.dictionary as Record<string, unknown>).additionalProperties).toBe(true);
    expect(output).not.toHaveProperty('additionalProperties');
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

  it('keeps every free-form object schema open under strict closed-by-default Ajv validation (#4724)', () => {
    const globals = vi.spyOn(registry, 'registerGlobalTool');
    const templates = vi.spyOn(registry, 'registerToolTemplate');
    registerClubhouseMcpTools();

    const byName = new Map<string, Record<string, unknown>>();
    for (const [name, definition] of globals.mock.calls) {
      byName.set(name, definition.inputSchema as unknown as Record<string, unknown>);
    }
    for (const [, name, definition] of templates.mock.calls) {
      if (!byName.has(name)) byName.set(name, definition.inputSchema as unknown as Record<string, unknown>);
    }

    // Every sanitized schema that injects _clubhouse_omit must also declare additionalProperties: true.
    const placeholderTools: string[] = [];
    for (const [name, rawSchema] of byName.entries()) {
      const sanitized = sanitizeGeminiToolSchema(rawSchema);
      const placeholders = collectPlaceholderPaths(sanitized);
      if (placeholders.length > 0) {
        placeholderTools.push(name);
        for (const { path, node } of placeholders) {
          expect(node.additionalProperties, `${name} at ${path} must declare additionalProperties: true`).toBe(true);
        }
      }
      expect(sanitizeGeminiToolSchema(sanitized), `${name}: sanitizer must remain idempotent`).toEqual(sanitized);
    }
    expect(placeholderTools.sort()).toEqual([
      'answer_helper_question',
      'call_wire_tool',
      'configure_remote_mcp_server',
      'create_agent_part',
      'create_managed_agent',
      'offer_handoff',
      'offer_handoff_to_remote_dispatcher',
      'push_agent_template',
      'save_agent_template',
      'set_group_project_member_settings',
      'set_helper_presets',
      'update_agent_part',
    ]);

    // Strict Ajv validation against closed-by-default Antigravity schemas for representative free-form payloads.
    const ajv = new Ajv({ strict: true });
    const payloads: Array<{ tool: string; args: Record<string, unknown> }> = [
      { tool: 'call_wire_tool', args: { target: 'agent-2', tool: 'send_message', arguments: { message: 'x' } } },
      { tool: 'configure_remote_mcp_server', args: { name: 'Tracker', url: 'https://example.com/mcp', wake: { enabled: true, check: { mode: 'tool', tool: 'list_unread', args: { limit: 5 } } } } },
      { tool: 'offer_handoff', args: { to: 'agent-2', task: 'Fix bug', brief: 'Summary', mode: 'branch', manifest: { fileCount: 2, totalBytes: 128, sha256: 'abc' } } },
      { tool: 'offer_handoff_to_remote_dispatcher', args: { machine: 'desktop-1', task: 'Fix bug', brief: 'Summary', mode: 'branch', manifest: { fileCount: 1, totalBytes: 64, sha256: 'def' } } },
      { tool: 'answer_helper_question', args: { requestId: 'req-1', answers: { '1': 'yes', '2': ['a', 'b'] } } },
      { tool: 'set_group_project_member_settings', args: { group_project: 'gp-1', agent: 'agent-1', instructions: { general: 'follow rules' } } },
      { tool: 'set_helper_presets', args: { revision: 'rev-1', cells: [{ provider: 'claude-code', difficulty: 'easy', model: 'sonnet', effort: 'low' }], reset: { provider: 'claude-code' } } },
    ];

    for (const { tool, args } of payloads) {
      const rawSchema = byName.get(tool);
      expect(rawSchema, `missing tool ${tool}`).toBeDefined();
      const sanitized = sanitizeGeminiToolSchema(rawSchema);
      const validate = ajv.compile(toStrictAntigravityValidatorSchema(sanitized));
      expect(validate(args), `${tool}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
  });
});
