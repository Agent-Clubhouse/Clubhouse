/** Native captures and the instructions adapter; route/transport integration is separate. */
import * as path from 'path';
import * as fs from 'fs';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { captureInstructionParents } from '../orchestrators/instruction-file-create';
import { captureAgentInstructionsTarget } from './agent-instructions-target';
import { captureInstructionDisplayWitness } from './instruction-display-witness';
import { withAgentTransition } from './agent-transition';
import { isAgentRunning } from './agent-system';
import { auditChanged, projectAuditTarget } from './settings-audit';
import { isAgentInstructionsText, isAgentInstructionsChange, isAgentInstructionsTarget, isAgentInstructionsView,
  AGENT_INSTRUCTIONS_LIMITS, AGENT_INSTRUCTIONS_ERROR_PREFIX as PREFIX,
  type AgentInstructionsChange, type AgentInstructionsTarget, type AgentInstructionsView, type AgentInstructionsSummary, type AgentInstructionsResult } from '../../shared/remote-agent-instructions';
import { peekProjectsChecked } from './project-store';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter, type PreparedHostOperation } from './annex-host-operations';

const fail = (): never => { throw new Error('agent_instructions_unavailable'); };
/** Separate factory: a publication assertion retains metadata functions, never instruction text. */
function fileCurrent(authorized: () => void, targetCurrent: () => void, sourceCurrent: () => boolean): () => void {
  return () => { authorized(); targetCurrent(); if (!sourceCurrent()) return fail(); };
}

/** Main-only leased source; never serialize/spread this object into a response or retain it in a view cache. */
export async function captureAgentInstructionsFile(projectPath: string, agentId: string, authorized: () => void) {
  authorized();
  const native = await captureAgentInstructionsTarget(projectPath, agentId);
  try {
    authorized(); native.current();
    const file = native.provider.instructionsPathOf!(native.root), relative = path.relative(native.root, file);
    const source = captureInstructionDisplayWitness(native.root, relative);
    const parents = captureInstructionParents(native.root, file);
    const stat = fs.lstatSync(file, { bigint: true });
    // Unlike the local editor, remote instructions never create a missing primary file.
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BigInt(AGENT_INSTRUCTIONS_LIMITS.textBytes)) return fail();
    const content = await native.provider.inspectInstructions!(native.root);
    const current = fileCurrent(authorized, native.current, source.current);
    const publicationCurrent = fileCurrent(authorized, native.publicationCurrent, source.current);
    current(); if (!parents() || !isAgentInstructionsText(content)) return fail();
    // Internal source version, not an authority token. The remote adapter must bind it to its original owner/epoch.
    const revision = createHash('sha256').update(JSON.stringify([native.project, native.agent, native.provider.id, relative, native.scope,
      parents.signature, String(stat.dev), String(stat.ino), String(stat.size), String(stat.mode), String(stat.mtimeNs), String(stat.ctimeNs), content])).digest('hex');
    return { projectId: native.project.id, revision, content, provider: native.provider.id, relative, scope: native.scope,
      editable: !isAgentRunning(agentId), current, publicationCurrent, close: native.close,
      async replace(next: string, beforeReplace: () => void) {
        if (!isAgentInstructionsText(next) || !native.provider.replaceInstructionsIfUnchanged) return fail();
        return withAgentTransition(agentId, async () => {
          const editable = () => { current(); if (isAgentRunning(agentId)) throw new Error('agent_instructions_agent_running'); };
          editable();
          await auditChanged('agent', 'agent.instructions', projectAuditTarget(native.root));
          return native.provider.replaceInstructionsIfUnchanged!(native.root, content, next, {
            prepare: async () => { editable(); },
            check: stage => { editable(); if (stage === 'replace') beforeReplace(); },
          });
        });
      } };
  } catch (error) { await native.close(); throw error; }
}

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const defaults = { projects: () => peekProjectsChecked({ strict: true }), capture: captureAgentInstructionsFile };
export type AgentInstructionsHostDeps = typeof defaults;
/** Main-only carrier. Neither the assertion nor the internal source revision belongs in a DTO. */
export interface GuardedInstructionsAnswer<T> { data: T; assertRecoveryCurrent(): void }
const ownerSlot = Symbol('instruction-review-owner');
interface ReviewSlot { owner: string; assertion?: () => void }
interface ReviewRequest extends AgentInstructionsChange { slot: ReviewSlot }
type Capture = (target: AgentInstructionsTarget, current: () => void) => Promise<Awaited<ReturnType<typeof captureAgentInstructionsFile>>>;
const noLease = async (): Promise<void> => undefined;
/** Separate factory: the retained intent has no reference to the ended review request/publication assertion. */
function instructionApply(capture: Capture, target: AgentInstructionsTarget, content: string, expected: string): PreparedHostOperation<AgentInstructionsTarget, AgentInstructionsSummary, AgentInstructionsResult>['apply'] {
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
export function parseAgentInstructionsChange(raw: unknown): AgentInstructionsChange {
  if (!isAgentInstructionsChange(raw)) return reject('invalid');
  if (Buffer.byteLength(JSON.stringify(raw)) > AGENT_INSTRUCTIONS_LIMITS.encodedBytes) return reject('too_large');
  return structuredClone(raw);
}

/** Uses the existing admission engine; no independent read ledger, replay store or retry loop. */
export function createAnnexAgentInstructions(overrides: Partial<AgentInstructionsHostDeps> = {}) {
  const deps = { ...defaults, ...overrides }, revisionKey = randomBytes(32);
  const seal = (owner: string, revision: string) => createHmac('sha256', revisionKey).update(JSON.stringify([owner, revision])).digest('hex');
  const matches = (owner: string, source: string, proof: string) => timingSafeEqual(Buffer.from(seal(owner, source), 'hex'), Buffer.from(proof, 'hex'));
  async function capture(target: AgentInstructionsTarget, current: () => void) {
    current();
    if (!isAgentInstructionsTarget(target)) return reject('invalid');
    const registry = await deps.projects(); current();
    const projects = registry.projects.filter(project => project.id === target.projectId);
    if (!registry.readable || projects.length !== 1) return reject('target_unavailable');
    const source = await deps.capture(projects[0].path, target.agentId, current);
    try {
      current(); source.current();
      if (source.projectId !== target.projectId) return reject('target_unavailable');
      return source;
    } catch (error) { await source.close(); throw error; }
  }
  async function read(target: AgentInstructionsTarget, owner: string, current: () => void): Promise<GuardedInstructionsAnswer<AgentInstructionsView>> {
    if (!owner) return reject('authorization_revoked');
    const source = await capture(target, current);
    try {
      const data: AgentInstructionsView = { version: 1, target: structuredClone(target), revision: seal(owner, source.revision), content: source.content,
        provider: source.provider, relative: source.relative, scope: source.scope, editable: source.editable,
        ...(!source.editable && { reason: 'agent_running' as const }) };
      if (!isAgentInstructionsView(data, target) || Buffer.byteLength(JSON.stringify(data)) > AGENT_INSTRUCTIONS_LIMITS.encodedBytes) return reject('unavailable');
      current(); source.publicationCurrent();
      return { data, assertRecoveryCurrent: source.publicationCurrent };
    } finally { await source.close(); }
  }
  const adapter: HostOperationAdapter<ReviewRequest, AgentInstructionsTarget, AgentInstructionsSummary, AgentInstructionsResult> = {
    parse(raw) {
      // Only the main-owned wrapper can stamp this symbol; a JSON body cannot supply an owner.
      const box = raw as { raw?: unknown; [ownerSlot]?: ReviewSlot } | null;
      if (!box || !box[ownerSlot]?.owner) return reject('invalid');
      return { ...parseAgentInstructionsChange(box.raw), slot: box[ownerSlot]! };
    },
    async prepare(request, current) {
      const source = await capture(request.target, current);
      try {
        if (!matches(request.slot.owner, source.revision, request.revision)) return reject('stale');
        if (!source.editable) return reject('agent_running');
        const summary: AgentInstructionsSummary = { provider: source.provider, relative: source.relative, scope: source.scope, content: request.content };
        current(); source.publicationCurrent(); request.slot.assertion = source.publicationCurrent;
        return { subject: structuredClone(request.target), summary, close: noLease,
          apply: instructionApply(capture, structuredClone(request.target), request.content, source.revision) };
      } finally { await source.close(); }
    },
  };
  const engine = new AnnexHostOperations(PREFIX, adapter);
  return { read, operations: {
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
