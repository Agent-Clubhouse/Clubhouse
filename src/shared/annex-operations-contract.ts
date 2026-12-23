/** Paired-computer operation catalog (#5475). Describes existing bytes; never authorizes requests.
 * phoneUses records current phone consumption, not whether a principal is authorized.
 * Sources: annex-server.ts handlers/route table, annex-authorizer.ts,
 * and shared/host-availability.ts.
 */
export const ANNEX_CONTRACT_VERSION = 1;
/** Retain the previous contract when the current version advances (#4012). */
export const ANNEX_CONTRACT_MIN_VERSION = 1;
export interface AnnexContractRange { min: number; max: number }
export const ANNEX_CONTRACT_RANGE: Readonly<AnnexContractRange> = {
  min: ANNEX_CONTRACT_MIN_VERSION, max: ANNEX_CONTRACT_VERSION,
};

export function parseAnnexContractRange(raw: unknown): AnnexContractRange | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.prototype.hasOwnProperty.call(value, 'min')
    || !Object.prototype.hasOwnProperty.call(value, 'max')) return null;
  if (!Number.isInteger(value.min) || !Number.isInteger(value.max)
    || (value.min as number) < 1 || (value.max as number) < (value.min as number) || (value.max as number) > 10000) return null;
  return { min: value.min as number, max: value.max as number };
}

/** Highest shared version. Missing remote range is legacy: keep feature/probe negotiation. */
export function negotiateAnnexContractVersion(local: AnnexContractRange, remote?: AnnexContractRange): number | null {
  if (!remote) return null;
  const a = parseAnnexContractRange(local), b = parseAnnexContractRange(remote);
  return a && b && Math.max(a.min, b.min) <= Math.min(a.max, b.max) ? Math.min(a.max, b.max) : null;
}

export type AnnexSchemaValue = null | boolean | number | string | AnnexSchemaValue[] | { [key: string]: AnnexSchemaValue };
/** JSON Schema Draft 2020-12 subset; refs always use the standard $ref keyword. */
export interface AnnexOperationSchema {
  $ref?: string;
  type?: string | string[];
  const?: AnnexSchemaValue;
  enum?: AnnexSchemaValue[];
  properties?: Record<string, AnnexOperationSchema>;
  required?: string[];
  additionalProperties?: boolean | AnnexOperationSchema;
  items?: AnnexOperationSchema;
  anyOf?: AnnexOperationSchema[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  description?: string;
}
export interface AnnexOperationAuthRequirement {
  direct: 'paired-pinned-controller';
  reverse: 'active-desktop-network-member';
  revalidate: boolean;
}
export interface AnnexOperationRefusal { status: number; code: string }
/** No entry means no route-specific byte cap, rather than an invented zero/unlimited wire field. */
export interface AnnexOperationSizeLimit { scope: 'request-body' | 'file' | 'total' | 'staged'; bytes: number }
/** Optional desktop bindings; transport refusals preserve the existing client projection. */
export interface AnnexOperationBinding {
  ipcChannel: string;
  preloadMethod: string;
  clientRefusals: Record<string, string>;
  clientFallbackError: string;
}
export interface AnnexOperationDefinition {
  id: string;
  family: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  sinceContractVersion: number;
  phoneUses: boolean;
  auth: AnnexOperationAuthRequirement;
  binding?: AnnexOperationBinding;
  request?: AnnexOperationSchema;
  response: { status: number; body: AnnexOperationSchema };
  refusals: AnnexOperationRefusal[];
  sizeLimits: AnnexOperationSizeLimit[];
}

/** One placeholder per whole segment, matching the existing route-table capture. */
export function annexOperationPathPattern(path: string): RegExp {
  if (/[\s?#\\]/.test(path) || !/^\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z][A-Za-z0-9]*\})(?:\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z][A-Za-z0-9]*\}))*$/.test(path)) {
    throw new Error(`Invalid operation path template: ${path}`);
  }
  const names = path.match(/\{[^}]+\}/g) ?? [];
  if (new Set(names).size !== names.length) throw new Error(`Repeated path parameter: ${path}`);
  const pattern = path.split('/').map(segment => segment.startsWith('{') ? '([^/?]+)' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
  return new RegExp(`^${pattern}$`);
}

// Built from plain values in this file alone, which keeps generation dependency-free and reproducible.
const STRING: AnnexOperationSchema = { type: 'string' };
const BOOLEAN: AnnexOperationSchema = { type: 'boolean' };
const BOOLEAN_OR_NULL: AnnexOperationSchema = { type: ['boolean', 'null'] };
const REVISION: AnnexOperationSchema = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const ref = (name: string): AnnexOperationSchema => ({ $ref: `#/$defs/${name}` });

/** An open object: readers ignore fields it doesn't name. Every named field is required unless `required` says otherwise. */
function objectSchema(properties: Record<string, AnnexOperationSchema>, required = Object.keys(properties)): AnnexOperationSchema {
  return { type: 'object', properties, required, additionalProperties: true };
}

export const ANNEX_OPERATION_SCHEMAS: Record<string, AnnexOperationSchema> = {
  AnnexClientInfo: objectSchema({
    app: STRING,
    version: STRING,
    build: STRING,
    platform: STRING,
    protocol: { type: 'integer', minimum: 1, maximum: 1000 },
  }, []),
  Status: objectSchema({
    version: { const: '1' },
    deviceName: STRING,
    agentCount: { type: 'integer' },
    orchestratorCount: { type: 'integer' },
  }),
  MobileCapabilities: {
    ...objectSchema({
      client: ref('AnnexClientInfo'),
      version: { const: 1 },
      epoch: STRING,
      controlAuth: { const: 'mtls-pinned-client' },
      controlAvailable: BOOLEAN,
      commands: { type: 'array', items: STRING },
    }),
    description: 'Stable bootstrap fields from handleMobileCapabilitiesRoute. Additional feature-specific capability objects retain their existing independent versions and are intentionally open.',
  },
  HostAvailability: objectSchema({
    version: { const: 1 },
    revision: REVISION,
    platform: { enum: ['darwin', 'win32', 'linux', 'unsupported'] },
    keepAwake: objectSchema({ supported: BOOLEAN, requested: BOOLEAN, active: BOOLEAN_OR_NULL }),
    startAtLogin: objectSchema({
      supported: BOOLEAN,
      openAtLogin: BOOLEAN_OR_NULL,
      effective: BOOLEAN_OR_NULL,
      status: { enum: ['enabled', 'disabled', 'requires-approval', 'not-found', 'unknown', 'unavailable', 'unsupported'] },
    }),
  }),
  HostAvailabilityChange: {
    ...objectSchema({
      version: { const: 1 },
      expectedRevision: REVISION,
      key: { enum: ['keepAwake', 'startAtLogin'] },
      value: BOOLEAN,
    }),
    additionalProperties: false,
  },
  HostAvailabilityResult: objectSchema({
    outcome: { enum: ['applied', 'unchanged', 'unconfirmed'] },
    availability: ref('HostAvailability'),
    reason: { enum: ['os-approval-required', 'os-state-unconfirmed', 'os-change-unconfirmed'] },
  }, ['outcome', 'availability']),
};

const refusal = (status: number, code: string): AnnexOperationRefusal => ({ status, code });
const controllerAuth = (revalidate: boolean): AnnexOperationAuthRequirement => (
  { direct: 'paired-pinned-controller', reverse: 'active-desktop-network-member', revalidate }
);
/** What any route for a paired controller may answer, after `unauthorized` where the route sends that. */
const CONTROLLER_REFUSALS = [
  refusal(401, 'peer_not_paired'),
  refusal(401, 'needs_pairing'),
  refusal(403, 'peer_role_not_allowed'),
  refusal(500, 'internal_error'),
];
const HOST_AVAILABILITY = {
  family: 'host-availability',
  path: '/api/v1/app/availability',
  sinceContractVersion: 1,
  phoneUses: false,
  auth: controllerAuth(true),
};
const hostAvailabilityBinding = (preloadMethod: string): AnnexOperationBinding => ({
  ipcChannel: 'annex-client:host-availability',
  preloadMethod,
  clientRefusals: { 404: 'availability_not_supported', 409: 'availability_changed' },
  clientFallbackError: 'availability_unconfirmed',
});

export const ANNEX_OPERATION_DEFINITIONS: readonly AnnexOperationDefinition[] = [
  {
    id: 'status.read',
    family: 'status',
    method: 'GET',
    path: '/api/v1/status',
    sinceContractVersion: 1,
    phoneUses: true,
    auth: controllerAuth(false),
    response: { status: 200, body: ref('Status') },
    refusals: [refusal(401, 'unauthorized'), ...CONTROLLER_REFUSALS],
    sizeLimits: [],
  },
  {
    id: 'mobile.capabilities.read',
    family: 'mobile',
    method: 'GET',
    path: '/api/v1/mobile/capabilities',
    sinceContractVersion: 1,
    phoneUses: true,
    auth: controllerAuth(false),
    response: { status: 200, body: ref('MobileCapabilities') },
    refusals: [...CONTROLLER_REFUSALS, refusal(403, 'client_certificate_required')],
    sizeLimits: [],
  },
  {
    ...HOST_AVAILABILITY,
    id: 'host-availability.read',
    binding: hostAvailabilityBinding('hostAvailability'),
    method: 'GET',
    response: { status: 200, body: ref('HostAvailability') },
    refusals: [
      refusal(401, 'unauthorized'),
      ...CONTROLLER_REFUSALS,
      refusal(403, 'availability_authorization_changed'),
      refusal(500, 'availability_unconfirmed'),
    ],
    sizeLimits: [],
  },
  {
    ...HOST_AVAILABILITY,
    id: 'host-availability.change',
    binding: hostAvailabilityBinding('changeHostAvailability'),
    method: 'PATCH',
    request: ref('HostAvailabilityChange'),
    response: { status: 200, body: ref('HostAvailabilityResult') },
    refusals: [
      refusal(401, 'unauthorized'),
      ...CONTROLLER_REFUSALS,
      refusal(403, 'availability_authorization_changed'),
      refusal(409, 'availability_changed'),
      refusal(409, 'availability_unreadable'),
      refusal(409, 'availability_outcome_unknown'),
      refusal(422, 'availability_unsupported'),
      refusal(400, 'invalid_availability_change'),
      refusal(500, 'availability_unconfirmed'),
      refusal(400, 'invalid_body'),
      refusal(400, 'invalid_json'),
      refusal(413, 'too_large'),
    ],
    sizeLimits: [{ scope: 'request-body', bytes: 1048576 }],
  },
];

/** Runtime derivation and the published catalog share the same definitions. */
export const ANNEX_OPERATIONS = ANNEX_OPERATION_DEFINITIONS;

/** Return all defects, so a catalog change reports every broken declaration together. */
export function validateAnnexOperationDefinitions(
  defs: readonly AnnexOperationDefinition[],
  schemas: Record<string, AnnexOperationSchema> = ANNEX_OPERATION_SCHEMAS,
): string[] {
  const errors: string[] = [], ids = new Set<string>(), routes = new Set<string>();
  function visit(schema: AnnexOperationSchema): void {
    if (schema.$ref !== undefined && (!schema.$ref.startsWith('#/$defs/') || !Object.prototype.hasOwnProperty.call(schemas, schema.$ref.slice(8)))) errors.push(`Unresolved ref: ${schema.$ref}`);
    for (const value of Object.values(schema.properties ?? {})) visit(value);
    if (schema.items) visit(schema.items);
    if (typeof schema.additionalProperties === 'object') visit(schema.additionalProperties);
    for (const value of schema.anyOf ?? []) visit(value);
  }
  for (const schema of Object.values(schemas)) visit(schema);
  for (const def of defs) {
    if (!def.id || ids.has(def.id)) errors.push(`Duplicate or empty id: ${def.id}`);
    ids.add(def.id);
    const route = `${def.method} ${def.path}`;
    if (routes.has(route)) errors.push(`Duplicate route: ${route}`);
    routes.add(route);
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(def.method)) errors.push(`Invalid method: ${route}`);
    try { annexOperationPathPattern(def.path); } catch { /* telemetry-exempt: return declaration diagnostics to the caller. */ errors.push(`Invalid path: ${def.path}`); }
    if (!def.family || !Number.isInteger(def.sinceContractVersion) || def.sinceContractVersion < 1 || def.sinceContractVersion > ANNEX_CONTRACT_VERSION) errors.push(`Invalid version/family: ${def.id}`);
    for (const limit of def.sizeLimits) if (!Number.isSafeInteger(limit.bytes) || limit.bytes < 0) errors.push(`Invalid size limit: ${def.id}`);
    for (const refusal of def.refusals) if (!Number.isInteger(refusal.status) || refusal.status < 400 || refusal.status > 599) errors.push(`Invalid refusal: ${def.id}`);
    if (def.binding && (!def.binding.ipcChannel || !def.binding.preloadMethod || !def.binding.clientFallbackError
      || Object.keys(def.binding.clientRefusals).some(status => !/^[45][0-9]{2}$/.test(status)))) errors.push(`Invalid binding: ${def.id}`);
    if (def.request) visit(def.request);
    visit(def.response.body);
  }
  return errors;
}

/** Recursively sort object keys; array order is part of the declared contract. */
function canonicalize(value: unknown): AnnexSchemaValue {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, canonicalize(child)]));
  }
  return value as AnnexSchemaValue;
}

/** Serialize with JSON.stringify(buildAnnexOperationsSchema(), null, 2) + '\n'. */
export function buildAnnexOperationsSchema(): AnnexSchemaValue {
  const errors = validateAnnexOperationDefinitions(ANNEX_OPERATION_DEFINITIONS);
  if (errors.length) throw new Error(errors.join('\n'));
  return canonicalize({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    contractVersion: ANNEX_CONTRACT_VERSION,
    contractRange: ANNEX_CONTRACT_RANGE,
    operations: [...ANNEX_OPERATION_DEFINITIONS].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    $defs: ANNEX_OPERATION_SCHEMAS,
  });
}
