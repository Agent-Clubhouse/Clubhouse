/** Local editor receipts. Resolved filesystem paths never cross this boundary. */
export interface LocalInstructionsView { text: string; token: string }
export type LocalInstructionsSave =
  | { status: 'saved'; view: LocalInstructionsView }
  | { status: 'stale' | 'read_retired' | 'not_applied' | 'unknown' | 'directory_created' };
export function isLocalInstructionsView(value: unknown): value is LocalInstructionsView {
  const v = value as LocalInstructionsView;
  return !!v && typeof v.text === 'string' && typeof v.token === 'string' && /^[a-f0-9]{64}$/.test(v.token);
}
