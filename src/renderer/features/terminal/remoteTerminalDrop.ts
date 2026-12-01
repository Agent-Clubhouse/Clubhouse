import { TERMINAL_FILE_DROP_LIMITS as LIMIT, hasTerminalDropControl, type TerminalDropReceipt } from '../../../shared/terminal-file-drop';
export type TerminalDropApi = Pick<Window['clubhouse']['annexClient'], 'terminalDropCapture' | 'terminalDropBegin' | 'terminalDropChunk' | 'terminalDropCommit' | 'terminalDropStatus'>;
function check(current: () => boolean) { if (!current()) throw new Error('terminal_drop_view_retired'); }
function base64(bytes: Uint8Array): string {
  let binary = ''; for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}
/** Never asks Electron for controller paths. Captures authority before the first file read/hash await. */
export async function uploadTerminalDrop(api: TerminalDropApi, host: string, terminal: string, files: File[], current: () => boolean,
  committing: (operation: string) => void): Promise<TerminalDropReceipt> {
  check(current);
  if (!files.length || files.length > LIMIT.files || files.some(file => !file.name || file.name.length > 255 || hasTerminalDropControl(file.name)
    || /[\\/]/.test(file.name) || /^\.+$/.test(file.name) || !Number.isSafeInteger(file.size) || file.size > LIMIT.fileBytes)
    || files.reduce((sum, file) => sum + file.size, 0) > LIMIT.batchBytes) throw new Error('terminal_drop_invalid_files');
  const intent = await api.terminalDropCapture(host, terminal); check(current);
  const buffers: ArrayBuffer[] = [], manifest = [];
  for (const file of files) {
    const buffer = await file.arrayBuffer(); check(current);
    if (buffer.byteLength !== file.size) throw new Error('terminal_drop_file_changed');
    const digest = await crypto.subtle.digest('SHA-256', buffer); check(current);
    buffers.push(buffer); manifest.push({ name: file.name, bytes: buffer.byteLength, digest: Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('') });
  }
  const admission = await api.terminalDropBegin(host, terminal, intent, { version: 1, files: manifest }); check(current);
  for (let index = 0; index < buffers.length; index++) {
    const bytes = new Uint8Array(buffers[index]);
    for (let offset = 0; offset < bytes.length; offset += LIMIT.chunkBytes) {
      check(current); await api.terminalDropChunk(host, admission, index, offset, base64(bytes.subarray(offset, offset + LIMIT.chunkBytes))); check(current);
    }
  }
  check(current); committing(admission.operation);
  // This POST happens once. After it starts, any uncertain reply must use only the status GET.
  return api.terminalDropCommit(host, admission);
}
