/** Full provider-local MCP definitions on the existing reviewed host-operation engine. */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { parseMcpJson } from '../../shared/mcp-config';
import { validateCodexMcpReplacement } from '../../shared/codex-mcp-edit';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { captureAgentProviderMcpFile, ProviderMcpWriteError } from './agent-provider-mcp-files';
import { peekProjectsChecked } from './project-store';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter, type PreparedHostOperation } from './annex-host-operations';
import { AGENT_PROVIDER_MCP_ERROR_PREFIX as PREFIX, isAgentProviderMcpChange, isAgentProviderMcpTarget, isAgentProviderMcpView, providerMcpMessageFits,
  type AgentProviderMcpTarget, type AgentProviderMcpChange, type AgentProviderMcpView, type AgentProviderMcpSummary, type AgentProviderMcpResult } from '../../shared/remote-agent-provider-mcp';

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
function safeFailure(error: unknown): never {
  if (error instanceof HostOperationError) throw error;
  const code = error instanceof Error && /^agent_provider_mcp_[a-z_]{1,80}$/.test(error.message) ? error.message.slice(PREFIX.length + 1) : 'unavailable';
  return reject(code);
}
const defaults = { projects: () => peekProjectsChecked({ strict: true }), capture: captureAgentProviderMcpFile };
export type AgentProviderMcpHostDeps = typeof defaults;
type Capture = (target: AgentProviderMcpTarget, current: () => void) => ReturnType<typeof captureAgentProviderMcpFile>;
interface Slot { owner: string; assertion?: () => void }
interface Request extends AgentProviderMcpChange { slot: Slot }
const ownerSlot = Symbol('provider-mcp-review-owner');
const noLease = async () => {};

/** Only target/content/revision survive the review, never its ended request or registration lease. */
function applyMcp(capture: Capture, target: AgentProviderMcpTarget, content: string, expected: string): PreparedHostOperation<AgentProviderMcpTarget, AgentProviderMcpSummary, AgentProviderMcpResult>['apply'] {
  return async fence => {
    let source: Awaited<ReturnType<Capture>> | undefined;
    try {
      source = await capture(target, fence);
      if (source.revision !== expected) return reject('stale');
      if (!source.editable) return reject('agent_running');
      const result = await source.replace(content, fence);
      return { applied: true, result };
    } catch (error) {
      if (error instanceof ProviderMcpWriteError) {
        const { directoriesCreated, fileWritten, cleanupFailed } = error;
        return { applied: directoriesCreated === false && fileWritten === false ? false : null, error: error.code,
          result: { saved: false, directoriesCreated, fileWritten, cleanupFailed } };
      }
      if (error instanceof HostOperationError) throw error;
      return { applied: false, error: `${PREFIX}_not_applied` };
    } finally { await source?.close().catch(() => {}); /* telemetry-exempt: cleanup cannot reinterpret a file outcome or expose native MCP errors */ }
  };
}

export function createAnnexAgentProviderMcp(overrides: Partial<AgentProviderMcpHostDeps> = {}) {
  const deps = { ...defaults, ...overrides }, key = randomBytes(32);
  const seal = (owner: string, revision: string) => createHmac('sha256', key).update(JSON.stringify([owner, revision])).digest('hex');
  const matches = (owner: string, revision: string, proof: string) => timingSafeEqual(Buffer.from(seal(owner, revision), 'hex'), Buffer.from(proof, 'hex'));
  async function capture(target: AgentProviderMcpTarget, current: () => void) {
    current(); if (!isAgentProviderMcpTarget(target)) return reject('invalid');
    let source: Awaited<ReturnType<typeof captureAgentProviderMcpFile>> | undefined;
    try {
      const registry = await deps.projects(); current(); const projects = registry.projects.filter(project => project.id === target.projectId);
      if (!registry.readable || projects.length !== 1) return reject('target_unavailable');
      source = await deps.capture(projects[0].path, target.agentId, current); current(); source.current();
      if (source.projectId !== target.projectId) return reject('target_unavailable'); return source;
    } catch (error) { await source?.close(); return safeFailure(error); }
  }
  async function read(target: AgentProviderMcpTarget, owner: string, current: () => void) {
    if (!owner) return reject('authorization_revoked');
    const source = await capture(target, current);
    try {
      const data: AgentProviderMcpView = { version: 1, target: structuredClone(target), revision: seal(owner, source.revision), content: source.content,
        provider: source.provider, relative: source.relative, scope: source.scope, missing: source.missing, ...(source.warning && { warning: source.warning }), editable: source.editable,
        ...(!source.editable && { reason: 'agent_running' as const }) };
      if (!providerMcpMessageFits(data)) return reject('too_large');
      if (!isAgentProviderMcpView(data, target)) return reject('unavailable');
      current(); source.publicationCurrent(); return { data, assertRecoveryCurrent: source.publicationCurrent };
    } catch (error) { return safeFailure(error); }
    finally { await source.close(); }
  }
  const adapter: HostOperationAdapter<Request, AgentProviderMcpTarget, AgentProviderMcpSummary, AgentProviderMcpResult> = {
    parse(raw) {
      const box = raw as { raw?: unknown; [ownerSlot]?: Slot } | null;
      if (!box?.[ownerSlot]?.owner) return reject('invalid');
      const candidate = box.raw as Partial<AgentProviderMcpChange> | null;
      if (candidate && !providerMcpMessageFits({ revision: candidate.revision, content: candidate.content })) return reject('too_large');
      if (!isAgentProviderMcpChange(box.raw)) return reject('invalid');
      return { ...structuredClone(box.raw), slot: box[ownerSlot]! };
    },
    async prepare(request, current) {
      const source = await capture(request.target, current);
      try {
        if (!matches(request.slot.owner, source.revision, request.revision)) return reject('stale');
        if (!source.editable) return reject('agent_running');
        if (providerDescriptor(source.provider)?.providerLocalMcpFile?.format === 'toml') { try { validateCodexMcpReplacement(source.content, request.content); } catch { return reject('invalid_toml'); } }
        else { try { parseMcpJson(request.content); } catch { return reject('invalid_json'); } }
        const summary: AgentProviderMcpSummary = { provider: source.provider, relative: source.relative, scope: source.scope, missing: source.missing,
          ...(source.warning && { warning: source.warning }), content: request.content };
        // Account for the real admission envelope before an intent or any native write is published.
        if (!providerMcpMessageFits({ operation: '0'.repeat(36), admission: '0'.repeat(64), summary })) return reject('too_large');
        current(); source.publicationCurrent(); request.slot.assertion = source.publicationCurrent;
        return { subject: structuredClone(request.target), summary, close: noLease, apply: applyMcp(capture, structuredClone(request.target), request.content, source.revision) };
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
