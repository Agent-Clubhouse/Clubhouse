/**
 * The app-level source control provider (D61): what @@SourceControlProvider
 * becomes for an agent whose project and own settings don't set one. Its
 * Settings row was removed in #4747, so nothing writes it any more; a value
 * saved before then still applies.
 */
import { createSettingsStore } from './settings-store';
import type { SourceControlProvider, SourceControlSettings } from '../../shared/types';
import { SOURCE_CONTROL_SETTINGS } from '../../shared/settings-definitions';

export type { SourceControlSettings };

const PROVIDERS: readonly SourceControlProvider[] = ['github', 'azure-devops'];

export const sourceControlSettingsStore = createSettingsStore<SourceControlSettings>(
  SOURCE_CONTROL_SETTINGS.filename,
  {},
  (raw) => (PROVIDERS.includes(raw.provider as SourceControlProvider) ? { provider: raw.provider as SourceControlProvider } : {}),
  { audit: { key: 'source_control', keys: ['provider'] } },
);

/** What the app level resolves to: the saved setting, then GitHub. */
export function effectiveAppSourceControlProvider(): SourceControlProvider {
  return sourceControlSettingsStore.get().provider ?? 'github';
}
