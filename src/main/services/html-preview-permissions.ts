import { createHash, randomUUID } from 'crypto';
import { HTML_PREVIEW_LIMITS, type HtmlPreviewPermission } from '../../shared/html-preview';
import { createSettingsStore, peekStoredSettingsSync } from './settings-store';
import { auditChanged } from './settings-audit';
export interface HtmlPreviewScope {
  fileKey?: string;
  fileLabel: string;
  projectKey?: string;
  projectLabel?: string;
}
interface Choice extends HtmlPreviewPermission {
  key: string;
}
interface Preferences {
  version: 1;
  choices: Choice[];
}
const FILE = 'html-preview-settings.json';
const store = createSettingsStore<Preferences>(FILE, { version: 1, choices: [] });
export const htmlScopeHash = (values: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
const listeners = new Set<(id: string) => void>();
export const onHtmlPermissionRevoked = (listener: (id: string) => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
function read(): Preferences | undefined {
  const raw = peekStoredSettingsSync(FILE, { maxBytes: 256 * 1024 });
  if (raw === 'missing') return { version: 1, choices: [] };
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    raw.version !== 1 ||
    !Array.isArray(raw.choices) ||
    raw.choices.length > HTML_PREVIEW_LIMITS.permissions
  )
    return undefined;
  if (
    raw.choices.some(
      (value) =>
        !value ||
        typeof value !== 'object' ||
        !/^[a-f0-9-]{36}$/.test(value.id) ||
        !['file', 'project'].includes(value.scope) ||
        !/^[a-f0-9]{64}$/.test(value.key) ||
        typeof value.label !== 'string' ||
        value.label.length > 160 ||
        !Number.isFinite(value.createdAt),
    )
  )
    return undefined;
  return raw as unknown as Preferences;
}
export function listHtmlPreviewPermissions(): { choices: HtmlPreviewPermission[]; unavailable?: boolean } {
  const current = read();
  return current
    ? { choices: current.choices.map(({ id, scope, label, createdAt }) => ({ id, scope, label, createdAt })) }
    : { choices: [], unavailable: true };
}
export function htmlRememberedChoice(scope: HtmlPreviewScope): string | undefined {
  return read()?.choices.find((choice) =>
    choice.scope === 'file'
      ? !!scope.fileKey && choice.key === scope.fileKey
      : !!scope.projectKey && choice.key === scope.projectKey,
  )?.id;
}
export async function rememberHtmlPreview(scope: HtmlPreviewScope, kind: 'file' | 'project'): Promise<string> {
  const key = kind === 'file' ? scope.fileKey : scope.projectKey;
  if (!key) throw new Error('This file or project identity is unavailable. Use the per-view choice.');
  if (!read()) throw new Error('Saved HTML preview choices are unreadable. Use the per-view choice.');
  const choice: Choice = {
    id: randomUUID(),
    scope: kind,
    key,
    label: (kind === 'file' ? scope.fileLabel : scope.projectLabel || 'Project')
      .split('')
      .map((char) => (char.charCodeAt(0) < 32 ? ' ' : char))
      .join('')
      .slice(0, 160),
    createdAt: Date.now(),
  };
  await store.update((current) => {
    if (current.choices.some((item) => item.scope === kind && item.key === key)) return current;
    if (current.choices.length >= HTML_PREVIEW_LIMITS.permissions)
      throw new Error('Remove an old HTML preview choice in Settings first.');
    return { version: 1, choices: [...current.choices, choice] };
  });
  await auditChanged('app', 'html_preview');
  return read()!.choices.find((item) => item.scope === kind && item.key === key)!.id;
}
export async function revokeHtmlPreviewPermission(id: string): Promise<void> {
  if (!read()) throw new Error('Saved HTML preview choices are unreadable.');
  await store.update((current) => ({ ...current, choices: current.choices.filter((choice) => choice.id !== id) }));
  for (const listener of listeners) listener(id);
  await auditChanged('app', 'html_preview');
}
