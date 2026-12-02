/** Ordinary existing provider skill files over the existing host-operation engine. */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { captureAgentProviderSkillFile, captureAgentProviderSkills } from './agent-provider-skills-files';
import { peekProjectsChecked } from './project-store';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter, type PreparedHostOperation } from './annex-host-operations';
import { isAgentProviderSkillsChange, isAgentProviderSkillsTarget, isAgentProviderSkillsView,
  isAgentProviderSkillsAgent, isAgentProviderSkillsInventory, AGENT_PROVIDER_SKILLS_LIMITS, AGENT_PROVIDER_SKILLS_ERROR_PREFIX as PREFIX,
  type AgentProviderSkillsAgent, type AgentProviderSkillsInventory, type AgentProviderSkillsChange, type AgentProviderSkillsTarget,
  type AgentProviderSkillsView, type AgentProviderSkillsSummary, type AgentProviderSkillsResult } from '../../shared/remote-agent-provider-skills';

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const defaults = { projects: () => peekProjectsChecked({ strict: true }), capture: captureAgentProviderSkillFile, inventory: captureAgentProviderSkills };
export type AgentProviderSkillsHostDeps = typeof defaults;
/** Main-only carrier. Neither the assertion nor the internal source revision belongs in a DTO. */
export interface GuardedProviderSkillsAnswer<T> { data: T; assertRecoveryCurrent(): void }
const ownerSlot = Symbol('provider-skill-review-owner');
interface ReviewSlot { owner: string; assertion?: () => void }
interface ReviewRequest extends AgentProviderSkillsChange { slot: ReviewSlot }
type Capture = (target: AgentProviderSkillsTarget, current: () => void) => Promise<Awaited<ReturnType<typeof captureAgentProviderSkillFile>>>;
const noLease = async (): Promise<void> => undefined;
/** Separate factory: the retained intent has no reference to the ended review request/publication assertion. */
function skillApply(capture: Capture, target: AgentProviderSkillsTarget, content: string, expected: string): PreparedHostOperation<AgentProviderSkillsTarget, AgentProviderSkillsSummary, AgentProviderSkillsResult>['apply'] {
  return async fence => {
    // Reacquire under the actual submit fence and compare the original full
    // target/provider/namespace/file version before any native write.
    let latest: Awaited<ReturnType<Capture>> | undefined, effectStarted = false;
    try {
      latest = await capture(target, fence);
      if (latest.revision !== expected) return reject('stale');
      if (!latest.editable) return reject('agent_running');
      fence();
      const changed = await latest.replace(content, () => { fence(); effectStarted = true; });
      if (!changed) return reject('stale');
      return { applied: true, result: { saved: true as const } };
    } catch (error) {
      if (effectStarted) return { applied: null, error: `${PREFIX}_outcome_unknown` };
      if (error instanceof HostOperationError) throw error;
      // Temporary-file cleanup failure cannot mean the selected primary was replaced.
      return { applied: false, error: `${PREFIX}_not_applied` };
    } finally {
      try { await latest?.close(); } catch {
        // telemetry-exempt: cleanup cannot reinterpret the primary-file outcome or expose private path/error details.
      }
    }
  };
}
export function parseAgentProviderSkillsChange(raw: unknown): AgentProviderSkillsChange {
  if (!isAgentProviderSkillsChange(raw)) return reject('invalid');
  if (Buffer.byteLength(JSON.stringify(raw)) > AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes) return reject('too_large');
  return structuredClone(raw);
}

/** Uses the existing admission engine; no independent read ledger, replay store or retry loop. */
export function createAnnexAgentProviderSkills(overrides: Partial<AgentProviderSkillsHostDeps> = {}) {
  const deps = { ...defaults, ...overrides }, revisionKey = randomBytes(32);
  const seal = (owner: string, revision: string) => createHmac('sha256', revisionKey).update(JSON.stringify([owner, revision])).digest('hex');
  const matches = (owner: string, source: string, proof: string) => timingSafeEqual(Buffer.from(seal(owner, source), 'hex'), Buffer.from(proof, 'hex'));
  async function capture(target: AgentProviderSkillsTarget, current: () => void) {
    current();
    if (!isAgentProviderSkillsTarget(target)) return reject('invalid');
    const registry = await deps.projects(); current();
    const projects = registry.projects.filter(project => project.id === target.projectId);
    if (!registry.readable || projects.length !== 1) return reject('target_unavailable');
    const source = await deps.capture(projects[0].path, target.agentId, target.name, current);
    try {
      current(); source.current();
      if (source.projectId !== target.projectId) return reject('target_unavailable');
      return source;
    } catch (error) { await source.close(); throw error; }
  }
  async function inventory(target: AgentProviderSkillsAgent, owner: string, current: () => void) {
    if (!owner) return reject('authorization_revoked');
    current();
    if (!isAgentProviderSkillsAgent(target)) return reject('invalid');
    const registry = await deps.projects(); current();
    const projects = registry.projects.filter(project => project.id === target.projectId);
    if (!registry.readable || projects.length !== 1) return reject('target_unavailable');
    const source = await deps.inventory(projects[0].path, target.agentId, current);
    try {
      current(); source.current();
      if (source.projectId !== target.projectId) return reject('target_unavailable');
      const data: AgentProviderSkillsInventory = { version: 1, target: structuredClone(target), provider: source.provider,
        relative: source.relative, scope: source.scope, rows: source.rows, total: source.total, omitted: source.omitted };
      if (!isAgentProviderSkillsInventory(data, target) || Buffer.byteLength(JSON.stringify(data)) > AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes) return reject('unavailable');
      return { data, assertRecoveryCurrent: source.current };
    } finally { await source.close(); }
  }
  async function read(target: AgentProviderSkillsTarget, owner: string, current: () => void): Promise<GuardedProviderSkillsAnswer<AgentProviderSkillsView>> {
    if (!owner) return reject('authorization_revoked');
    const source = await capture(target, current);
    try {
      const data: AgentProviderSkillsView = { version: 1, target: structuredClone(target), revision: seal(owner, source.revision), content: source.content,
        provider: source.provider, relative: source.relative, scope: source.scope, editable: source.editable,
        ...(!source.editable && { reason: 'agent_running' as const }) };
      if (!isAgentProviderSkillsView(data, target) || Buffer.byteLength(JSON.stringify(data)) > AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes) return reject('unavailable');
      current(); source.publicationCurrent();
      return { data, assertRecoveryCurrent: source.publicationCurrent };
    } finally { await source.close(); }
  }
  const adapter: HostOperationAdapter<ReviewRequest, AgentProviderSkillsTarget, AgentProviderSkillsSummary, AgentProviderSkillsResult> = {
    parse(raw) {
      // Only the main-owned wrapper can stamp this symbol; a JSON body cannot supply an owner.
      const box = raw as { raw?: unknown; [ownerSlot]?: ReviewSlot } | null;
      if (!box || !box[ownerSlot]?.owner) return reject('invalid');
      return { ...parseAgentProviderSkillsChange(box.raw), slot: box[ownerSlot]! };
    },
    async prepare(request, current) {
      const source = await capture(request.target, current);
      try {
        if (!matches(request.slot.owner, source.revision, request.revision)) return reject('stale');
        if (!source.editable) return reject('agent_running');
        const summary: AgentProviderSkillsSummary = { provider: source.provider, relative: source.relative, scope: source.scope, content: request.content };
        current(); source.publicationCurrent(); request.slot.assertion = source.publicationCurrent;
        return { subject: structuredClone(request.target), summary, close: noLease,
          apply: skillApply(capture, structuredClone(request.target), request.content, source.revision) };
      } finally { await source.close(); }
    },
  };
  const engine = new AnnexHostOperations(PREFIX, adapter);
  return { read, inventory, operations: {
    async admit(owner: string, raw: unknown, current: () => void) {
      const slot: ReviewSlot = { owner };
      const data = await engine.admit(owner, { raw, [ownerSlot]: slot }, current);
      if (!slot.assertion) return reject('authorization_revoked');
      current(); slot.assertion();
      return { data, assertRecoveryCurrent: slot.assertion };
    },
    submit: (owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void) => engine.submit(owner, raw, current, track),
    status: (owner: string, operation: string, current: () => void) => engine.status(owner, operation, current),
    close: () => engine.close(),
  } };
}
