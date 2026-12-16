/**
 * One human click becomes: review, a single submit, a bounded wait for the host's receipt. A lost
 * reply never submits again. The caller keeps the returned `operation` and may only ask for its status.
 */
export interface ReviewedAdmission { operation: string; admission: string }
export interface ReviewedReceipt { state: 'pending' | 'settled'; applied: boolean | null; error?: string }

/** `posted` says whether the host may already have acted, so the caller can word the failure. */
export class ReviewedOperationError extends Error {
  readonly telemetryName = 'ReviewedOperationError';
  constructor(readonly posted: boolean, readonly admission?: ReviewedAdmission, readonly code?: string) { super(posted ? 'outcome_unconfirmed' : 'not_admitted'); }
}
/** The host's coded refusal inside an IPC error message, or undefined. Nothing else from the message is kept. */
export const refusalCode = (error: unknown): string | undefined =>
  (error instanceof Error ? error.message : '').match(/\b(?:agent_icon|folder_setting|checkpoint|agent_instructions|agent_provider_skills|agent_provider_mcp|agent_permissions|managed_setup|managed_parts|managed_templates|managed_skills|managed_mcps)_[a-z_]{1,80}\b/)?.[0];

export async function runReviewedOperation<A extends ReviewedAdmission, R extends ReviewedReceipt>(steps: {
  review(): Promise<A>;
  submit(admission: A): Promise<R>;
  status(operation: string): Promise<R>;
  /** False once the host, pairing or window lifetime changed. Nothing further is sent. */
  current(): boolean;
  admitted(admission: A): void;
  waitMs?: number;
}): Promise<{ admission: A; receipt: R }> {
  let admission: A | undefined;
  try {
    admission = await steps.review();
    if (!steps.current()) throw new ReviewedOperationError(false);
    steps.admitted(admission);
  } catch (error) { throw error instanceof ReviewedOperationError ? error : new ReviewedOperationError(false, undefined, refusalCode(error)); }
  try {
    let receipt = await steps.submit(admission);
    for (let attempt = 0; attempt < 4 && receipt.state === 'pending'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, steps.waitMs ?? 150));
      if (!steps.current()) throw new ReviewedOperationError(true, admission);
      receipt = await steps.status(admission.operation);
    }
    return { admission, receipt };
  } catch { throw new ReviewedOperationError(true, admission); }
}

/** Plain, host-neutral wording for a receipt. Raw host codes and paths are never shown. */
export function describeRefusal(code: string | undefined, noun: string): string {
  if (code === 'managed_templates_connection_read_update_required') return 'Update Clubhouse on the other computer to change who can view connections.';
  return `The host did not accept the ${noun} change${reasonText(code)}. Read the current host state and choose again.`;
}
export function describeReceipt(receipt: ReviewedReceipt | undefined, noun: string): string {
  if (!receipt || receipt.state === 'pending') return `The original ${noun} change is pending on the host.`;
  if (receipt.applied === true) return `The host applied the ${noun} change.`;
  if (receipt.applied === false) return `The host did not apply the ${noun} change${reasonText(receipt.error)}.`;
  return `The host could not confirm the ${noun} change. It may or may not have been applied.`;
}
const REASONS: Record<string, string> = {
  stale: ' because it changed on the host after you read it',
  agent_running: ' because the agent is awake; sleep it first, as on the host',
  target_unavailable: ' because the host no longer has that target',
  no_image: ' because the agent has no image to remove',
  too_large: ' because the image is larger than the host accepts',
  invalid_image: ' because the host could not read the image',
  unsupported_image: ' because the host accepts only the cropped image',
  path_invalid: ' because the path is not an absolute path on the host',
  path_not_found: ' because that path does not exist on the host',
  not_a_directory: ' because that path on the host is not a folder',
  path_unreadable: ' because the host app cannot read that folder',
  path_changed: ' because the folder changed on the host while it was being saved',
  unchanged: ' because it already has that value',
  expired: ' because the review expired',
  authorization_revoked: ' because the pairing changed',
};
function reasonText(code?: string): string {
  if (!code) return '';
  if (code === 'checkpoint_busy') return ' because an agent is working in this folder; wait for it to finish';
  if (code === 'checkpoint_unavailable') return ' because that checkpoint action is no longer available';
  if (code === 'checkpoint_too_large') return ' because the checkpoint result exceeds the host response limit';
  if (code === 'agent_instructions_too_large') return ' because complete instructions must fit the host limit of 32 KiB';
  if (code === 'agent_instructions_read_retired' || code === 'agent_instructions_transport_retired') return ' because the original host or document connection changed';
  if (code === 'agent_provider_skills_read_retired' || code === 'agent_provider_skills_transport_retired') return ' because the original host or document connection changed';
  if (code === 'agent_provider_mcp_too_large') return ' because this definition is too large to edit remotely; edit it on that computer';
  if (code === 'agent_provider_mcp_linked_file') return ' because this editor refuses symbolic and hard links; edit it on that computer';
  if (code === 'agent_provider_mcp_invalid_toml') return ' because only valid edits to existing Codex MCP values are supported; keep unrelated settings, comments and formatting unchanged';
  if (code === 'agent_provider_mcp_missing_file') return ' because the Codex TOML file must already exist, as in the local editor';
  if (code === 'agent_provider_mcp_invalid_json') return ' because the replacement is not a valid MCP JSON definition';
  if (code === 'agent_provider_mcp_read_retired' || code === 'agent_provider_mcp_transport_retired') return ' because the original host or document connection changed';
  if (code === 'agent_permissions_too_large') return ' because the complete rules exceed the transport limit; edit them on that computer';
  if (code === 'agent_permissions_invalid_rules') return ' because allow and deny rules must be lists of strings';
  if (code === 'agent_permissions_read_retired' || code === 'agent_permissions_transport_retired') return ' because the original host or document connection changed';
  const reason = code.replace(/^(agent_icon|folder_setting|checkpoint|agent_instructions|agent_provider_skills|agent_provider_mcp|agent_permissions|managed_setup|managed_parts|managed_templates|managed_skills|managed_mcps)_/, '');
  return REASONS[reason] ?? '';
}
