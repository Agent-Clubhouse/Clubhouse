import { deliverToAgent } from './deliver-to-agent';
import { AgentStoppingError } from './agent-runtime/agent-stopping';
import { isMobileGroupCreateInput } from '../../shared/mobile-group-create';
import { editedPlanInput, PERMISSION_PLAN_MAX_CHARS, PERMISSION_MESSAGE_MAX_CHARS } from '../../shared/chat/permission-input';
import type { PermissionResponseExtras } from '../../shared/chat';
import { PendingChatRequestError } from '../../shared/chat';
import { canonical } from '../../shared/canonical';
import { SANDBOX_MODES, APPROVAL_POLICIES } from '../../shared/execution-policy';
import { isAutoBudgetPolicy } from '../../shared/helper-auto-budget';
import { AgentResumeError, AgentTransitionError } from './agent-transition';
import { withSettingsSurface, type SettingsAuditSurface } from './settings-audit';
import { INPUT_WINDOW_NOTE, type ContextLimits } from '../../shared/context-window';
import { controlsFold, foldControls, foldPending, pendingFold, pendingOf, readRuntimeSessionFold, type ControlsFold } from '../../shared/chat/session-folds';
import { createHash, randomUUID } from 'crypto';
import type { AgentRuntime, ChatCapabilities, ChatEvent, ContentBlock } from '../../shared/chat';
import { CHAT_ATTACHMENTS_MAX, PERMISSION_LEVELS, switchNote } from '../../shared/chat';
import { MOBILE_COMMAND_TYPES, MOBILE_GRANT_ANSWERS, needsMobileSettingsReview, type MobileChatControls, type MobileCommand, type MobileResponse } from '../../shared/mobile-control';
import { AGENT_IDLE_SLEEP_MINUTES } from '../../shared/idle-sleep';
import { boundPendingPermissions, hasSupportedDeny, isIncompletePermission } from './annex-chat-bounds';
import { isDispatcherChatLockedByVoice, VOICE_CALL_ACTIVE_MESSAGE } from './voice/voice-busy';
import { appLog } from './log-service';
import { isRecord } from '../../shared/records';

const DENY_OPTION_KINDS: ReadonlySet<string> = new Set(['reject_once', 'reject_always', 'cancel_turn']);
const INCOMPLETE_APPROVE_REFUSED = 'This request is too large to review here. Review it on the desktop to approve it, or deny it here.';
const INCOMPLETE_APPROVE_REFUSED_DESKTOP_ONLY = 'This request is too large to review here. Review it on the desktop.';

export class MobileControlError extends Error {
  /** `detail` is a sentence for the user (e.g. why a name was refused); the receipt's message falls back to the code. */
  constructor(
    readonly code: string,
    readonly statusCode = 409,
    readonly outcome: 'rejected' | 'failed' = 'rejected',
    readonly detail?: string,
    /** Fields for the refusal's body, such as fresh values for a stale write. */
    readonly extra?: Record<string, unknown>,
  ) { super(code); }
}

/** Every field each command accepts besides version, commandId, epoch and type; anything else is invalid_command. */
export const MOBILE_COMMAND_FIELDS: Readonly<Record<MobileCommand['type'], readonly string[]>> = {
  'handoff.offer': ['agentId', 'to', 'task', 'brief', 'mode', 'manifest'],
  'handoff.respond': ['agentId', 'id', 'accept', 'target_agent', 'target_project', 'reason'],
  'handoff.cancel': ['agentId', 'id', 'reason'],
  'chat.send': ['agentId', 'sessionId', 'text', 'delivery', 'attachmentIds'],
  'chat.interrupt': ['agentId', 'sessionId'],
  'chat.queue.remove': ['agentId', 'sessionId', 'messageIds'],
  'chat.permission': ['agentId', 'sessionId', 'requestId', 'optionId', 'reviewedDigest', 'extras'],
  'chat.question': ['agentId', 'sessionId', 'requestId', 'answers'],
  'chat.setModel': ['agentId', 'sessionId', 'model', 'effort'],
  'chat.setLevel': ['agentId', 'sessionId', 'level'],
  'agent.start': ['agentId', 'message', 'resume', 'expectedProvider', 'expectedSessionId', 'contractVersion', 'expectedState', 'expectedNextWake'],
  'agent.stop': ['agentId', 'waitForStopped'],
  'agent.restart': ['agentId', 'fresh', 'whenTurnEnds'],
  'dispatcher.restart': ['scope'],
  'agent.providerPreview': ['agentId', 'provider', 'contractVersion', 'model', 'effort'],
  'agent.providerChange': ['agentId', 'provider', 'expectedState', 'contractVersion', 'model', 'effort'],
  'agent.spawn': ['projectId', 'prompt', 'model', 'orchestrator', 'contractVersion', 'access', 'parentAgentId'],
  'agent.create': ['managed', 'templateId', 'blank', 'contextWindow', 'projectId', 'name', 'color', 'orchestrator', 'model', 'persona', 'freeAgentMode', 'access', 'useWorktree', 'mcpIds', 'branchName', 'branchFrom', 'folderName', 'orchestration'],
  'agent.update': ['agentId', 'name', 'color', 'emoji', 'orchestrator', 'model', 'runtime', 'persona', 'clubhouseMode', 'freeAgentMode', 'access', 'idleSleep', 'isolateMcps', 'contextWindow', 'orchestration', 'sandbox', 'approvalPolicy', 'expectedState'],
  'group.create': ['name', 'scope', 'membership'],
  'project.setPinned': ['projectId', 'pinned'],
  'project.setInactive': ['projectId', 'inactive'],
  'helper.approve': ['requestId', 'force', 'followUp'],
  'helper.decline': ['requestId'],
  'grant.answer': ['requestId', 'answer', 'updateMode', 'reviewedDigest'],
  'app.update.check': [],
  'app.update.request': [],
  'app.update.cancel': ['requestId'],
  'quick.dismiss': ['projectId', 'agentId'],
  'quick.clear': ['projectId'],
  'dispatcher.setEnabled': ['enabled'],
  'dispatcher.update': ['behavior', 'name', 'color', 'emoji', 'personality'],
  'dispatcher.setModels': ['byHand', 'role', 'provider', 'model', 'effort', 'contextWindow'],
  'dispatcher.clearChat': ['expectedState'],
  'dispatcher.forgetEverything': ['expectedState'],
  'helperRouting.update': ['revision', 'scope', 'projectId', 'cells', 'reset', 'auto', 'copilotAuto', 'autoBudgetPolicy'],
  'agent.artifactPresentation.dismiss': ['agentId', 'presentationId'],
};
/** Fields a command may leave out. Every agent.update setting is optional, but it needs at least one. */
const OPTIONAL = new Set(['extras', 'followUp', 'reviewedDigest', 'delivery', 'message', 'resume', 'model', 'orchestrator', 'attachmentIds', 'force', 'effort', 'cells', 'reset', 'expectedProvider', 'expectedSessionId', 'waitForStopped', 'fresh', 'whenTurnEnds', 'updateMode']);
const ROUTING_OPTIONAL = new Set(['projectId', 'auto', 'copilotAuto', 'autoBudgetPolicy']);
const CREATE_OPTIONAL = new Set(['managed', 'templateId', 'blank', 'contextWindow', 'orchestrator', 'model', 'persona', 'freeAgentMode', 'access', 'useWorktree', 'mcpIds', 'branchName', 'branchFrom', 'folderName', 'orchestration']);
/** Commands whose fields are all optional, with at least one set: Settings > Dispatcher's (#3206). */
const ANY_OF = new Set<string>(['dispatcher.update', 'dispatcher.setModels']);
export const isOptionalCommandField = (type: MobileCommand['type'], key: string): boolean =>
  type === 'group.create' ? key === 'membership' : type.startsWith('handoff.') ? ['manifest', 'target_agent', 'target_project', 'reason'].includes(key) : key === 'contractVersion' || (type === 'agent.start' && (key === 'expectedState' || key === 'expectedNextWake')) ? true : ANY_OF.has(type) ? true : type === 'agent.update' ? key !== 'agentId' : type === 'agent.create' ? CREATE_OPTIONAL.has(key)
    : type === 'agent.spawn' && ['access', 'parentAgentId'].includes(key) ? true
    : type === 'helperRouting.update' && ROUTING_OPTIONAL.has(key) ? true
      : OPTIONAL.has(key);
const BOOLEAN_FIELDS = new Set(['managed', 'blank', 'fresh', 'whenTurnEnds', 'waitForStopped', 'resume', 'useWorktree', 'clubhouseMode', 'pinned', 'inactive', 'force', 'freeAgentMode', 'isolateMcps', 'enabled', 'byHand', 'copilotAuto']);
/** Fields agent.update clears with null. */
export const NULLABLE_ON_UPDATE = new Set(['emoji', 'persona', 'orchestration', 'contextWindow', 'sandbox', 'approvalPolicy']);
const text = (v: unknown, max = 256): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const idleSleep = (v: unknown): boolean => v === 'inherit' || v === 'never' || (AGENT_IDLE_SLEEP_MINUTES as readonly unknown[]).includes(v);
export function parseMobileCommand(value: unknown): MobileCommand {
  if (!isRecord(value)) throw new MobileControlError('invalid_command', 400);
  if (value.version !== 1) throw new MobileControlError('unsupported_version', 400);
  if (!text(value.commandId, 128) || !text(value.epoch, 128) || !MOBILE_COMMAND_TYPES.includes(value.type as MobileCommand['type'])) throw new MobileControlError('invalid_command', 400);
  const type = value.type as MobileCommand['type'];
  const fields = MOBILE_COMMAND_FIELDS[type];
  if (type === 'dispatcher.restart' && value.scope !== 'work' && value.scope !== 'both') throw new MobileControlError('invalid_command', 400);
  if (Object.keys(value).some((k) => !['version', 'commandId', 'epoch', 'type', ...fields].includes(k))) throw new MobileControlError('invalid_command', 400);
  if (type === 'group.create') {
    const { version: _version, commandId: _id, epoch: _epoch, type: _type, ...creation } = value;
    if (!isMobileGroupCreateInput(creation)) throw new MobileControlError('invalid_command', 400);
    return value as unknown as MobileCommand;
  }
  // `model` may be left out to change the effort alone, but not both.
  if (type === 'chat.setModel' && value.model === undefined && value.effort === undefined) throw new MobileControlError('invalid_command', 400);
  for (const key of fields) {
    const v = value[key];
    if (isOptionalCommandField(type, key) && v === undefined) continue;
    if (key === 'extras') {
      if (!isRecord(v) || Object.keys(v).some(k => !['message', 'updatedInput'].includes(k)) || v.message !== undefined && typeof v.message !== 'string') throw new MobileControlError('invalid_command', 400);
      continue;
    }
    if (key === 'followUp') { if (v !== 'recheck' && v !== 'sleep') throw new MobileControlError('invalid_command', 400); continue; }
    if (key === 'contractVersion') { if (v !== 2) throw new MobileControlError('unsupported_version', 400); continue; }
    if (type === 'agent.spawn' && key === 'parentAgentId') {
      if (!text(v, 200) || v.includes('@') || v.startsWith('remote||') || /[\\/]/.test(v)) throw new MobileControlError('invalid_command', 400);
      continue;
    }
    if (type.startsWith('handoff.')) {
      const bounded = (max: number) => text(v, max) && !!(v as string).trim() && !(v as string).includes('\0');
      const valid = key === 'accept' ? typeof v === 'boolean'
        : key === 'mode' ? v === 'branch' || v === 'worktree'
        : key === 'id' ? typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v)
        : key === 'manifest' ? isRecord(v) && Object.keys(v).length === 3 && ['fileCount', 'totalBytes'].every(k => Number.isSafeInteger(v[k]) && (v[k] as number) >= 0) && typeof v.sha256 === 'string' && /^[a-f0-9]{64}$/.test(v.sha256)
        : bounded(key === 'brief' ? 16000 : key === 'reason' ? 512 : key === 'target_project' ? 4096 : key === 'agentId' ? 128 : 256);
      if (!valid) throw new MobileControlError('invalid_command', 400);
      continue;
    }
    if (type === 'agent.start' && key === 'expectedNextWake') {
      const setting = (s: unknown) => isRecord(s) && Object.keys(s).length === 2 && (s.value === null || text(s.value, 256))
        && (s.source === 'agent' ? text(s.value, 256) : s.source === 'provider_default' && s.value === null);
      if (!isRecord(v) || Object.keys(v).length !== 4 || !text(v.provider) || (v.providerOverride !== null && !text(v.providerOverride)) || !setting(v.model) || !setting(v.effort)) throw new MobileControlError('invalid_command', 400);
      continue;
    }
    if ((type === 'agent.providerPreview' || type === 'agent.providerChange') && key === 'model') {
      if (!isRecord(v) || (v.kind === 'provider_default' ? Object.keys(v).length !== 1
        : v.kind !== 'selected' || Object.keys(v).length !== 2 || !text(v.id, 256) || v.id === 'default')) throw new MobileControlError('invalid_command', 400);
      continue;
    }
    if (type === 'agent.create' && key === 'contextWindow' && v === null) continue;
    if ((type === 'agent.update' || ANY_OF.has(type)) && NULLABLE_ON_UPDATE.has(key) && v === null) continue;
    if (key === 'sandbox') { if (!(SANDBOX_MODES as readonly unknown[]).includes(v)) throw new MobileControlError('invalid_command', 400); }
    else if (key === 'approvalPolicy') { if (!(APPROVAL_POLICIES as readonly unknown[]).includes(v)) throw new MobileControlError('invalid_command', 400); }
    else if (BOOLEAN_FIELDS.has(key)) { if (typeof v !== 'boolean') throw new MobileControlError('invalid_command', 400); }
    else if (key === 'attachmentIds') {
      if (!Array.isArray(v) || v.length === 0 || v.length > CHAT_ATTACHMENTS_MAX || v.some((id) => !text(id, 128)) || new Set(v).size !== v.length) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'text' && value.type === 'chat.send' && v === '' && value.attachmentIds !== undefined) continue; // image-only message
    else if (key === 'messageIds') {
      if (!Array.isArray(v) || v.length === 0 || v.length > 1000 || v.some((id) => !text(id, 128))) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'mcpIds') {
      if (!Array.isArray(v) || v.length > 100 || v.some((id) => !text(id, 128)) || new Set(v).size !== v.length) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'answers') {
      // A Claude question's id is its full text (claudeQuestions), so ids get the same limit as answers. They stay exactly as sent.
      if (!isRecord(v) || Object.keys(v).length > 100 || Object.entries(v).some(([k, a]) => !text(k, 65536) || !(text(a, 65536) || (Array.isArray(a) && a.length <= 100 && a.every((x) => text(x, 65536)))))) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'orchestration') {
      // The fields are checked against the policy rules (and the app-wide cap) when the command runs, so errors can say why.
      if (!isRecord(v) || Object.keys(v).length > 16) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'cells') {
      // Checked against the presets rules when the command runs, so errors can say why.
      if (!Array.isArray(v) || v.length === 0 || v.length > 32 || v.some((c) => !isRecord(c))) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'autoBudgetPolicy') {
      if (!isAutoBudgetPolicy(v)) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'personality') {
      // Checked against the personality rules when the command runs, so errors can say why.
      if (!isRecord(v) || Object.keys(v).length === 0 || Object.keys(v).some((k) => k !== 'preset' && k !== 'text')) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'reset') {
      if (!isRecord(v) || Object.keys(v).length > 2) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'auto') {
      if (v !== true && v !== false && v !== 'off' && v !== null) throw new MobileControlError('invalid_command', 400);
    } else if (key === 'idleSleep') { if (!idleSleep(v)) throw new MobileControlError('invalid_command', 400); }
    else if (key === 'effort') { if (v !== null && !text(v, 64)) throw new MobileControlError('invalid_command', 400); }
    else if (key === 'level' || key === 'access') { if (!(PERMISSION_LEVELS as readonly unknown[]).includes(v)) throw new MobileControlError('invalid_command', 400); }
    else if (key === 'answer') { if (!(MOBILE_GRANT_ANSWERS as readonly unknown[]).includes(v)) throw new MobileControlError('invalid_command', 400); }
    else if (key === 'updateMode') { if (v !== 'now' && v !== 'when_idle') throw new MobileControlError('invalid_command', 400); }
    else if (key === 'runtime') { if (!['default', 'chat', 'terminal'].includes(v as string)) throw new MobileControlError('invalid_command', 400); }
    else if (!text(v, ['text', 'message', 'prompt'].includes(key) ? 65536 : key === 'emoji' ? 16 : 256)) throw new MobileControlError('invalid_command', 400);
  }
  if (type === 'handoff.respond' && (value.accept === false && value.target_agent !== undefined || value.target_project !== undefined && value.target_agent !== 'new_helper')) throw new MobileControlError('invalid_command', 400);
  if (value.delivery !== undefined && !['auto', 'prompt', 'steer', 'queued'].includes(value.delivery as string)) throw new MobileControlError('invalid_command', 400);
  if (type === 'agent.update') {
    const review = needsMobileSettingsReview({ sandbox: value.sandbox, approvalPolicy: value.approvalPolicy, isolateMcps: value.isolateMcps });
    if (review ? !text(value.expectedState, 48) || !/^[a-f0-9]{48}$/.test(value.expectedState) : value.expectedState !== undefined) throw new MobileControlError('invalid_command', 400);
  }
  if ((type === 'agent.update' || ANY_OF.has(type)) && !fields.some((k) => k !== 'agentId' && value[k] !== undefined)) throw new MobileControlError('invalid_command', 400);
  if (type === 'helperRouting.update' && value.cells === undefined && value.reset === undefined && value.auto === undefined && value.copilotAuto === undefined && value.autoBudgetPolicy === undefined) throw new MobileControlError('invalid_command', 400);
  if (type === 'agent.start' && value.expectedSessionId !== undefined && (value.resume !== true || !text(value.expectedProvider))) throw new MobileControlError('invalid_command', 400);
  if ((type === 'agent.providerPreview' || type === 'agent.providerChange') && value.contractVersion !== 2
    && (value.model !== undefined || value.effort !== undefined)) throw new MobileControlError('unsupported_version', 400);
  if (type === 'agent.spawn' && value.contractVersion !== 2 && (value.access !== undefined || value.parentAgentId !== undefined)) throw new MobileControlError('unsupported_version', 400);
  if (type === 'agent.start') {
    if (value.contractVersion === 2) {
      if (!text(value.expectedProvider) || !text(value.expectedState) || !isRecord(value.expectedNextWake)
        || value.expectedNextWake.provider !== value.expectedProvider) throw new MobileControlError('invalid_command', 400);
    } else if (value.expectedState !== undefined || value.expectedNextWake !== undefined) throw new MobileControlError('unsupported_version', 400);
  }
  return value as unknown as MobileCommand;
}

interface Entry {
  principal: string;
  fingerprint: string;
  pairing: string | undefined;
  expires: number;
  firstResponse: Promise<MobileResponse>;
  latest: MobileResponse;
  /** Host-only original effective pairing for opted-in human commands; absent keeps legacy receipt behavior. */
  humanPairing?: string;
  /** Only this command has an explicitly versioned private GET result projection. */
  groupCreate?: true;
}
export const MOBILE_COMMAND_WAIT_MS = 15_000;
export const MOBILE_COMMAND_DEADLINE_MS = 120_000;
export const MOBILE_COMMAND_DEADLINES: Readonly<Partial<Record<MobileCommand['type'], number>>> = {
  'app.update.check': 300_000,
};
export const MOBILE_COMMAND_TTL_MS = 60 * 60 * 1000;
export const MOBILE_COMMAND_MAX_ENTRIES = 2048;
export const MOBILE_COMMAND_MAX_ENTRIES_PER_PRINCIPAL = 512;

export interface MobileCommandServiceOptions {
  /** Maximum retained receipts per authenticated principal (default 512). */
  perPrincipalCapacity?: number;
  /** Default handler deadline in milliseconds (default 120_000). */
  defaultDeadlineMs?: number;
  /** Per-command-type handler deadline overrides in milliseconds. */
  deadlines?: Readonly<Partial<Record<MobileCommand['type'], number>>>;
}

/** In-memory retry receipts. No credentials or trust settings are changed. */
export class MobileCommandService {
  epoch = randomUUID();
  private entries = new Map<string, Entry>();
  private activeCancels = new Set<() => void>();
  private readonly perPrincipalCapacity: number;
  private readonly defaultDeadlineMs: number;
  private readonly deadlines: Readonly<Partial<Record<MobileCommand['type'], number>>>;
  constructor(
    private readonly now = Date.now,
    private readonly capacity = MOBILE_COMMAND_MAX_ENTRIES,
    options?: MobileCommandServiceOptions,
  ) {
    this.perPrincipalCapacity = options?.perPrincipalCapacity ?? MOBILE_COMMAND_MAX_ENTRIES_PER_PRINCIPAL;
    this.defaultDeadlineMs = options?.defaultDeadlineMs ?? MOBILE_COMMAND_DEADLINE_MS;
    this.deadlines = options?.deadlines ? { ...MOBILE_COMMAND_DEADLINES, ...options.deadlines } : MOBILE_COMMAND_DEADLINES;
  }
  private deadlineFor(type: MobileCommand['type']): number {
    return this.deadlines[type] ?? this.defaultDeadlineMs;
  }
  reset(): void {
    this.epoch = randomUUID();
    for (const cancel of [...this.activeCancels]) cancel();
    this.activeCancels.clear();
    this.entries.clear();
  }
  reject(code: string, statusCode: number, commandId?: string): MobileResponse {
    return { statusCode, body: { version: 1, epoch: this.epoch, commandId, status: 'rejected', error: { code, message: code } } };
  }
  /** Read-only lookup never starts or repeats a command, even after expiry. */
  lookup(principal: string | undefined, epoch: string | null, commandId: string | null, pairing?: string, humanPairing?: string): MobileResponse {
    if (!principal) return this.reject('client_certificate_required', 403);
    if (!text(commandId, 128) || !text(epoch, 128)) return this.reject('invalid_receipt', 400);
    if (epoch !== this.epoch) return this.reject('epoch_mismatch', 409, commandId);
    const entry = this.entries.get(JSON.stringify([principal, commandId]));
    if (!entry) return this.reject('receipt_unknown', 404, commandId);
    if (entry.pairing !== pairing || entry.humanPairing !== undefined && entry.humanPairing !== humanPairing || entry.expires <= this.now()) return this.reject('receipt_unknown', 404, commandId);
    if (entry.groupCreate) return { statusCode: entry.latest.body.status === 'pending' ? 202 : 200, body: structuredClone(entry.latest.body) };
    // Only disposition is returned here. Detailed results belong to the original request.
    const { status } = entry.latest.body;
    return { statusCode: status === 'pending' ? 202 : 200, body: { version: 1, commandId, epoch, status } };
  }
  /** `surface` is the controlling device's kind for the audit: `mobile` for a phone, `annex_desktop` for another computer. */
  async execute(principal: string | undefined, input: unknown, run: (command: MobileCommand) => Promise<unknown>, surface: SettingsAuditSurface = 'mobile', pairing?: string, humanPairing?: string): Promise<MobileResponse> {
    // Enforced again here even if a new transport forgets its gate.
    if (!principal) return this.reject('client_certificate_required', 403);
    let command: MobileCommand;
    try { command = parseMobileCommand(input); if (command.type === 'group.create') command = structuredClone(command); }
    catch (e) { // telemetry-exempt: bounded validation errors are returned to the caller, with no content logged.
      const err = e as MobileControlError; return this.reject(err.code, err.statusCode); }
    if (command.epoch !== this.epoch) return this.reject('epoch_mismatch', 409, command.commandId);
    const quickV2 = command.type === 'agent.spawn' && command.contractVersion === 2;
    const policyUpdate = command.type === 'agent.update' && needsMobileSettingsReview(command);
    const handoff = command.type.startsWith('handoff.');
    const groupCreate = command.type === 'group.create';
    if ((quickV2 || policyUpdate || handoff || groupCreate) && !humanPairing) return this.reject('authorization_revoked', 403, command.commandId);
    const lifetime = quickV2 || policyUpdate || handoff || groupCreate ? humanPairing : undefined;
    const startedAt = this.now();
    for (const [key, entry] of this.entries) if (entry.expires <= startedAt && !entry.groupCreate) this.entries.delete(key);
    const key = JSON.stringify([principal, command.commandId]);
    const fingerprint = createHash('sha256').update(canonical(command)).digest('hex');
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.pairing !== pairing || existing.humanPairing !== lifetime) return this.reject('command_scope_changed', 409, command.commandId);
      if (existing.fingerprint !== fingerprint) return this.reject('command_conflict', 409, command.commandId);
      if (existing.groupCreate && existing.expires <= startedAt) return this.reject('command_expired', 409, command.commandId);
      if (existing.groupCreate) return { statusCode: 202, body: { version: 1, commandId: command.commandId, epoch: this.epoch, status: 'pending' } };
      return existing.latest.body.status === 'pending' ? existing.firstResponse : existing.latest;
    }
    let principalEntries = 0;
    for (const entry of this.entries.values()) {
      if (entry.principal === principal) principalEntries++;
    }
    if (principalEntries >= this.perPrincipalCapacity || this.entries.size >= this.capacity) return this.reject('command_capacity', 429, command.commandId);
    const epoch = this.epoch;
    // Reserve synchronously before executing, including while the first request is in flight.
    const pending: MobileResponse = { statusCode: 202, body: { version: 1, commandId: command.commandId, epoch, status: 'pending' } };
    const work = Promise.resolve().then(async (): Promise<MobileResponse> => {
      try {
        const result = await withSettingsSurface(surface, principal, () => run(command));
        return { statusCode: 200, body: { version: 1 as const, commandId: command.commandId, epoch, status: 'completed' as const, result } };
      } catch (err) {
        // telemetry-exempt: the receipt reports failure; runtime operations own detailed error telemetry.
        const failure = err instanceof AgentTransitionError || err instanceof AgentResumeError ? new MobileControlError(err.code) : err;
        const known = failure instanceof MobileControlError;
        const code = known ? failure.code : 'command_failed';
        const message = known && failure.detail ? failure.detail : code;
        return { statusCode: known ? failure.statusCode : 500, body: { version: 1 as const, commandId: command.commandId, epoch, status: known ? failure.outcome : 'failed' as const, error: { code, message }, ...(known && failure.extra) } };
      }
    });
    // One wait window, one handler deadline, and one completion listener per command, including concurrent retries.
    // Keep an unsettled reservation until completion, deadline expiry, or epoch reset; eviction could repeat an effect.
    const deadlineMs = this.deadlineFor(command.type);
    let settled = false;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveFirst!: (response: MobileResponse) => void;
    const clearTimers = () => {
      if (waitTimer !== undefined) { clearTimeout(waitTimer); waitTimer = undefined; }
      if (deadlineTimer !== undefined) { clearTimeout(deadlineTimer); deadlineTimer = undefined; }
      this.activeCancels.delete(cancel);
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolveFirst(pending);
    };
    const settle = (final: MobileResponse, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimers();
      entry.latest = final;
      entry.expires = this.now() + MOBILE_COMMAND_TTL_MS;
      if (timedOut) {
        appLog('core:annex', 'warn', 'Mobile command handler timed out', {
          meta: { type: command.type, elapsedMs: Math.max(0, this.now() - startedAt) },
        });
      }
      resolveFirst(final);
    };
    const firstResponse = new Promise<MobileResponse>((resolve) => {
      resolveFirst = resolve;
      if (!groupCreate) {
        waitTimer = setTimeout(() => {
          waitTimer = undefined;
          resolve(pending);
        }, MOBILE_COMMAND_WAIT_MS);
        waitTimer.unref();
      }
      deadlineTimer = setTimeout(() => {
        deadlineTimer = undefined;
        settle({
          statusCode: 504,
          body: {
            version: 1 as const,
            commandId: command.commandId,
            epoch,
            status: 'failed' as const,
            error: { code: 'command_timeout', message: 'command_timeout' },
          },
        }, true);
      }, deadlineMs);
      deadlineTimer.unref();
      this.activeCancels.add(cancel);
      void work.then((final) => settle(final));
    });
    const entry: Entry = { principal, fingerprint, pairing, ...(groupCreate && { groupCreate: true }), ...(lifetime && { humanPairing: lifetime }), expires: Infinity, firstResponse, latest: pending };
    this.entries.set(key, entry);
    return groupCreate ? pending : firstResponse;
  }
}

export function pendingInteractions(events: ChatEvent[]) {
  const fold = pendingFold();
  for (const event of events) foldPending(fold, event);
  return pendingOf(fold);
}

/** What the session has reported of its context: its limits where the CLI gives them, else its usage's window. */
function mobileContext(limits: ContextLimits | null, usage: { size: number; window?: 'input' | 'total' } | null): MobileChatControls['context'] {
  if (!limits && !usage) return null;
  return {
    effectiveTokens: limits?.effectiveTokens ?? usage?.size ?? null,
    compactAtTokens: limits?.compactAtTokens ?? null,
    reservedTokens: limits?.reservedTokens ?? null,
    note: limits?.note ?? (usage?.window === 'input' ? INPUT_WINDOW_NOTE : null),
  };
}

/**
 * The composer's level, model and effort state for a session (#2462), folded
 * from its events the way the desktop chat store folds them.
 */
export function chatControls(events: ChatEvent[], caps: ChatCapabilities | undefined): MobileChatControls {
  const fold = controlsFold();
  for (const event of events) foldControls(fold, event);
  return chatControlsOf(fold, caps);
}

/** `chatControls` from an already folded session (a ranged transcript read keeps one, #4449). */
export function chatControlsOf(fold: ControlsFold, caps: ChatCapabilities | undefined): MobileChatControls {
  const { model, startModel, modelUnknown, effort, effortIsDefault, effortReported, level, models, efforts, levelNames, limits, usageContext } = fold;
  const modelSwitch = caps?.modelSwitch ?? 'none';
  const effortSwitch = caps?.effortSwitch ?? 'none';
  return {
    model, startModel, modelUnknown, effort, effortIsDefault, effortReported, level, models, efforts, levelNames,
    liveLevels: [...(caps?.liveLevels ?? [])], modelSwitch, effortSwitch, effortDefault: caps?.effortDefault === true,
    switchNote: switchNote(modelSwitch, effortSwitch) ?? null,
    context: mobileContext(limits, usageContext),
  };
}

/** Content blocks for a peer's uploaded attachment ids; throws when one isn't usable. */
export type MobileAttachmentResolver = (ids: string[], caps: ChatCapabilities | undefined) => Promise<ContentBlock[]>;

/** Did the device sending this approval fetch this whole request and quote its digest back (#2731)? */
export type ReviewedCheck = (request: Extract<ChatEvent, { type: 'permission_request' }>, quotedDigest: string | undefined) => boolean;

export async function executeChatCommand(command: Extract<MobileCommand, { sessionId: string }>, runtime: AgentRuntime | undefined, canSend: () => Promise<boolean>, assertCurrent: () => void = () => {}, resolveAttachments?: MobileAttachmentResolver, wasReviewed: ReviewedCheck = () => false, stillAllowed?: () => void, isVoiceLocked?: () => boolean): Promise<unknown> {
  assertCurrent();
  if (!runtime || runtime.kind !== 'chat' || !runtime.isRunning()) throw new MobileControlError('not_chat');
  if (runtime.getSessionId?.() !== command.sessionId) throw new MobileControlError('session_mismatch');
  if (command.type === 'chat.send') {
    const assertNotVoiceLocked = () => {
      if (isVoiceLocked?.() || isDispatcherChatLockedByVoice(command.agentId)) {
        throw new MobileControlError('voice_call_active', 409, 'rejected', VOICE_CALL_ACTIVE_MESSAGE);
      }
    };
    assertNotVoiceLocked();
    if (!await canSend()) throw new MobileControlError('revert_in_progress');
    assertCurrent();
    // A session can change or a voice call can start while waiting for a revert check.
    assertNotVoiceLocked();
    if (runtime.getSessionId?.() !== command.sessionId) throw new MobileControlError('session_mismatch');
    // Match local chat SEND: clear starts a fresh context; compact remains an ordinary guarded slash send.
    if (!command.attachmentIds?.length && command.text.trim() === '/clear') {
      await runtime.clearContext();
      return { delivery: 'prompt' };
    }
    const blocks: ContentBlock[] = command.text ? [{ type: 'text', text: command.text }] : [];
    if (command.attachmentIds?.length) {
      const caps = runtime.getCapabilities?.();
      if (!resolveAttachments) throw new MobileControlError('attachment_unavailable');
      let resolved: ContentBlock[];
      try { resolved = await resolveAttachments(command.attachmentIds, caps); }
      catch (err) { // telemetry-exempt: expired or foreign ids are a bounded caller error; no content is logged.
        if (err instanceof MobileControlError) throw err;
        throw new MobileControlError('attachment_unavailable');
      }
      // The negotiated session decides image support; non-image file attachments do not require it (#4668).
      if (!caps?.images && resolved.some((block) => block.type === 'image')) {
        throw new MobileControlError('images_not_supported');
      }
      blocks.push(...resolved);
      assertCurrent();
      assertNotVoiceLocked();
      if (runtime.getSessionId?.() !== command.sessionId) throw new MobileControlError('session_mismatch');
    }
    const outcome = await deliverToAgent(runtime, blocks, {
      asleep: 'refuse', busy: 'send', options: { source: 'annex', delivery: command.delivery ?? 'auto', clientCommandId: command.commandId, ...(stillAllowed && { stillAllowed }) },
    });
    if (outcome.outcome === 'stopping') throw new AgentStoppingError(runtime.agentId);
    if (outcome.outcome !== 'sent') throw new Error(`Chat session for ${runtime.agentId} is not running`);
    return outcome.result;
  }
  if (command.type === 'chat.interrupt') { await runtime.interrupt(); return { interrupted: true }; }
  if (command.type === 'chat.queue.remove') {
    if (!runtime.removeQueued) throw new MobileControlError('queue_removal_not_supported');
    return { removed: await runtime.removeQueued(command.messageIds) };
  }
  const fold = await readRuntimeSessionFold(runtime);
  assertCurrent();
  if (runtime.getSessionId?.() !== command.sessionId) throw new MobileControlError('session_mismatch');
  if (command.type === 'chat.setModel') return setModel(command, runtime, chatControlsOf(fold.controls, runtime.getCapabilities?.()));
  if (command.type === 'chat.setLevel') return setLevel(command, runtime, chatControlsOf(fold.controls, runtime.getCapabilities?.()));
  const pending = pendingOf(fold.pending);
  if (command.type === 'chat.permission') {
    const request = pending.pendingPermissions.find((e) => e.data.requestId === command.requestId);
    const option = request?.data.options.find((o) => o.optionId === command.optionId);
    const activeOption = runtime.getPendingPermissionOptions?.(command.requestId)?.find((o) => o.optionId === command.optionId);
    // Follows what was sent: a phone can't approve what it was only shown part of. Denying needs no review.
    // The record of what was sent doesn't survive a restart, so work out the total's share again.
    boundPendingPermissions(pending.pendingPermissions);
    // A device that fetched the whole request (#2731) has seen it, as long as the agent would act on the options it was sent.
    const liveOptions = runtime.getPendingPermissionOptions?.(command.requestId);
    const fetchedWhole = !!request && wasReviewed(request, command.reviewedDigest)
      && (!liveOptions || JSON.stringify(liveOptions) === JSON.stringify(request.data.options));
    if (request && option && !DENY_OPTION_KINDS.has(option.kind) && !fetchedWhole && isIncompletePermission(request, liveOptions)) {
      throw new MobileControlError('incomplete_representation', 409, 'rejected', hasSupportedDeny(request.data.options) ? INCOMPLETE_APPROVE_REFUSED : INCOMPLETE_APPROVE_REFUSED_DESKTOP_ONLY);
    }
    if (!option || !activeOption || activeOption.kind !== option.kind) throw new MobileControlError('pending_request_not_found');
    const offered = command.extras;
    const supports = runtime.getCapabilities?.()?.permissionExtras;
    let extras: PermissionResponseExtras | undefined;
    if (offered?.message !== undefined) {
      if (!supports?.denyMessage || !DENY_OPTION_KINDS.has(option.kind) || typeof offered.message !== 'string' || offered.message.length > PERMISSION_MESSAGE_MAX_CHARS) throw new MobileControlError('permission_extra_not_supported', 409);
      const message = offered.message.trim();
      if (message) extras = { message };
    }
    if (offered?.updatedInput !== undefined) {
      const edit: unknown = offered.updatedInput;
      // A remote edit may change only the text of the pending plan tool. The host
      // builds its input from the reviewed original, never from caller-supplied fields.
      if (!supports?.updatedInput || DENY_OPTION_KINDS.has(option.kind) || request?.data.toolName !== 'ExitPlanMode'
        || !isRecord(request.data.rawInput) || !isRecord(edit) || Object.keys(edit).length !== 1
        || typeof edit.plan !== 'string' || !edit.plan.trim() || edit.plan.length > PERMISSION_PLAN_MAX_CHARS) throw new MobileControlError('permission_extra_not_supported', 409);
      extras = { ...extras, updatedInput: editedPlanInput(request.data.rawInput, edit.plan) };
    }
    try {
      if (extras === undefined) await runtime.respondPermission(command.requestId, command.optionId);
      else await runtime.respondPermission(command.requestId, command.optionId, extras);
    }
    catch (error) { if (error instanceof PendingChatRequestError) throw new MobileControlError('pending_request_not_found', 409); throw error; }
  } else {
    if (!pending.pendingQuestions.some((e) => e.data.requestId === command.requestId) || !runtime.hasPendingQuestion?.(command.requestId)) throw new MobileControlError('pending_request_not_found');
    try { await runtime.answerQuestion(command.requestId, command.answers); }
    catch (error) { if (error instanceof PendingChatRequestError) throw new MobileControlError('pending_request_not_found', 409); throw error; }
  }
  return { answered: true, requestId: command.requestId };
}

/** The composer's model and effort pills (#2462): only what they would offer. */
async function setModel(command: Extract<MobileCommand, { type: 'chat.setModel' }>, runtime: AgentRuntime, now: MobileChatControls) {
  if (command.model === undefined) return setEffortOnly(command.effort, runtime, now);
  if (!runtime.setModel) throw new MobileControlError('model_switch_not_supported');
  const switching = command.model !== now.model;
  if (switching && (now.modelSwitch === 'none' || now.models.length === 0)) throw new MobileControlError('model_switch_not_supported');
  if (switching && !now.models.some((m) => m.id === command.model)) throw new MobileControlError('unknown_model');
  let effort = command.effort;
  if (effort !== undefined && now.effortSwitch === 'none') throw new MobileControlError('effort_switch_not_supported');
  if (effort === null && !now.effortDefault) throw new MobileControlError('effort_default_not_supported');
  // The current model's list; another model's efforts are only known once it runs.
  if (typeof effort === 'string' && !switching && !now.efforts.includes(effort)) throw new MobileControlError('unknown_effort');
  // Omitted, as the model menu does: keep a chosen effort the list still offers; a default one follows the new model's default.
  if (effort === undefined && switching) effort = now.effort && !now.effortIsDefault && now.efforts.includes(now.effort) ? now.effort : undefined;
  if (!switching && effort === undefined) return { model: command.model, effort: now.effortIsDefault ? null : now.effort, changed: false };
  const result = await runtime.setModel(command.model, effort);
  // A confirmation arrives separately as a chat.question. Never hold the
  // command open for a person or report the requested model as active early.
  if (result) return { model: now.model, effort: now.effortIsDefault ? null : now.effort, changed: false, ...result };
  return { model: command.model, effort: effort ?? null, changed: true };
}

/** No model given: the effort alone, for an agent that offers no model choice (the composer's effort pill). */
async function setEffortOnly(effort: string | null | undefined, runtime: AgentRuntime, now: MobileChatControls) {
  if (effort === undefined) return { model: now.model, effort: now.effortIsDefault ? null : now.effort, changed: false };
  if (!runtime.setEffort || now.effortSwitch === 'none') throw new MobileControlError('effort_switch_not_supported');
  if (effort === null && !now.effortDefault) throw new MobileControlError('effort_default_not_supported');
  if (typeof effort === 'string' && !now.efforts.includes(effort)) throw new MobileControlError('unknown_effort');
  await runtime.setEffort(effort);
  return { model: now.model, effort, changed: true };
}

/** The composer's level menu (#2462): any level the driver switches to live. A paired phone has full control. */
async function setLevel(command: Extract<MobileCommand, { type: 'chat.setLevel' }>, runtime: AgentRuntime, now: MobileChatControls) {
  if (!runtime.setLevel) throw new MobileControlError('level_switch_not_supported');
  if (command.level === now.level) return { level: command.level, changed: false };
  if (!now.liveLevels.includes(command.level)) throw new MobileControlError('level_not_live');
  await runtime.setLevel(command.level);
  return { level: command.level, changed: true };
}
