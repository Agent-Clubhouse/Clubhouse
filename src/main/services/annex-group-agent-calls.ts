/** Main-owned recipient admission for an exact group member lifecycle intent. */
import { canonical } from '../../shared/canonical';
import { formatAgentAddress } from '../../shared/agent-address';
import type { DurableAgentCall } from './annex-delivery-store';
import type { McpToolResult } from './clubhouse-mcp/types';
import { groupProjectRegistry } from './group-project-registry';
import { groupProjectHost } from './group-project-host';
import { callerGrants, groupMemberToolOff } from './clubhouse-mcp/grant-check';
import { getAgentGrantRevision, grantChangesAllByPerson } from './agent-grants-store';
import { agentRegistry } from './agent-registry';
import { projectRegistryMutationState } from './project-store';
import { authorizeRemoteGrant, remoteGrantCallerContext } from './remote-grant-approval';
import { agentInputReadiness, sleepAgent, wakeWiredAgent, findDurableAgentConfig } from './clubhouse-mcp/tools/agent-lifecycle';
import { createGroupWakeRegistrationFence } from './group-wake-registration';
import { AsyncLocalStorage } from 'async_hooks';
import { captureGroupCallRegistration } from './group-call-registration';
import { getAgentRuntime } from './agent-runtime';
import { waitsForAnswer } from './agent-runtime/terminal-input-guard';
import { processIdentity } from './pty-manager';
import { capturePairing } from './pairing-bindings';
import { compactResult } from './clubhouse-mcp/tool-result';

export const GROUP_AGENT_CALL_TOOLS = ['sleep_agent', 'wake_agent', 'compact_agent', 'clear_agent'] as const;
/** Switched on only after the caller/receiver and mixed-version proof is complete. */
export const GROUP_AGENT_CALL_ACTIVATED: boolean = true;
export type GroupCallResult = { kind: 'pending'; requestIds: string[]; expiresAt: string }
  | { kind: 'refused'; code: string } | { kind: 'completed'; result: McpToolResult; refusedBeforeEffect?: true };
export interface GroupCallAdmission {
  current(): void;
  run(assertRequest: () => void, requestIds?: readonly string[]): Promise<GroupCallResult>;
}
export interface GroupCallReceiver {
  /** Called synchronously before any receiver I/O. No role or callback comes from the wire. */
  capture(machine: string, body: DurableAgentCall, assertOperation: () => void): GroupCallAdmission;
}

/** Kept separate from Dispatcher/connection admission; membership never grants a connection. */
export const nativeGroupCallReceiver: GroupCallReceiver = {
  capture(machine, body, assertOperation) {
    const group = body.group!;
    const original = groupProjectRegistry.getSync(group.id);
    const registrationCurrent = captureGroupCallRegistration(group.id);
    // The pairing with the calling computer as it is now: a call admitted under it stops if it ends or is replaced.
    const pairingCurrent = capturePairing(machine);
    const basis = canonical([original?.id, original?.host, original?.scope, original?.createdAt]);
    const address = formatAgentAddress({ agentId: body.from.agentId, machine });
    let policy = canonical(callerGrants(address)), revision = getAgentGrantRevision(address);
    const target = agentRegistry.get(body.to), nonce = target?.nonce;
    const compactRuntime = body.tool === 'compact_agent' || body.tool === 'clear_agent' ? getAgentRuntime(body.to) : undefined;
    let ownsClear = false;
    const compactSession = compactRuntime?.getSessionId?.();
    const compactProcess = compactRuntime?.kind === 'pty' ? processIdentity(body.to) : undefined;
    let expectedTarget = target, ownsRegistration = false, ownsRemoval = false;
    let expectedLocation = canonical([target?.projectPath, target?.cwd]);
    const registration = { ...projectRegistryMutationState() };
    const self = groupProjectHost.selfMachine();
    const approved = new Set<string>();
    const pending = new Map<string, { id: string; expiresAt: string }>();
    let membership: string | undefined;
    const independent = () => {
      assertOperation();
      if (!registrationCurrent() || !pairingCurrent() || !original || original.createdAt !== group.createdAt
        || (original.host?.machine ?? self) !== group.host
        || canonical([original.id, original.host, original.scope, original.createdAt]) !== basis
        || original.scope?.reach !== 'network' || groupProjectHost.selfMachine() !== self
        || canonical(callerGrants(address)) !== policy || getAgentGrantRevision(address) !== revision
        || registration.pending || projectRegistryMutationState().pending
        || projectRegistryMutationState().generation !== registration.generation) throw new Error('group_call_authorization_retired');
    };
    // A person who answers this call's Ask by saving the caller's permissions (Allow always) changes the revision
    // this call was captured under. That one case moves the basis, for this call's own follow-up only. Any other
    // change still retires it. Actions already approved are asked again against the saved permissions, so a
    // person who turned one off cannot be overtaken by an older one-shot approval.
    const acceptPersonGrantChange = () => {
      const now = getAgentGrantRevision(address);
      if (now === revision || !grantChangesAllByPerson(address, revision)) return;
      revision = now; policy = canonical(callerGrants(address)); approved.clear();
    };
    const current = () => {
      independent();
      if (compactRuntime && (getAgentRuntime(body.to) !== compactRuntime || !ownsClear && compactRuntime.getSessionId?.() !== compactSession
        || compactRuntime.kind === 'pty' && (!compactProcess || processIdentity(body.to) !== compactProcess))) throw new Error('group_compact_runtime_retired');
      if (agentRegistry.get(body.to) !== expectedTarget && !(ownsRemoval && agentRegistry.get(body.to) === undefined) || canonical([expectedTarget?.projectPath, expectedTarget?.cwd]) !== expectedLocation
        || !ownsRegistration && target?.nonce !== nonce) throw new Error('group_call_target_retired');
    };
    current();
    return { current, async run(assertRequest, requestIds) {
      let active = true;
      // Preserve authenticated call/audit context, without exporting ownership of the
      // group queue to native notifications and the promises/timers they start.
      const outsideGroupQueue = AsyncLocalStorage.snapshot();
      const check = () => { if (!active) throw new Error('group_call_scope_retired'); current(); assertRequest(); };
      // A terminal takes typed text: one that is starting, stopping or showing a prompt would read it as an answer.
      const takesCommand = () => compactRuntime?.kind !== 'pty' || agentInputReadiness(body.to) === 'running' && !waitsForAnswer(body.to);
      const checkCommand = () => { check(); if (!takesCommand()) throw new Error('group_call_terminal_not_ready'); };
      try {
        if (requestIds && pending.size && canonical([...requestIds].sort()) === canonical([...pending.values()].map(p => p.id).sort())) acceptPersonGrantChange();
        check();
        if (!GROUP_AGENT_CALL_TOOLS.includes(body.tool as typeof GROUP_AGENT_CALL_TOOLS[number])) return { kind: 'refused', code: 'group_tool_unsupported' };
        // Prompt delivery has another native input boundary. It is not enabled by this slice.
        const fields = body.tool === 'sleep_agent' ? ['force'] : body.tool === 'wake_agent' ? ['resume'] : [];
        if (Object.keys(body.args).some(key => !fields.includes(key)) || body.args.force !== undefined && typeof body.args.force !== 'boolean'
          || body.args.resume !== undefined && typeof body.args.resume !== 'boolean') return { kind: 'refused', code: 'invalid_group_args' };
        if (requestIds && canonical([...requestIds].sort()) !== canonical([...pending.values()].map(p => p.id).sort())) return { kind: 'refused', code: 'approval_changed' };
        // Membership is read and the approvals are settled under the group's queue. The native stop or start runs
        // after it is released, so board and membership writes never wait behind an agent exit or start.
        const planned = await groupProjectHost.exclusive(group.id, async (): Promise<GroupCallResult | { ready: { recipientPath: string; recipientCwd: string; caller: string; member: string } }> => {
          check();
          const membershipRecord = await groupProjectHost.getMembership(group.id);
          const saved = canonical(membershipRecord);
          check();
          if (membership !== undefined && membership !== saved) throw new Error('group_call_membership_retired');
          membership = saved;
          const members = await groupProjectHost.resolveMembers(group.id);
          check();
          const caller = groupProjectHost.addressOf(original, address), member = groupProjectHost.addressOf(original, body.to);
          if (members.filter(row => row.address === caller).length !== 1 || members.filter(row => row.address === member).length !== 1) return { kind: 'refused', code: 'not_group_member' };
          if (groupMemberToolOff(membershipRecord, caller, body.tool)) return { kind: 'refused', code: 'group_tool_disabled' };
          const durable = target?.projectPath ? undefined : await findDurableAgentConfig(body.to);
          check();
          const recipientPath = target?.projectPath ?? durable?.projectPath;
          if (!recipientPath) return { kind: 'refused', code: 'group_target_unavailable' };
          const recipientCwd = target?.cwd || durable?.agentConfig.worktreePath || recipientPath;
          // Role is a host-resolved relation. Lead is its own grant, never a role supplied by a peer.
          const requirements = [
            { action: 'group_project.lead' as const, target: { kind: 'group_project' as const, groupProjectId: group.id, groupRole: 'member' as const } },
            { action: body.tool === 'sleep_agent' ? 'agent.sleep' as const : body.tool === 'wake_agent' ? 'agent.wake' as const : 'agent.reset' as const,
              target: { kind: 'agent' as const, agentId: body.to, relations: ['group_member' as const] } },
          ];
          for (const requirement of requirements) {
            if (approved.has(requirement.action)) continue;
            const waiting = pending.get(requirement.action);
            // A continuation without the exact opaque host-issued identities cannot consume an answer.
            if (waiting && !requestIds) continue;
            const toolName = `group_project.${body.tool}`, exactArgs = {
              operation: { id: body.callId, issuedAt: body.groupIssuedAt }, group, target: body.to, args: body.args,
            };
            const result = await authorizeRemoteGrant({ callerAddress: address, machine,
              recipient: { agentId: body.to, projectPath: recipientPath },
              ...requirement, toolName, args: exactArgs, callerContext: remoteGrantCallerContext(address, toolName, exactArgs),
              details: `Run ${body.tool} for the selected member of ${original.name}.`, assertAuthorized: check,
              ...(waiting && { requestId: waiting.id }),
            });
            check();
            if (result.status === 'refused') return { kind: 'refused', code: result.code };
            if (result.status === 'needs_approval') pending.set(requirement.action, { id: result.requestId, expiresAt: result.expiresAt });
            else { approved.add(requirement.action); pending.delete(requirement.action); }
          }
          if (pending.size) return { kind: 'pending', requestIds: [...pending.values()].map(p => p.id), expiresAt: [...pending.values()].map(p => p.expiresAt).sort()[0] };
          check();
          return { ready: { recipientPath, recipientCwd, caller, member } };
        });
        if ('kind' in planned) return planned;
        const { recipientPath, recipientCwd, caller, member } = planned.ready;
        // Same fences, again, just before the effect: the queue is no longer held, so a write may have landed since the read.
        check();
        const recheckedRecord = await groupProjectHost.getMembership(group.id);
        check();
        if (canonical(recheckedRecord) !== membership) throw new Error('group_call_membership_retired');
        const rechecked = await groupProjectHost.resolveMembers(group.id);
        check();
        // The two reads above are not one snapshot. Disagreeing with the read under the queue may be a write in progress, so the call retires and can be retried.
        if (rechecked.filter(row => row.address === caller).length !== 1 || rechecked.filter(row => row.address === member).length !== 1
          || groupMemberToolOff(recheckedRecord, caller, body.tool)) throw new Error('group_call_membership_retired');
        const groupWakeRegistration = body.tool === 'wake_agent' ? createGroupWakeRegistrationFence(next => {
          check();
          if (next.projectPath !== recipientPath || next.cwd !== recipientCwd) throw new Error('group_call_target_moved');
        }, record => {
          if (!active) throw new Error('group_call_scope_retired'); independent(); assertRequest();
          if (agentRegistry.get(body.to) !== record || record.projectPath !== recipientPath) throw new Error('group_call_registration_changed');
          // The capability is called synchronously by spawnAgent for this call's own registration.
          expectedTarget = record; expectedLocation = canonical([record.projectPath, record.cwd]); ownsRegistration = true;
        }) : undefined;
        if (body.tool === 'clear_agent') {
          if (ownsClear) throw new Error('group_clear_already_attempted');
          if (!compactRuntime || compactRuntime.kind === 'chat' && !compactSession || !compactRuntime.isRunning() || !takesCommand()) return { kind: 'refused', code: 'group_clear_unavailable' };
          check();
          // The runtime owns this one session transition and fences its own mutations.
          // Runtime/process, caller, target, grant and request identity remain pinned.
          ownsClear = true;
          await outsideGroupQueue(() => compactRuntime.clearContext(checkCommand));
          check();
          return { kind: 'completed', result: compactResult({ agentId: body.to, action: 'clear', status: 'submitted', providerCompletion: 'unconfirmed' }) };
        }
        if (body.tool === 'compact_agent') {
          if (!compactRuntime || compactRuntime.kind === 'chat' && !compactSession || !compactRuntime.isRunning() || !takesCommand()) return { kind: 'refused', code: 'group_compact_unavailable' };
          await outsideGroupQueue(() => compactRuntime.compact(checkCommand));
          check();
          return { kind: 'completed', result: compactResult({ agentId: body.to, action: 'compact', status: 'submitted', providerCompletion: 'unconfirmed' }) };
        }
        const result = await outsideGroupQueue(() => body.tool === 'sleep_agent'
          ? sleepAgent({ callerId: address, targetId: body.to, targetName: body.to, force: body.args.force === true, assertAuthorized: check })
          : wakeWiredAgent({ callerId: address, targetId: body.to, targetName: body.to, resume: body.args.resume === true,
            groupWakeRegistration,
            admission: () => { try { check(); return true; } catch { return false; /* telemetry-exempt: a revoked authorization is a refused admission */ } } }));
        let nativeStatus: unknown, nativeReason: unknown;
        try {
          const known = JSON.parse((result.content[0] as { text: string }).text);
          nativeStatus = known.status; nativeReason = known.reason;
        } catch { /* telemetry-exempt: native text never enters error diagnostics or a refusal response. */ }
        if (body.tool === 'sleep_agent' && !result.isError && (nativeStatus === 'sleeping' || nativeStatus === 'already_sleeping')) {
          // Only this completed sleep may own the absence of its original registration.
          // A different record is still rejected by current(), including a replacement after sleep.
          ownsRemoval = agentRegistry.get(body.to) === undefined;
        }
        current(); assertRequest();
        if (result.isError) {
          const beforeEffect = body.tool === 'sleep_agent' && nativeStatus === 'refused' && (nativeReason === 'mid_turn' || nativeReason === 'turn_state_unknown');
          const code = beforeEffect ? `group_sleep_${nativeReason}` : 'group_native_failed';
          return { kind: 'completed', result: compactResult({ status: beforeEffect ? 'refused' : 'unknown', code }, true), ...(beforeEffect && { refusedBeforeEffect: true as const }) };
        }
        return { kind: 'completed', result };
      } finally { active = false; }
    } };
  },
};
