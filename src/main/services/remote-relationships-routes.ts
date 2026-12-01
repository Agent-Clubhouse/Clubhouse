/** Isolated HTTP operation boundary; annex-server supplies its original authenticated scope. */
import { REMOTE_RELATIONSHIP_CAPABILITY, parseRelationshipAction, parseRelationshipAdmission, parseRelationshipSelection } from '../../shared/remote-relationships';
import { RelationshipError, RemoteRelationships } from './remote-relationships';

export const RELATIONSHIP_REQUEST_MAX_BYTES = 16 * 1024;
export interface RelationshipAuthority {
  /** Main-owned effective pairing/session and host lifetime, never a renderer claim. */
  owner: string;
  current(): void;
}
export interface RelationshipRouteRequest {
  operation: 'capabilities' | 'view' | 'admit' | 'submit' | 'status';
  query?: URLSearchParams;
  id?: string;
  /** The real transport must enforce this bound while receiving, before buffering. */
  readBody(limit: number): Promise<Uint8Array>;
}
export interface RelationshipRouteResponse { status: number; body: unknown; headers: { 'cache-control': 'no-store' } }
const response = (status: number, body: unknown): RelationshipRouteResponse => ({ status, body, headers: { 'cache-control': 'no-store' } });
const invalid = () => new RelationshipError('invalid_relationship_request', 400);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function exactKeys(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.prototype.hasOwnProperty.call(value, key))) throw invalid();
}
function query(request: RelationshipRouteRequest, keys: string[]): Record<string, string> {
  const entries = [...(request.query ?? new URLSearchParams()).entries()];
  if (entries.length !== keys.length || keys.some(key => entries.filter(([name]) => name === key).length !== 1)) throw invalid();
  return Object.fromEntries(entries);
}
async function body(request: RelationshipRouteRequest): Promise<Record<string, unknown>> {
  let bytes: Uint8Array;
  try { bytes = await request.readBody(RELATIONSHIP_REQUEST_MAX_BYTES); }
  catch (error) {
    // telemetry-exempt: normalize the bounded transport reader's public size refusal.
    if ((error as { code?: unknown } | null)?.code === 'too_large') throw new RelationshipError('relationship_request_too_large', 413);
    throw error;
  }
  if (bytes.byteLength > RELATIONSHIP_REQUEST_MAX_BYTES) throw new RelationshipError('relationship_request_too_large', 413);
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(bytes).toString('utf8')); }
  catch { throw invalid(); } // telemetry-exempt: a structured invalid-request response reaches the caller.
  if (!object(parsed)) throw invalid();
  return parsed;
}
function parse<T>(fn: () => T): T {
  try { return fn(); }
  catch { throw invalid(); } // telemetry-exempt: normalize only strict wire parsing, never host diagnostics.
}

/** Capture happens synchronously before any body/registry await and is never refreshed. */
export async function dispatchRelationshipRoute(service: RemoteRelationships, request: RelationshipRouteRequest,
  capture: () => RelationshipAuthority): Promise<RelationshipRouteResponse> {
  let scope: RelationshipAuthority | undefined;
  try {
    scope = capture(); scope.current();
    const { owner } = scope;
    const current = () => scope!.current();
    let value: unknown;
    switch (request.operation) {
      case 'capabilities':
        query(request, []);
        value = { version: 1, feature: REMOTE_RELATIONSHIP_CAPABILITY, epoch: service.epoch };
        break;
      case 'view': {
        const selection = parse(() => parseRelationshipSelection(query(request, ['projectId', 'agentId'])));
        value = await service.read(owner, selection, current);
        break;
      }
      case 'admit': {
        query(request, []);
        const input = await body(request); current(); exactKeys(input, ['selection', 'readToken', 'action']);
        if (typeof input.readToken !== 'string' || !input.readToken || input.readToken.length > 8192) throw invalid();
        const selection = parse(() => parseRelationshipSelection(input.selection));
        const action = parse(() => parseRelationshipAction(input.action));
        value = await service.admit(owner, selection, input.readToken, action, current);
        break;
      }
      case 'submit': {
        query(request, []);
        const input = await body(request); current(); exactKeys(input, ['admission']);
        const admission = parse(() => parseRelationshipAdmission(input.admission));
        value = await service.submit(owner, admission, current);
        break;
      }
      case 'status': {
        const input = query(request, ['version', 'epoch', 'expiresAt', 'token']);
        if (input.version !== '1' || !/^\d+$/.test(input.expiresAt)) throw invalid();
        const admission = parse(() => parseRelationshipAdmission({ ...input, version: 1, id: request.id, expiresAt: Number(input.expiresAt) }));
        value = service.status(owner, admission, current);
        break;
      }
      default: throw invalid();
    }
    current();
    return response(object(value) && value.state === 'pending' ? 202 : 200, value);
  } catch (error) {
    // telemetry-exempt: explicit bounded public state; never return service/OS/private diagnostics.
    if (!scope) return response(403, { error: 'relationship_authorization_revoked' });
    try { scope.current(); }
    catch {
      // telemetry-exempt: retired original authority withholds all results.
      return response(403, { error: 'relationship_authorization_revoked' });
    }
    return error instanceof RelationshipError
      ? response(error.status, { error: error.code })
      : response(503, { error: 'relationship_request_unconfirmed' });
  }
}
