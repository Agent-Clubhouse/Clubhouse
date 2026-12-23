/**
 * The app-level source control provider (D61): what @@SourceControlProvider
 * becomes for an agent whose project and own settings don't set one. Its
 * Settings row was removed in #4747, so nothing writes it any more; a value
 * saved before then still applies, also one that only the old Clubhouse Mode
 * settings have.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { app } from 'electron';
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

/** The value Clubhouse Mode kept, read on every call and never written. */
function clubhouseModeProvider(): SourceControlProvider | undefined {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'clubhouse-mode-settings.json'), 'utf-8')) as { sourceControlProvider?: SourceControlProvider } | null;
    return PROVIDERS.find((provider) => provider === saved?.sourceControlProvider);
  } catch {
    // telemetry-exempt: most profiles never had the file; one that can't be read counts as no choice
    return undefined;
  }
}

/** What the app level resolves to: the saved setting, then the old Clubhouse Mode one, then GitHub. */
export function effectiveAppSourceControlProvider(): SourceControlProvider {
  return sourceControlSettingsStore.get().provider ?? clubhouseModeProvider() ?? 'github';
}
