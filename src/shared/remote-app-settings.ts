/** Narrow app-settings surface; unknown keys never become arbitrary feature writes. */
export interface RemoteAppSettings {
  version: 1;
  revision: string;
  richChatContent: { stored: boolean | null; effective: boolean; source: 'saved' | 'default' | 'unreadable' };
  startup: { safeMode: boolean };
}

export interface RemoteAppSettingsPatch {
  version: 1;
  expectedRevision: string;
  richChatContent: boolean;
}

export function parseRemoteAppSettingsPatch(raw: unknown): RemoteAppSettingsPatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== 3 || value.version !== 1 || typeof value.expectedRevision !== 'string'
    || !/^[a-f0-9]{64}$/.test(value.expectedRevision) || typeof value.richChatContent !== 'boolean') return null;
  return { version: 1, expectedRevision: value.expectedRevision, richChatContent: value.richChatContent };
}
