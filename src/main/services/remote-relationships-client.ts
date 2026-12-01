import { REMOTE_RELATIONSHIP_CAPABILITY, parseRelationshipAction, parseRelationshipAdmission, parseRelationshipSelection,
  type RelationshipAction, type RelationshipAdmission, type RelationshipOutcome, type RelationshipSelection, type RelationshipView } from '../../shared/remote-relationships';

interface Response { status: number; body: Uint8Array }
export interface RelationshipClientTransport {
  /** Captured from the original pinned host/connection before any await. */
  current(): boolean;
  request(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<Response>;
}
export class RemoteRelationshipClient {
  constructor(private readonly io: RelationshipClientTransport) {}
  private current() { if (!this.io.current()) throw new Error('relationship_host_changed'); }
  private async request(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<unknown> {
    this.current();
    const response = await this.io.request(method, path, body);
    this.current();
    if (response.status !== 200 && response.status !== 202) throw new Error(response.status === 404 ? 'relationships_not_supported_or_outcome_unknown'
      : response.status === 401 || response.status === 403 ? 'relationship_authorization_revoked' : 'relationship_host_refused');
    try { return JSON.parse(Buffer.from(response.body).toString('utf8')); }
    catch { throw new Error('relationship_response_unconfirmed'); }
  }
  private async capabilities(): Promise<{ epoch: string }> {
    const value = await this.request('GET', '/api/v1/relationships/capabilities') as { version?: unknown; feature?: unknown; epoch?: unknown } | null;
    if (value?.version !== 1 || value.feature !== REMOTE_RELATIONSHIP_CAPABILITY || typeof value.epoch !== 'string') throw new Error('relationships_not_supported');
    return { epoch: value.epoch };
  }
  async read(raw: RelationshipSelection): Promise<RelationshipView> {
    const selection = parseRelationshipSelection(raw);
    const capability = await this.capabilities(); this.current();
    const query = new URLSearchParams({ projectId: selection.projectId, agentId: selection.agentId });
    const view = await this.request('GET', `/api/v1/relationships/view?${query}`) as RelationshipView | null;
    if (view?.version !== 1 || view.epoch !== capability.epoch || typeof view.revision !== 'string' || typeof view.readToken !== 'string'
      || view.selection?.agentId !== selection.agentId || view.selection.projectId !== selection.projectId || !Array.isArray(view.directions) || !Array.isArray(view.candidates)) throw new Error('relationship_response_unconfirmed');
    return view;
  }
  async admit(raw: RelationshipSelection, readToken: string, rawAction: RelationshipAction): Promise<RelationshipAdmission> {
    const selection = parseRelationshipSelection(raw), action = parseRelationshipAction(rawAction);
    if (typeof readToken !== 'string' || !readToken || readToken.length > 8192) throw new Error('invalid_relationship_read');
    const capability = await this.capabilities(); this.current();
    const admission = parseRelationshipAdmission(await this.request('POST', '/api/v1/relationships/admission', { selection, readToken, action }));
    if (admission.epoch !== capability.epoch) throw new Error('relationship_host_changed');
    return admission;
  }
  async submit(raw: RelationshipAdmission): Promise<RelationshipOutcome> {
    const admission = parseRelationshipAdmission(raw);
    const capability = await this.capabilities(); this.current();
    if (capability.epoch !== admission.epoch) throw new Error('relationship_host_changed');
    return this.outcome(await this.request('POST', '/api/v1/relationships/operations', { admission }));
  }
  async status(raw: RelationshipAdmission): Promise<RelationshipOutcome> {
    const admission = parseRelationshipAdmission(raw);
    const query = new URLSearchParams({ version: '1', epoch: admission.epoch, expiresAt: String(admission.expiresAt), token: admission.token });
    return this.outcome(await this.request('GET', `/api/v1/relationships/operations/${encodeURIComponent(admission.id)}?${query}`));
  }
  private outcome(value: unknown): RelationshipOutcome {
    const result = value as RelationshipOutcome | null;
    if (!result || !['pending', 'completed', 'refused', 'unknown'].includes(result.state)
      || result.state === 'completed' && typeof result.changed !== 'boolean'
      || result.state === 'refused' && (typeof result.code !== 'string' || result.notDispatched !== true)) throw new Error('relationship_response_unconfirmed');
    return result;
  }
}
