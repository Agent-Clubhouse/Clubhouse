import { HANDOFF_STATES, type HandoffManifestSummary } from '../../../../shared/handoffs';
import { HANDOFF_OFFER_REFUSED_MESSAGE, type HandoffOfferStage } from '../../../../shared/handoff-stage-diagnostics';
import { appLog } from '../../log-service';
import { setHandoffGrantTargetResolver } from '../arg-targets';
import { HANDOFF_ACCEPT_GRANT, HANDOFF_OFFER_GRANT, withHandoffAgreementCall } from '../handoff-permissions';
import { describeCallsForAsk } from '../ask-first';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';

const text = (value: unknown, isError = false): McpToolResult => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(isError && { isError: true }) });
const id = (args: Record<string, unknown>) => typeof args.id === 'string' && /^[0-9a-f-]{36}$/.test(args.id);
const known = (args: Record<string, unknown>, keys: string[]) => Object.keys(args).every((key) => keys.includes(key));
const reason = (args: Record<string, unknown>) => args.reason === undefined || typeof args.reason === 'string' && !!args.reason.trim() && args.reason.length <= 512 && !args.reason.includes('\0');
const READ = { actions: ['agent.read'], target: 'self' } as const;

export function registerHandoffTools(): void {
  setHandoffGrantTargetResolver(async (agentId, args) => (await import('../../handoff-host')).resolveHandoffGrantTarget(agentId, args));
  describeCallsForAsk('offer_handoff', (args) => `Offer work to ${typeof args.to === 'string' ? args.to : 'the receiver'}. They must agree before transfer and automatic apply.`);
  describeCallsForAsk('respond_to_handoff', (args) => args.accept === true ? 'Accept this handoff, including automatic verified transfer and apply into a fresh worktree.' : 'Decline this handoff.');

  registerGlobalTool('check_handoff', {
    description: 'Check your selected worktree files locally before offering a handoff. Returns safe file names, sizes, totals/ceilings and secret findings (path, rule, line only); sends no file bytes. Defaults to tracked changes plus untracked files, excluding node_modules. include.ignored explicitly selects ignored paths. A blocked file must be excluded, corrected, or confirmed non-secret by the person in project settings; agents cannot override secret rules.',
    inputSchema: { type: 'object', properties: {
      include: { type: 'object', properties: { tracked_changes: { type: 'boolean' }, untracked: { type: 'boolean' }, ignored: { type: 'array', items: { type: 'string' }, maxItems: 100 } }, additionalProperties: false },
      exclude: { type: 'array', items: { type: 'string' }, maxItems: 100 },
    } },
  }, async (agentId, args) => {
    const include = args.include;
    const patterns = (value: unknown) => Array.isArray(value) && value.length <= 100 && value.every((entry) => typeof entry === 'string' && entry.length <= 1024);
    if (!known(args, ['include', 'exclude']) || args.exclude !== undefined && !patterns(args.exclude)
      || include !== undefined && (!include || typeof include !== 'object' || Array.isArray(include)
        || !known(include as Record<string, unknown>, ['tracked_changes', 'untracked', 'ignored'])
        || Object.entries(include).some(([key, value]) => key === 'ignored' ? !patterns(value) : typeof value !== 'boolean'))) return text('Give optional include (tracked_changes, untracked, ignored) and exclude only. No source path, project, rule overrides or allowlist can be supplied.', true);
    try {
      return text(await (await import('../../handoff-preflight-host')).checkCallerHandoff(agentId,
        include as Partial<import('../../../../shared/handoff-manifest').HandoffWorktreeManifest['include']> | undefined, args.exclude as string[] | undefined));
    } catch {
      // telemetry-exempt: no filesystem paths, Git stderr, or file contents in errors.
      return text('Handoff check failed. Check the registered worktree, safe relative selections and transfer bounds.', true);
    }
  }, { group: 'handoffs', grant: READ });

  registerGlobalTool('prepare_handoff', {
    description: 'Freeze your selected branch or worktree files into a hash-verified handoff manifest. Requires a Git worktree with at least one commit. Runs secret/path/size checks before any transfer, including the fallback Git bundle. Returns manifest, summary and bounds. Pass summary to offer_handoff.manifest within 15 minutes. check_handoff remains a cheaper read-only preview. Branch mode requires committed work; ignored selections apply to worktree mode. Agents cannot raise limits or override secret blocks.',
    inputSchema: { type: 'object', properties: {
      mode: { type: 'string', enum: ['branch', 'worktree'] },
      include: { type: 'object', properties: { tracked_changes: { type: 'boolean' }, untracked: { type: 'boolean' }, ignored: { type: 'array', items: { type: 'string' }, maxItems: 100 } }, additionalProperties: false },
      exclude: { type: 'array', items: { type: 'string' }, maxItems: 100 },
    }, required: ['mode'] },
  }, async (agentId, args) => {
    const include = args.include;
    const patterns = (value: unknown) => Array.isArray(value) && value.length <= 100 && value.every((entry) => typeof entry === 'string' && entry.length <= 1024);
    if (!known(args, ['mode', 'include', 'exclude']) || !['branch', 'worktree'].includes(String(args.mode)) || args.exclude !== undefined && !patterns(args.exclude)
      || include !== undefined && (!include || typeof include !== 'object' || Array.isArray(include)
        || !known(include as Record<string, unknown>, ['tracked_changes', 'untracked', 'ignored'])
        || Object.entries(include).some(([key, value]) => key === 'ignored' ? !patterns(value) : typeof value !== 'boolean'))) return text('Give mode (branch/worktree), optional include and exclude only. No source/project path, limits, allowlist or rule overrides can be supplied.', true);
    try {
      return text(await (await import('../../handoff-preparations')).prepareCallerHandoff(agentId, args.mode as 'branch' | 'worktree', {
        include: include as Partial<import('../../../../shared/handoff-manifest').HandoffWorktreeManifest['include']> | undefined, exclude: args.exclude as string[] | undefined,
      }));
    } catch (error) {
      // telemetry-exempt: bounded, sanitized preparation findings are returned to the caller
      const { HandoffSnapshotError } = await import('../../handoff-snapshot');
      if (error instanceof HandoffSnapshotError) return text({ ready: false, reason: error.code, findings: error.findings ?? [], ...error.boundsReport,
        ...(error.instruction && { instruction: error.instruction }) });
      return text('Handoff preparation is unavailable. Check the registered project, safe selections and storage capacity.', true);
    }
  }, { group: 'handoffs', grant: READ });

  registerGlobalTool('offer_handoff', {
    description: 'Offer a task, brief and code to another agent or a computer’s Dispatcher. Requires a Git worktree with at least one commit. Unlike hand_off, which records how an orchestrator took a helper’s work, this starts a durable agreement with a receiver. Needs handoff.offer and an existing connection, or a receiving Dispatcher. Accepting authorizes automatic verified transfer/apply. Keep the returned id; get_handoff shows retained history. A refused or expired offer is terminal: make a new offer to try again.',
    inputSchema: { type: 'object', properties: {
      to: { type: 'string', description: 'Agent id/name, agent@machine (fingerprint or unambiguous name), or machine:<name> for that computer’s Dispatcher.' },
      task: { type: 'string', description: 'Task title, up to 256 characters.' }, brief: { type: 'string', description: 'Goal, progress, remaining work and verification; up to 16000 characters. Never include secrets.' },
      mode: { type: 'string', enum: ['branch', 'worktree'] }, manifest: { type: 'object', description: 'Optional prepared manifest summary: fileCount, totalBytes and sha256.' },
    }, required: ['to', 'task', 'brief', 'mode'] },
  }, async (agentId, args) => {
    if (!known(args, ['to', 'task', 'brief', 'mode', 'manifest']) || typeof args.to !== 'string'
      || typeof args.task !== 'string' || !args.task.trim() || args.task.length > 256 || typeof args.brief !== 'string' || !args.brief.trim() || args.brief.length > 16_000
      || !['branch', 'worktree'].includes(String(args.mode))) return text('Give to, task (1–256 characters), brief (1–16000), mode (branch/worktree), and an optional manifest summary.', true);
    const originalArgs = structuredClone(args);
    const diagnostic: { offerStage: HandoffOfferStage } = { offerStage: 'start' };
    try {
      const record = await withHandoffAgreementCall({ agentId, name: 'offer_handoff', args: originalArgs }, async () => {
        const host = await import('../../handoff-host');
        return host.offerCallerHandoff(agentId, {
          reference: originalArgs.to as string, task: { title: originalArgs.task as string, brief: originalArgs.brief as string },
          mode: originalArgs.mode as 'branch' | 'worktree', manifest: originalArgs.manifest as HandoffManifestSummary | undefined,
        }, (s) => { diagnostic.offerStage = s; });
      });
      return text(record);
    } catch (error) {
      // telemetry-exempt: bounded, sanitized preparation findings are returned to the caller
      const { HandoffSnapshotError } = await import('../../handoff-snapshot');
      if (error instanceof HandoffSnapshotError) return text({ ready: false, reason: error.code, findings: error.findings ?? [], ...error.boundsReport,
        ...(error.instruction && { instruction: error.instruction }) });
      // telemetry-exempt: never reflect task text, secret values or store paths
      appLog('core:handoff', 'warn', HANDOFF_OFFER_REFUSED_MESSAGE, { meta: { offerStage: diagnostic.offerStage } });
      return text('Handoff offer was refused or could not be persisted. Check the target, connection, permissions and secret-free metadata.', true);
    }
  }, { group: 'handoffs', grant: HANDOFF_OFFER_GRANT });

  registerGlobalTool('respond_to_handoff', {
    description: 'Accept or decline an offer addressed to you. A receiving Dispatcher can name a local target_agent, or new_helper to prepare a fresh helper asleep until apply. target_project selects a matching registered project; by default the Dispatcher chooses a matching project and agent. Acceptance authorizes automatic verified transfer and fresh-worktree apply without another prompt. This is distinct from the helper result tool hand_off.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, accept: { type: 'boolean' }, reason: { type: 'string' }, target_agent: { type: 'string' }, target_project: { type: 'string' } }, required: ['id', 'accept'] },
  }, async (agentId, args) => {
    if (!known(args, ['id', 'accept', 'reason', 'target_agent', 'target_project']) || !id(args) || typeof args.accept !== 'boolean' || !reason(args)
      || args.target_agent !== undefined && typeof args.target_agent !== 'string'
      || args.target_project !== undefined && (typeof args.target_project !== 'string' || !args.target_project.trim() || args.target_project.length > 4096 || args.target_agent !== 'new_helper')
      || args.accept === false && args.target_agent !== undefined) return text('Give id, accept (boolean), and optional reason or local target_agent.', true);
    try {
      const host = await import('../../handoff-host');
      return await withHandoffAgreementCall({ agentId, name: 'respond_to_handoff', args }, async () => {
        const target = args.target_agent === 'new_helper'
          ? await host.prepareNewHandoffHelper(agentId, args.id as string, args.target_project as string | undefined)
          : args.target_agent === undefined ? args.accept === true ? await host.defaultHandoffReceivingAgent(agentId, args.id as string) : undefined : await host.resolveHandoffTarget(args.target_agent as string);
        if (target && 'content' in target) return target;
        if (target && (!('agentId' in target) || target.machine !== host.localHandoffAgent(agentId).machine)) return text('The accepting target must be a local agent.', true);
        return text(await host.handoffHost().coordinator.respond(args.id as string,
          host.localHandoffAgent(agentId), args.accept as boolean, target && 'agentId' in target ? target : undefined, args.reason as string | undefined));
      });
    } catch {
      // telemetry-exempt: bounded refusal only
      return text('Handoff response was refused or could not be persisted. Only its receiver or addressed Dispatcher can respond with current permissions.', true);
    }
  }, { group: 'handoffs', grant: HANDOFF_ACCEPT_GRANT });

  registerGlobalTool('get_handoff', {
    description: 'Read a handoff you sent or received: durable state, append-only history and apply result. Does not expose another agent’s handoffs.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  }, async (agentId, args) => {
    if (!known(args, ['id']) || !id(args)) return text('Give a handoff id only.', true);
    try {
      const host = await import('../../handoff-host');
      return text(host.handoffHost().coordinator.service.get(args.id as string, host.localHandoffAgent(agentId)));
    } catch {
      // telemetry-exempt: no store path or task data in errors
      return text('Handoff is unavailable to this agent or its store is unreadable.', true);
    }
  }, { group: 'handoffs', grant: READ });

  registerGlobalTool('list_handoffs', {
    description: 'List only your retained sent/received handoffs, optionally filtered by direction and state. Records survive restarts.',
    inputSchema: { type: 'object', properties: { direction: { type: 'string', enum: ['sent', 'received'] }, state: { type: 'string', enum: [...HANDOFF_STATES] }, machine: { type: 'string', description: 'Optional paired computer name or fingerprint from list_other_dispatchers. That computer\'s Dispatcher runs this read under its own permissions and approval; its own list is returned.' } } },
  }, async (agentId, args) => {
    if (!known(args, ['direction', 'state']) || args.direction !== undefined && !['sent', 'received'].includes(String(args.direction))
      || args.state !== undefined && !(HANDOFF_STATES as readonly unknown[]).includes(args.state)) return text('Give optional direction (sent/received) and a valid handoff state only.', true);
    try {
      const host = await import('../../handoff-host');
      return text(host.handoffHost().coordinator.service.list(host.localHandoffAgent(agentId), args.direction as 'sent' | 'received' | undefined, args.state as typeof HANDOFF_STATES[number] | undefined));
    } catch {
      // telemetry-exempt: no raw store data in errors
      return text('The handoff store is unreadable; no state can be confirmed.', true);
    }
  }, { group: 'handoffs', grant: READ });

  registerGlobalTool('cancel_handoff', {
    description: 'Cancel a handoff you sent before applying starts. Cross-machine cancellation is durably queued for the receiving authority; an offline receiver may still show the previous state until it reconnects. Use get_handoff to confirm cancellation.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, reason: { type: 'string' } }, required: ['id'] },
  }, async (agentId, args) => {
    if (!known(args, ['id', 'reason']) || !id(args) || !reason(args)) return text('Give id and an optional reason of up to 512 characters.', true);
    try {
      const host = await import('../../handoff-host');
      const current = host.handoffHost();
      const record = await current.coordinator.cancel(args.id as string, host.localHandoffAgent(agentId), args.reason as string | undefined);
      return text({ id: record.id, state: record.state, cancellation_pending: current.commands.list().some((command) => command.id === record.id) });
    } catch {
      // telemetry-exempt: bounded refusal only
      return text('Cancellation was refused or could not be persisted. Only the sender may cancel, before applying starts.', true);
    }
  }, { group: 'handoffs', grant: READ });
}
