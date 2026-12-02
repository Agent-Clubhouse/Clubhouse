/** Permission rules on the existing reviewed host-operation engine. */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { isPermissionRules } from '../../shared/permission-rules';
import { captureAgentPermissions } from './agent-permissions-source';
import { peekProjectsChecked } from './project-store';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter, type PreparedHostOperation } from './annex-host-operations';
import { AGENT_PERMISSIONS_ERROR_PREFIX as PREFIX, isAgentPermissionsChange, isAgentPermissionsTarget, isAgentPermissionsView, permissionsMessageFits,
  type AgentPermissionsTarget, type AgentPermissionsChange, type AgentPermissionsView, type AgentPermissionsSummary, type AgentPermissionsResult } from '../../shared/remote-agent-permissions';

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
function safeFailure(error: unknown): never {
  if (error instanceof HostOperationError) throw error;
  const code = error instanceof Error && /^agent_permissions_[a-z_]{1,80}$/.test(error.message) ? error.message.slice(PREFIX.length + 1) : 'unavailable';
  return reject(code);
}
const defaults = { projects: () => peekProjectsChecked({ strict: true }), capture: captureAgentPermissions };
export type AgentPermissionsHostDeps = typeof defaults;
type Capture = (target: AgentPermissionsTarget, current: () => void) => ReturnType<typeof captureAgentPermissions>;
interface Slot { owner: string; assertion?: () => void }
interface Request extends AgentPermissionsChange { slot: Slot }
const ownerSlot = Symbol('permissions-review-owner');
const noLease = async () => {};

/** Only target/content/revision survive the review, never its ended request or registration lease. */
function applyPermissions(capture: Capture, target: AgentPermissionsTarget, content: string, expected: string): PreparedHostOperation<AgentPermissionsTarget, AgentPermissionsSummary, AgentPermissionsResult>['apply'] {
  return async fence => {
    let source: Awaited<ReturnType<Capture>> | undefined;
    try {
      source = await capture(target, fence);
      if (source.revision !== expected) return reject('stale');
      source.validate(content);
      return await source.replace(content, fence);
    } catch (error) {
      if (error instanceof HostOperationError) throw error;
      return { applied: false, error: `${PREFIX}_not_applied` };
    } finally { await source?.close().catch(() => {}); /* telemetry-exempt: cleanup cannot reinterpret a file outcome or expose native permission errors */ }
  };
}

export function createAnnexAgentPermissions(overrides: Partial<AgentPermissionsHostDeps> = {}) {
  const deps = { ...defaults, ...overrides }, key = randomBytes(32);
  const seal = (owner: string, revision: string) => createHmac('sha256', key).update(JSON.stringify([owner, revision])).digest('hex');
  const matches = (owner: string, revision: string, proof: string) => timingSafeEqual(Buffer.from(seal(owner, revision), 'hex'), Buffer.from(proof, 'hex'));
  async function capture(target: AgentPermissionsTarget, current: () => void) {
    current(); if (!isAgentPermissionsTarget(target)) return reject('invalid');
    let source: Awaited<ReturnType<typeof captureAgentPermissions>> | undefined;
    try {
      const registry = await deps.projects(); current(); const projects = registry.projects.filter(project => project.id === target.projectId);
      if (!registry.readable || projects.length !== 1) return reject('target_unavailable');
      source = await deps.capture(projects[0].path, target.agentId, current); current(); source.current();
      if (source.projectId !== target.projectId) return reject('target_unavailable'); return source;
    } catch (error) { await source?.close(); return safeFailure(error); }
  }
  async function read(target: AgentPermissionsTarget, owner: string, current: () => void) {
    if (!owner) return reject('authorization_revoked');
    const source = await capture(target, current);
    try {
      const data: AgentPermissionsView = { version: 1, target: structuredClone(target), revision: seal(owner, source.revision), content: source.content,
        provider: source.provider, relative: source.relative, scope: source.scope, missing: source.missing, editable: source.editable,
        ...(!source.editable && { reason: 'unsupported' as const }) };
      if (!permissionsMessageFits(data)) return reject('too_large');
      if (!isAgentPermissionsView(data, target)) return reject('unavailable');
      current(); source.publicationCurrent(); return { data, assertRecoveryCurrent: source.publicationCurrent };
    } catch (error) { return safeFailure(error); }
    finally { await source.close(); }
  }
  const adapter: HostOperationAdapter<Request, AgentPermissionsTarget, AgentPermissionsSummary, AgentPermissionsResult> = {
    parse(raw) {
      const box = raw as { raw?: unknown; [ownerSlot]?: Slot } | null;
      if (!box?.[ownerSlot]?.owner) return reject('invalid');
      const candidate = box.raw as Partial<AgentPermissionsChange> | null;
      if (candidate && !permissionsMessageFits({ revision: candidate.revision, content: candidate.content })) return reject('too_large');
      if (!isAgentPermissionsChange(box.raw)) return reject('invalid');
      try { if (!isPermissionRules(JSON.parse(box.raw.content))) return reject('invalid_rules'); } catch { return reject('invalid_rules'); }
      return { ...structuredClone(box.raw), slot: box[ownerSlot]! };
    },
    async prepare(request, current) {
      const source = await capture(request.target, current);
      try {
        if (!matches(request.slot.owner, source.revision, request.revision)) return reject('stale');
        source.validate(request.content);
        const summary: AgentPermissionsSummary = { provider: source.provider, relative: source.relative, scope: source.scope, missing: source.missing,
          content: request.content };
        // Account for the real admission envelope before an intent or any native write is published.
        if (!permissionsMessageFits({ operation: '0'.repeat(36), admission: '0'.repeat(64), summary })) return reject('too_large');
        current(); source.publicationCurrent(); request.slot.assertion = source.publicationCurrent;
        return { subject: structuredClone(request.target), summary, close: noLease, apply: applyPermissions(capture, structuredClone(request.target), request.content, source.revision) };
      } catch (error) { return safeFailure(error); }
      finally { await source.close(); }
    },
  };
  const engine = new AnnexHostOperations(PREFIX, adapter);
  return { read, operations: {
    async admit(owner: string, raw: unknown, current: () => void) {
      const slot: Slot = { owner }, data = await engine.admit(owner, { raw, [ownerSlot]: slot }, current);
      if (!slot.assertion) return reject('authorization_revoked'); current(); slot.assertion(); return { data, assertRecoveryCurrent: slot.assertion };
    },
    submit: (owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void) => engine.submit(owner, raw, current, track),
    status: (owner: string, operation: string, current: () => void) => engine.status(owner, operation, current),
    close: () => engine.close(),
  } };
}
