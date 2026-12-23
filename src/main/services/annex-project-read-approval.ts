/** Main-only exact project-read approval; no catalog or result is retained. */
import { randomUUID } from 'crypto';
import { formatAgentAddress } from '../../shared/agent-address';
import type { RemoteGrantInput, RemoteGrantOutcome } from './remote-grant-approval';

type ApprovalPort = (input: RemoteGrantInput) => Promise<RemoteGrantOutcome>;
export interface ProjectReadApprovalInput {
  machine: string;
  callerId: string;
  operationId: string;
  epoch: { sender: string; receiver: string };
  /** Host-resolved strict-primary row; never a caller-supplied path or target. */
  project: { id: string; path: string; name: string };
  /** Original operation authority, independent of any individual response/socket lifetime. */
  assertAuthorized(): void;
}

/** One registered row and exact original read. It never probes metadata or retries itself. */
export function createProjectReadApproval(input: ProjectReadApprovalInput, authorize: ApprovalPort) {
  input.assertAuthorized();
  const { machine, callerId, operationId, epoch, project } = structuredClone({
    machine: input.machine.toLowerCase(), callerId: input.callerId, operationId: input.operationId,
    epoch: input.epoch, project: input.project,
  });
  const assertAuthorized = input.assertAuthorized;
  const exact: Omit<RemoteGrantInput, 'assertAuthorized' | 'requestId'> = {
    callerAddress: formatAgentAddress({ agentId: callerId, machine }), machine,
    recipient: { agentId: '__app__', projectPath: '__app__' },
    action: 'project.read', target: { kind: 'project', projectPath: project.path }, toolName: 'list_projects',
    args: { operationId, epoch },
    details: 'Read this one registered project for the original catalog operation.',
  };
  let pendingId: string | undefined;
  let consumed = false;
  const refused = (code: 'approval_changed' | 'approval_expired', reason: string): RemoteGrantOutcome => ({ status: 'refused', code, reason });
  return {
    async check(requestId?: string): Promise<RemoteGrantOutcome> {
      assertAuthorized();
      if (consumed) return refused('approval_expired', 'This read approval was already used.');
      if (requestId !== pendingId) return refused('approval_changed', 'Use the original request ID for this exact read.');
      const outcome = await authorize({ ...structuredClone(exact), assertAuthorized, ...(requestId && { requestId }) });
      assertAuthorized();
      if (outcome.status === 'needs_approval') pendingId = outcome.requestId;
      if (outcome.status === 'allow') consumed = true;
      return outcome;
    },
  };
}

export interface ProjectReadFollowUp { operationId: string; requestId: string }
export interface ProjectReadApprovalHandle extends ProjectReadFollowUp { expiresAt: string }
export const validProjectReadFollowUp = (value: unknown): value is ProjectReadFollowUp => {
  const v = value as Partial<ProjectReadFollowUp> | null;
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 2
    && [v.operationId, v.requestId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id));
};
type Scope = Pick<ProjectReadApprovalInput, 'machine' | 'callerId' | 'epoch'>;
export const scopeKey = (v: Scope) => JSON.stringify([v.machine.toLowerCase(), v.callerId, v.epoch.sender, v.epoch.receiver]);
export interface WaitingRead { scope: string; handle: ProjectReadApprovalHandle; current(): void; busy: boolean }

/** Reads waiting for a person's answer, each until it expires. */
export class WaitingReads<Entry extends WaitingRead> {
  protected readonly pending = new Map<string, Entry>();
  private preparing = 0;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly expired: string, private readonly capacity: number) {}
  protected sweep() { for (const [id, entry] of this.pending) if (Date.parse(entry.handle.expiresAt) <= Date.now()) this.pending.delete(id); }
  private schedule() {
    clearTimeout(this.timer); this.timer = undefined;
    const next = Math.min(...[...this.pending.values()].map(entry => Date.parse(entry.handle.expiresAt)));
    if (Number.isFinite(next)) { this.timer = setTimeout(() => { this.sweep(); this.schedule(); }, Math.max(0, next - Date.now()) + 1); this.timer.unref?.(); }
  }
  /** Asks for a read, unless too many wait. It answers the entry to keep, or nothing when no person was asked. */
  protected async ask(run: () => Promise<Entry | undefined>): Promise<ProjectReadApprovalHandle | undefined> {
    this.sweep(); if (this.pending.size + this.preparing >= this.capacity) return;
    this.preparing++;
    try {
      const entry = await run();
      if (!entry) return;
      this.pending.set(entry.handle.operationId, entry);
      this.schedule();
      return { ...entry.handle };
    } finally { this.preparing--; }
  }
  protected async follow(followUp: ProjectReadFollowUp, assertRequestCurrent: () => void, matches: (entry: Entry) => boolean,
    check: (entry: Entry, current: () => void) => Promise<RemoteGrantOutcome>): Promise<{ allowed: boolean; pending?: ProjectReadApprovalHandle; assertCurrent(): void }> {
    this.sweep();
    const entry = this.pending.get(followUp.operationId);
    if (!entry || entry.busy || entry.handle.requestId !== followUp.requestId || !matches(entry)) return { allowed: false, assertCurrent: assertRequestCurrent };
    const current = () => { assertRequestCurrent(); entry.current(); if (Date.parse(entry.handle.expiresAt) <= Date.now()) throw new Error(this.expired); };
    current(); entry.busy = true;
    try {
      const outcome = await check(entry, current);
      if (outcome.status !== 'needs_approval') this.pending.delete(followUp.operationId);
      current();
      return { allowed: outcome.status === 'allow', ...(outcome.status === 'needs_approval' && { pending: { ...entry.handle } }), assertCurrent: current };
    } catch (error) { this.pending.delete(followUp.operationId); throw error; }
    finally { entry.busy = false; this.schedule(); }
  }
}
interface WaitingProjectRead extends WaitingRead { target: { id: string; path: string }; approval: ReturnType<typeof createProjectReadApproval> }

/** Bounded private approval metadata only. Every read still resolves a fresh primary row. */
export class ProjectReadApprovalStore extends WaitingReads<WaitingProjectRead> {
  constructor(private readonly port: ApprovalPort, capacity = 128) { super('project_read_approval_expired', capacity); }
  begin(input: Omit<ProjectReadApprovalInput, 'operationId'>): Promise<ProjectReadApprovalHandle | undefined> {
    return this.ask(async () => {
      input.assertAuthorized();
      const operationId = randomUUID();
      const approval = createProjectReadApproval({ ...input, operationId }, this.port);
      const answer = await approval.check();
      input.assertAuthorized();
      if (answer.status !== 'needs_approval') return undefined;
      return { scope: scopeKey(input), target: { id: input.project.id, path: input.project.path }, approval, current: input.assertAuthorized, busy: false,
        handle: { operationId, requestId: answer.requestId, expiresAt: answer.expiresAt } };
    });
  }
  /** The private target never leaves main or becomes a caller-supplied path. */
  target(scope: Scope, followUp: ProjectReadFollowUp): { id: string; path: string } | undefined {
    this.sweep(); const entry = this.pending.get(followUp.operationId);
    if (!entry || entry.scope !== scopeKey(scope) || entry.handle.requestId !== followUp.requestId) return;
    try { entry.current(); return { ...entry.target }; }
    catch { this.pending.delete(followUp.operationId); return; /* telemetry-exempt: retired operation returns no target. */ }
  }
  resume(scope: Scope, followUp: ProjectReadFollowUp, target: { id: string; path: string }, assertRequestCurrent: () => void) {
    return this.follow(followUp, assertRequestCurrent,
      entry => entry.scope === scopeKey(scope) && target.id === entry.target.id && target.path === entry.target.path,
      entry => entry.approval.check(followUp.requestId));
  }
}
