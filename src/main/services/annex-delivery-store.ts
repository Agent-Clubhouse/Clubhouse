import { createHash } from 'crypto';
import { isMachineFingerprint } from '../../shared/agent-address';
import { canonicalJson } from '../../shared/canonical';
import { closedRecord, isString, matching, oneOf, text, type Checked } from '../../shared/shapes';
import type { AnnexCallContext, AnnexDeliveryEpoch, AnnexDeliveryFailure, AnnexDeliveryReceipt, AnnexDeliveryStatus } from '../../shared/annex-delivery';
import type { McpToolResult } from './clubhouse-mcp/types';
import { validHeldMessageApprovalFields, type HeldMessageApprovalFields } from './held-message-approval';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';

export const DELIVERY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const DELIVERY_RETENTION_MS = DELIVERY_MAX_AGE_MS + 24 * 60 * 60_000;
export const DELIVERY_MAX_RECORDS = 10_000;
export const DELIVERY_MAX_BYTES = 64 * 1024 * 1024;
export const DELIVERY_MAX_RESULT_BYTES = 64 * 1024;

const isMachine = (value: unknown): value is string => isString(value) && isMachineFingerprint(value) && value === value.toLowerCase();
/** Exact group identity only. Roles and permissions are resolved by the recipient. */
export const validGroupAgentCallIntent = closedRecord({ version: oneOf(1), id: matching(/^[A-Za-z0-9_-]{1,128}$/), createdAt: text(100, 1), host: isMachine });
export type GroupAgentCallIntent = Checked<typeof validGroupAgentCallIntent>;
export interface WakeAgentCallIntent { version: 1; issuedAt: string }
export interface HeldMessageIntent { version: 1; issuedAt: string }

export interface DurableAgentCall {
  v: number;
  callId: string;
  from: { agentId: string; name: string; projectName?: string };
  to: string;
  tool: string;
  args: Record<string, unknown>;
  context?: AnnexCallContext;
  epoch?: AnnexDeliveryEpoch;
  group?: GroupAgentCallIntent;
  /** Opaque host-issued approval identities; never a permission assertion. */
  groupApproval?: string[];
  groupIssuedAt?: string;
  wake?: WakeAgentCallIntent;
  wakeApproval?: string[];
  heldMessage?: HeldMessageIntent;
}

/** Preserve the byte-for-byte legacy digest input when there is no scoped intent. */
export const agentCallPayloadHash = (body: DurableAgentCall): string => deliveryHash({ from: body.from.agentId, to: body.to, tool: body.tool, args: body.args,
  ...(body.context && { context: body.context }), ...(body.epoch && { epoch: body.epoch }), ...(body.group && { group: body.group, ...(body.groupIssuedAt && { groupIssuedAt: body.groupIssuedAt }) }), ...(body.wake && { wake: body.wake }), ...(body.heldMessage && { heldMessage: body.heldMessage, heldOrigin: body.from }) });

export interface DeliveryOutboxItem extends HeldMessageApprovalFields {
  id: string;
  machine: string;
  body: DurableAgentCall;
  queuedAt: string;
  /** Receiver-independent, local-only proof that this exact queued news passed sender approval. */
  remoteDispatcherAuthorization?: { policyHash: string };
  /** Cancellation is durable before contacting the recipient; it never becomes input. */
  heldCancellation?: true;
  heldCancellationReason?: 'sender_cancelled' | 'authorization_revoked' | 'held_message_expired';
  /** Saved local sender, not the peer's display/from fields and not a grant. */
  heldSender?: import('./held-agent-identity').HeldAgentIdentity;
}

/** Calls from one sender to one receiver are ordered independently of other pairs. */
export const deliveryLane = (body: DurableAgentCall) => JSON.stringify([body.from.agentId, body.to]);

export interface SenderDelivery extends AnnexDeliveryStatus {
  idempotencyKeyHash?: string;
  heldMessage?: HeldMessageIntent;
  /** Native provenance of a durable receiving-host hold, never just a reason string. */
  heldAdmitted?: true;
  groupCall?: { intent: GroupAgentCallIntent; machine: string };
  /** Main-only provenance: the receiver explicitly returned safe-to-retry target readiness. */
  readinessRetry?: boolean;
  payloadHash: string;
  /** Local-only original causal context, retained for keyed retries after delivery. */
  context?: AnnexCallContext;
  result?: McpToolResult;
  failureNotified?: boolean;
}

export interface ReceiverDelivery {
  /** State lookup only, bounded by the original hold TTL and the existing host record cap. */
  heldCall?: { callerId: string; targetId: string; expiresAt: string };
  groupCall?: { authorityKey: string };
  wakeCall?: { authorityKey: string };
  /** Volatile queue acceptance belongs only to this receiver lifecycle. */
  runtimeQueueSession?: string;
  key: string;
  payloadHash: string;
  createdAt: string;
  updatedAt: string;
  state: 'claimed' | AnnexDeliveryReceipt['state'];
  reason?: string;
  result?: McpToolResult;
  heldMessage?: {
    version: 1;
    machine: string;
    body: DurableAgentCall;
    target: { projectPath: string; identity: string; namespace: string };
    authorityHash: string;
    expiresAt: string;
  };
}

function validHeldRecord(record: ReceiverDelivery): boolean {
  const held = record.heldMessage;
  if (held === undefined) return true;
  if (!held || held.version !== 1 || !isMachineFingerprint(held.machine) || held.machine !== held.machine.toLowerCase()
    || typeof held.authorityHash !== 'string' || !/^[a-f0-9]{64}$/.test(held.authorityHash)
    || !held.target || [held.target.projectPath, held.target.identity, held.target.namespace].some(value => typeof value !== 'string' || !value || value.includes('\0'))
    || !Number.isFinite(Date.parse(record.createdAt)) || !Number.isFinite(Date.parse(held.expiresAt)) || !held.body || held.body.tool !== 'send_message' || held.body.group || held.body.wake
    || !held.body.heldMessage || held.body.heldMessage.version !== 1 || !Number.isFinite(Date.parse(held.body.heldMessage.issuedAt))
    || !held.body.args || held.body.args.hold_if_sleeping !== true || typeof held.body.args.message !== 'string' || !held.body.args.message
    || typeof held.body.callId !== 'string' || !held.body.callId || held.body.callId.length > 200
    || !held.body.from || typeof held.body.from.agentId !== 'string' || !held.body.from.agentId || held.body.from.agentId.includes('@')
    || typeof held.body.to !== 'string' || !held.body.to || held.body.to.includes('@') || !held.body.epoch
    || typeof held.body.epoch.sender !== 'string' || typeof held.body.epoch.receiver !== 'string'
    || Buffer.byteLength(JSON.stringify(held.body)) > 512 * 1024 || agentCallPayloadHash(held.body) !== record.payloadHash
    || Date.parse(held.expiresAt) > Date.parse(record.createdAt) + 24 * 60 * 60_000
    || Date.parse(held.expiresAt) > Date.parse(held.body.heldMessage.issuedAt) + 24 * 60 * 60_000
    || !['claimed', 'retry_later'].includes(record.state)) return false;
  return record.key === `${held.machine}/${deliveryHash({ sender: held.body.epoch.receiver, receiver: held.body.epoch.sender })}/${held.body.callId}`;
}

function validHeldCallIdentity(record: ReceiverDelivery): boolean {
  const identity = record.heldCall;
  if (identity === undefined) return true;
  return !!identity && [identity.callerId, identity.targetId].every(id => typeof id === 'string' && !!id && id.length <= 200 && !id.includes('@'))
    && Number.isFinite(Date.parse(record.createdAt)) && Number.isFinite(Date.parse(identity.expiresAt))
    && Date.parse(identity.expiresAt) <= Date.parse(record.createdAt) + 24 * 60 * 60_000
    && Object.keys(identity).every(key => ['callerId', 'targetId', 'expiresAt'].includes(key))
    && (!record.heldMessage || identity.callerId === record.heldMessage.body.from.agentId
      && identity.targetId === record.heldMessage.body.to && identity.expiresAt === record.heldMessage.expiresAt);
}

export interface DeliveryFile {
  version: 1;
  outbox: DeliveryOutboxItem[];
  inbox: ReceiverDelivery[];
  deliveries: SenderDelivery[];
}

const empty = (): DeliveryFile => ({ version: 1, outbox: [], inbox: [], deliveries: [] });

/** Stable hashes also reject a reused id whose arguments changed key order only. */
export function deliveryHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function boundedDeliveryResult(result: McpToolResult): McpToolResult {
  if (Buffer.byteLength(JSON.stringify(result)) <= DELIVERY_MAX_RESULT_BYTES) return result;
  return {
    content: [{ type: 'text', text: 'The receiving tool returned an answer too large to retain. Query the target separately for its output; this receipt does not prove model execution.' }],
    ...(result.isError && { isError: true }),
  };
}

export class DeliveryStoreError extends Error {
  constructor(public readonly code: 'delivery_store_unreadable' | 'delivery_store_full', message: string) { super(message); }
}

function copyRecord<T>(record: T | undefined): T | undefined {
  return record === undefined ? undefined : structuredClone(record);
}

// Read the latest commit on each call, including after authorization or transport
// yields. Only detached records and scalar results can leave the store.
function deliveryQueries(snapshot: () => DeliveryFile) {
  return {
    sender(callId: string) {
      return copyRecord(snapshot().deliveries.find(r => r.callId === callId));
    },
    keyedCallId(sourceKey: string) {
      return snapshot().deliveries.find(r => r.idempotencyKeyHash === sourceKey || r.callId === sourceKey)?.callId;
    },
    ownedSender(callerId: string, callId: string) {
      return copyRecord(snapshot().deliveries.find(r => r.callId === callId && r.callerId === callerId));
    },
    receiver(key: string) {
      return copyRecord(snapshot().inbox.find(r => r.key === key));
    },
    queued(callId: string) {
      return copyRecord(snapshot().outbox.find(item => item.id === callId));
    },
    hasWaiting(machine: string, lane?: string) {
      return snapshot().outbox.some(item => item.machine === machine && (lane === undefined || deliveryLane(item.body) === lane));
    },
    waitingFor(machine: string, kind: 'all' | 'held' = 'all') {
      const items = snapshot().outbox.filter(item => item.machine === machine && (kind === 'all' || item.body.heldMessage));
      return items.length ? structuredClone(items) : [];
    },
    heldIssueTimes(machine: string) {
      const times: number[] = [];
      for (const item of snapshot().outbox) {
        if (item.machine === machine && item.body.heldMessage) times.push(Date.parse(item.body.heldMessage.issuedAt));
      }
      return times;
    },
    nextWaiting(machine: string, deferred: ReadonlySet<string>, heldDeferred: ReadonlySet<string>) {
      // A deferred hold blocks later ordinary input in its lane, but another
      // held message may pass it. Only holds still in the current queue count.
      const heldLanes = new Set<string>();
      for (const item of snapshot().outbox) {
        if (item.machine !== machine) continue;
        const lane = deliveryLane(item.body);
        if (heldDeferred.has(item.id)) {
          heldLanes.add(lane);
          continue;
        }
        if (deferred.has(lane) || (!item.body.heldMessage && heldLanes.has(lane))) continue;
        return structuredClone(item);
      }
    },
    pendingFailures() {
      const pending = snapshot().deliveries.filter(r => r.failureNotified === false);
      return pending.length ? structuredClone(pending) : [];
    },
    hasPendingFailures() {
      return snapshot().deliveries.some(r => r.failureNotified === false);
    },
  };
}

export function readDeliveries(store: AnnexDeliveryStore) {
  return store.queries ?? deliveryQueries(() => store.get());
}

export interface AnnexDeliveryStore {
  readonly queries?: ReturnType<typeof deliveryQueries>;
  get(): DeliveryFile;
  update(change: (file: DeliveryFile) => void, now?: number, precondition?: SettingsCommitPrecondition): Promise<void>;
  clearForTesting(): Promise<void>;
}

/**
 * Never evict a live dedupe record to make room: refuse new work instead.
 * The committed snapshot is published only after the atomic write resolves.
 */
export function createAnnexDeliveryStore(filename = 'annex-agent-outbox.json'): AnnexDeliveryStore {
  let loadError: unknown;
  const store = createSettingsStore<DeliveryFile>(filename, empty(), (raw) => {
    if (raw.version === 1 && Array.isArray(raw.items)) {
      const outbox = raw.items as DeliveryOutboxItem[];
      raw = {
        version: 1, outbox, inbox: [],
        deliveries: outbox.map((item): SenderDelivery => ({
          callId: item.id, callerId: item.body.from.agentId, targetId: `${item.body.to}@${item.machine}`, tool: item.body.tool,
          state: 'queued', queuedAt: item.queuedAt, updatedAt: item.queuedAt, attempts: 0,
          payloadHash: deliveryHash({ from: item.body.from.agentId, to: item.body.to, tool: item.body.tool, args: item.body.args }),
        })),
      };
    }
    if (raw.version !== 1 || !Array.isArray(raw.outbox) || !Array.isArray(raw.inbox) || !Array.isArray(raw.deliveries)) throw new Error('Invalid delivery store');
    const file = raw as unknown as DeliveryFile;
    if (file.inbox.some((r) => !r || typeof r.key !== 'string' || typeof r.payloadHash !== 'string' || !Number.isFinite(Date.parse(r.updatedAt)) || !['claimed', 'delivered', 'refused', 'retry_later', 'indeterminate'].includes(r.state) || !validHeldRecord(r) || !validHeldCallIdentity(r))
      || file.deliveries.some((r) => !r || typeof r.callId !== 'string' || typeof r.payloadHash !== 'string' || !Number.isFinite(Date.parse(r.updatedAt)))
      || file.outbox.some((r) => !r || typeof r.id !== 'string' || !r.body || r.body.callId !== r.id || typeof r.machine !== 'string' || !Number.isFinite(Date.parse(r.queuedAt))
        || !validHeldMessageApprovalFields(r)
        || r.heldCancellation !== undefined && (r.heldCancellation !== true || !r.body.heldMessage)
        || r.heldCancellationReason !== undefined && (!r.heldCancellation || !['sender_cancelled', 'authorization_revoked', 'held_message_expired'].includes(r.heldCancellationReason))
        || r.body.heldMessage && (!r.heldSender || [r.heldSender.projectPath, r.heldSender.identity, r.heldSender.namespace].some(value => typeof value !== 'string' || !value || value.includes('\0'))))) throw new Error('Invalid delivery records');
    return file;
  }, {
    atomic: true, mode: 0o600, rollBackFailedSaves: true,
    onLoad: (result) => {
      if ('error' in result && (result.error as NodeJS.ErrnoException)?.code !== 'ENOENT') loadError = result.error;
      if ('raw' in result) {
        const parsed: unknown = JSON.parse(result.raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          loadError = new Error('Invalid delivery store root');
          return;
        }
        const raw = parsed as Record<string, unknown>;
        if (Buffer.byteLength(result.raw) > DELIVERY_MAX_BYTES || raw.version !== 1
          || (!Array.isArray(raw.items) && (!Array.isArray(raw.outbox) || !Array.isArray(raw.inbox) || !Array.isArray(raw.deliveries)))) {
          loadError = new Error('Incomplete delivery store');
        }
      }
    },
  });
  let committed: DeliveryFile | undefined;
  let lock: Promise<void> = Promise.resolve();
  const snapshot = (): DeliveryFile => {
    if (!committed) {
      const loaded = store.get();
      if (loadError) throw new DeliveryStoreError('delivery_store_unreadable', 'The durable delivery store is unreadable. No calls were run; repair or restore the store before retrying.');
      committed = structuredClone(loaded);
    }
    return committed;
  };
  const get = () => structuredClone(snapshot());
  return {
    get,
    queries: deliveryQueries(snapshot),
    update(change, now = Date.now(), precondition) {
      const task = lock.catch(() => {}).then(async () => {
        const file = get();
        const waiting = new Set(file.outbox.map((i) => i.id));
        file.inbox = file.inbox.filter((r) => now - Date.parse(r.updatedAt) < DELIVERY_RETENTION_MS);
        file.deliveries = file.deliveries.filter((r) => waiting.has(r.callId) || r.failureNotified === false || now - Date.parse(r.updatedAt) < DELIVERY_RETENTION_MS);
        for (const record of file.inbox) if (record.heldCall && Date.parse(record.heldCall.expiresAt) <= now) delete record.heldCall;
        change(file);
        // Reserve space for each in-flight outcome, so accepting a call cannot
        // consume the capacity needed to durably finish an earlier one.
        const reserved = file.inbox.filter((r) => r.state === 'claimed' || r.state === 'retry_later' && !!r.heldMessage).length * DELIVERY_MAX_RESULT_BYTES;
        // Match settings-store's on-disk encoding, not its smaller compact form.
        if (file.inbox.length + file.deliveries.length > DELIVERY_MAX_RECORDS || Buffer.byteLength(JSON.stringify(file, null, 2)) + reserved > DELIVERY_MAX_BYTES) {
          throw new DeliveryStoreError('delivery_store_full', 'The durable delivery store is full. Existing receipts are retained; retry after they expire.');
        }
        await store.save(file, precondition);
        committed = structuredClone(file);
      });
      lock = task;
      return task;
    },
    async clearForTesting() {
      await lock.catch(() => {});
      await store.save(empty());
      committed = empty();
      loadError = undefined;
    },
  };
}

export function deliveryFailure(status: SenderDelivery): AnnexDeliveryFailure | undefined {
  if (status.state !== 'refused' && status.state !== 'expired' && status.state !== 'indeterminate') return undefined;
  const { callId, callerId, targetId, tool, state, queuedAt, updatedAt, attempts, reason } = status;
  return { callId, callerId, targetId, tool, state, queuedAt, updatedAt, attempts, ...(reason && { reason }) };
}
