import { deriveOperationRouteRows } from './annex-operation-binding';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ANNEX_CONTRACT_MIN_VERSION, ANNEX_CONTRACT_RANGE, ANNEX_CONTRACT_VERSION,
  ANNEX_OPERATION_DEFINITIONS, ANNEX_OPERATION_SCHEMAS, annexOperationPathPattern,
  buildAnnexOperationsSchema, negotiateAnnexContractVersion, parseAnnexContractRange,
  validateAnnexOperationDefinitions, type AnnexOperationDefinition, type AnnexSchemaValue,
} from './annex-operations-contract';

describe('paired-computer operation catalog (#5475)', () => {
  it('has unique IDs/routes, valid templates, resolvable refs, refusal statuses and byte caps', () => {
    expect(validateAnnexOperationDefinitions(ANNEX_OPERATION_DEFINITIONS)).toEqual([]);
    expect(new Set(ANNEX_OPERATION_DEFINITIONS.map(def => def.id)).size).toBe(ANNEX_OPERATION_DEFINITIONS.length);
    expect(new Set(ANNEX_OPERATION_DEFINITIONS.map(def => `${def.method} ${def.path}`)).size).toBe(ANNEX_OPERATION_DEFINITIONS.length);
    expect(ANNEX_OPERATION_DEFINITIONS.some(def => def.phoneUses)).toBe(true);
    for (const family of ['sound-pack-imports', 'host-availability']) {
      const members = ANNEX_OPERATION_DEFINITIONS.filter(def => def.family === family);
      expect(members.length).toBeGreaterThan(0);
      expect(members.every(def => !def.phoneUses)).toBe(true);
    }
    for (const def of ANNEX_OPERATION_DEFINITIONS) {
      expect(['GET', 'POST', 'PATCH', 'DELETE']).toContain(def.method);
      expect(annexOperationPathPattern(def.path).test(def.path.replace(/\{[^}]+\}/g, 'operation-id'))).toBe(true);
      for (const refusal of def.refusals) expect(refusal.status >= 400 && refusal.status <= 599 && Number.isInteger(refusal.status)).toBe(true);
      for (const limit of def.sizeLimits) expect(Number.isSafeInteger(limit.bytes) && limit.bytes >= 0).toBe(true);
    }
  });

  it('rejects invalid declarations, including nested refs inside $defs', () => {
    const first = ANNEX_OPERATION_DEFINITIONS[0];
    expect(validateAnnexOperationDefinitions([first, first])).toEqual(expect.arrayContaining([
      `Duplicate or empty id: ${first.id}`, `Duplicate route: ${first.method} ${first.path}`,
    ]));
    const invalid: Partial<AnnexOperationDefinition>[] = [
      { method: 'PUT' as never }, { path: '/bad/{id}/prefix{id}' },
      { path: '/bad/{id}/{id}' }, { path: '//bad' }, { path: '/bad?query=1' }, { path: '/bad\n' },
      { sinceContractVersion: 0 }, { sinceContractVersion: 2 }, { family: '' },
      { sizeLimits: [{ scope: 'request-body', bytes: -1 }] },
      { sizeLimits: [{ scope: 'request-body', bytes: 1.5 }] },
      { sizeLimits: [{ scope: 'request-body', bytes: Infinity }] },
      { refusals: [{ status: 399, code: 'invalid' }] },
      { refusals: [{ status: 600, code: 'invalid' }] },
      { refusals: [{ status: 400.5, code: 'invalid' }] },
      { binding: { ipcChannel: '', preloadMethod: 'method', clientFallbackError: 'unconfirmed', clientRefusals: {} } },
      { request: { $ref: '#/$defs/missing' } }, { request: { $ref: '' } },
      { response: { status: 200, body: { $ref: 'https://elsewhere/schema' } } },
    ];
    for (const change of invalid) expect(validateAnnexOperationDefinitions([{ ...first, ...change }])).not.toEqual([]);
    expect(validateAnnexOperationDefinitions([], { Bad: { items: { anyOf: [{ additionalProperties: { $ref: '#/$defs/missing' } }] } } })).toEqual(['Unresolved ref: #/$defs/missing']);
    expect(validateAnnexOperationDefinitions([{ ...first, sizeLimits: [{ scope: 'request-body', bytes: 0 }] }])).toEqual([]);
    expect(Object.keys(ANNEX_OPERATION_SCHEMAS).length).toBeGreaterThan(0);
  });

  it('derives anchored literal paths and exactly one capture per parameter', () => {
    const pattern = annexOperationPathPattern('/api/v1/resource.ext/{operation}');
    expect(pattern.exec('/api/v1/resource.ext/op-1')?.slice(1)).toEqual(['op-1']);
    for (const path of ['/api/v1/resourceXext/op-1', '/api/v1/resource.ext/a/b', '/api/v1/resource.ext/', '/api/v1/resource.ext/a?x=1']) expect(pattern.test(path)).toBe(false);
  });

  it('matches every real server route without loading Electron or changing handlers', () => {
    // eslint-disable-next-line clubhouse-tests/no-production-source-read -- #5475 explicitly requires this read-only route catalog drift check against the real server table.
    const source = readFileSync('src/main/services/annex-server.ts', 'utf8');
    const routes = [...source.matchAll(/\{ method: '(GET|POST|PATCH|DELETE)', pattern: \/(.+)\/, handler:/g)]
      .map(match => ({ method: match[1], pattern: new RegExp(match[2]) }));
    // Resolve only explicit family spreads from the real table, using the same derivation as production.
    for (const match of source.matchAll(/\.\.\.deriveOperationRouteRows\('([^']+)', ([A-Za-z]\w*)\)/g)) {
      expect(source).toContain(`async function ${match[2]}(`);
      routes.push(...deriveOperationRouteRows(match[1], async () => {}));
    }
    // RegExp.source may escape slashes that the equivalent literal leaves inside a character class.
    const normalize = (pattern: RegExp) => pattern.source.replace(/\\\//g, '/');
    for (const def of ANNEX_OPERATION_DEFINITIONS) {
      const real = routes.find(route => route.method === def.method && normalize(route.pattern) === normalize(annexOperationPathPattern(def.path)));
      expect(real, `${def.method} ${def.path}`).toBeDefined();
    }
  });

  it('publishes exactly the deterministic, key-sorted schema bytes on every test run', () => {
    const schema = buildAnnexOperationsSchema();
    const bytes = JSON.stringify(schema, null, 2) + '\n';
    expect(bytes).toBe(readFileSync('docs/contracts/annex-operations.schema.json', 'utf-8'));
    expect(JSON.stringify(buildAnnexOperationsSchema(), null, 2) + '\n').toBe(bytes);
    function sorted(value: AnnexSchemaValue): void {
      if (Array.isArray(value)) { value.forEach(sorted); return; }
      if (value !== null && typeof value === 'object') {
        expect(Object.keys(value)).toEqual(Object.keys(value).sort());
        Object.values(value).forEach(sorted);
      }
    }
    sorted(schema);
    expect(schema).toMatchObject({ $schema: 'https://json-schema.org/draft/2020-12/schema', contractVersion: 1, contractRange: { min: 1, max: 1 } });
  });
});

describe('one Annex contract range (#4012)', () => {
  it('starts at contract 1 without changing transport protocol versions', () => {
    expect(ANNEX_CONTRACT_VERSION).toBe(1);
    expect(ANNEX_CONTRACT_MIN_VERSION).toBe(1);
    expect(ANNEX_CONTRACT_RANGE).toEqual({ min: 1, max: 1 });
  });
  it.each([
    [{ min: 1, max: 1 }, { min: 1, max: 1 }, 1],
    [{ min: 1, max: 2 }, { min: 1, max: 1 }, 1],
    [{ min: 1, max: 1 }, { min: 1, max: 2 }, 1],
    [{ min: 2, max: 3 }, { min: 1, max: 2 }, 2],
    [{ min: 1, max: 2 }, { min: 2, max: 3 }, 2],
    [{ min: 1, max: 6 }, { min: 3, max: 8 }, 6],
    [{ min: 1, max: 1 }, { min: 3, max: 3 }, null],
    [{ min: 3, max: 3 }, { min: 1, max: 1 }, null],
  ] as const)('negotiates %j with %j as %s', (local, remote, expected) => {
    expect(negotiateAnnexContractVersion(local, remote)).toBe(expected);
  });
  it('falls back to feature/probe negotiation for a legacy peer', () => {
    expect(negotiateAnnexContractVersion(ANNEX_CONTRACT_RANGE, undefined)).toBeNull();
  });
  it.each([undefined, null, [], '1', {}, { min: 0, max: 1 }, { min: 1.5, max: 2 }, { min: 1, max: 2.5 }, { min: 2, max: 1 }, { min: 1, max: 10001 }, { min: '1', max: 1 }].map(raw => ({ raw })))('rejects invalid range $raw', ({ raw }) => {
    expect(parseAnnexContractRange(raw)).toBeNull();
  });
  it('accepts the full bounded range', () => {
    expect(parseAnnexContractRange({ min: 1, max: 10000 })).toEqual({ min: 1, max: 10000 });
  });
  it.each([
    { min: 1, max: 1, future: true },
    { min: Number.NaN, max: 1 },
    { min: 1, max: Number.POSITIVE_INFINITY },
  ])('rejects extra keys and non-finite bounds %j', raw => {
    expect(parseAnnexContractRange(raw)).toBeNull();
  });
});
