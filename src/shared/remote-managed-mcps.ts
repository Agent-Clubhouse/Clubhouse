import { isActionOn, isViewOf, managedPartReceiptCheck, partChangeFields, partFields, partViewFields, partWords, type ManagedPartReceipt, type ManagedPartTarget } from './remote-managed-parts';
import { isRevision, isHostOperationAdmission, type HostOperationAdmission } from './remote-host-operation';
import { MANAGED_SKILL_CONTROL_BYTES, isManagedSkillChange, isManagedSkillHeader, isSummaryOf, stagedSummaryFields, type ManagedSkillChange, type ManagedSkillHeader } from './remote-managed-payloads';
import { closedRecord, isString, listOf, nullable, oneOfText, optional, type Checked } from './shapes';
/** MCP content has native validation only; byte/session/expiry limits belong to staging admission. */
export const MANAGED_MCPS_PREFIX = 'managed_mcps';
export const MANAGED_MCP_CONTROL_BYTES = MANAGED_SKILL_CONTROL_BYTES;
const isTransport = oneOfText('stdio', 'http', 'sse');
/** Structural shape only, with no remote-only command/URL/argument/env count or byte cap. */
const isMcpContent = closedRecord({
  serverKey: isString, transport: isTransport, command: optional(isString), url: optional(isString), args: optional(listOf(isString)), envVars: optional(listOf(isString)),
});
export const isManagedMcpDraft = closedRecord({ ...partWords, content: isMcpContent });
export type ManagedMcpDraft = Checked<typeof isManagedMcpDraft>;
const isView = closedRecord({ ...partViewFields, part: nullable(closedRecord({ ...partFields, content: isMcpContent })) });
export type ManagedMcpView = Checked<typeof isView>;
export interface LocalManagedMcpView extends ManagedMcpView { readProof: string }
export const isManagedMcpView = (v: unknown, target: ManagedPartTarget): v is ManagedMcpView => isView(v) && isViewOf(v, target);
/** Until its content is fetched, an MCP server is named and changed on the wire as a skill is. */
export type ManagedMcpHeader = ManagedSkillHeader;
export const isManagedMcpHeader = isManagedSkillHeader;
export type ManagedMcpChange = ManagedSkillChange;
export const isManagedMcpChange = isManagedSkillChange;
const isLocalChange = closedRecord({ ...partChangeFields, draft: optional(isManagedMcpDraft), readProof: isRevision });
export type LocalManagedMcpChange = Checked<typeof isLocalChange>;
export const isLocalManagedMcpChange = (v: unknown): v is LocalManagedMcpChange => isLocalChange(v) && isActionOn(v, v.draft);
/** Matches native MCP normalization: empty argument/env lists are omitted, literal strings stay literal. */
export const cleanedManagedMcpDraft = (v: ManagedMcpDraft): ManagedMcpDraft => ({ name: v.name.trim(), description: v.description.trim(), content: {
  serverKey: v.content.serverKey, transport: v.content.transport,
  ...(v.content.command !== undefined && { command: v.content.command }), ...(v.content.url !== undefined && { url: v.content.url }),
  ...(v.content.args?.length && { args: [...v.content.args] }), ...(v.content.envVars?.length && { envVars: [...v.content.envVars] }),
} });
const isMcpSummary = closedRecord({ ...stagedSummaryFields, serverKey: isString, transport: isTransport });
export type ManagedMcpSummary = Checked<typeof isMcpSummary>;
export type ManagedMcpAdmission = HostOperationAdmission<ManagedMcpSummary>;
export type ManagedMcpReceipt = ManagedPartReceipt;
export const isManagedMcpAdmission = (v: unknown, change: ManagedMcpChange): v is ManagedMcpAdmission =>
  isHostOperationAdmission(v, isMcpSummary) && isSummaryOf(v.summary, change.action) && v.summary.stageDigest === change.stage?.digest;
export const isLocalManagedMcpAdmission = (v: unknown, change: LocalManagedMcpChange): v is ManagedMcpAdmission =>
  isHostOperationAdmission(v, isMcpSummary) && isSummaryOf(v.summary, change.action) && (!change.draft
    || v.summary.name === change.draft.name.trim() && v.summary.description === change.draft.description.trim()
      && v.summary.serverKey === change.draft.content.serverKey && v.summary.transport === change.draft.content.transport);
export const isManagedMcpReceipt = managedPartReceiptCheck(MANAGED_MCPS_PREFIX);
