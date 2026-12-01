/** Host-owned OS state; an active blocker is not a promise of remote reachability. */
export interface HostAvailability {
  version: 1;
  revision: string;
  platform: string;
  keepAwake: { supported: boolean; requested: boolean; active: boolean | null };
  startAtLogin: {
    supported: boolean;
    openAtLogin: boolean | null;
    effective: boolean | null;
    status: 'enabled' | 'disabled' | 'requires-approval' | 'not-found' | 'unknown' | 'unavailable' | 'unsupported';
  };
}

export interface HostAvailabilityChange {
  version: 1;
  expectedRevision: string;
  key: 'keepAwake' | 'startAtLogin';
  value: boolean;
}
export interface HostAvailabilityResult {
  outcome: 'applied' | 'unchanged' | 'unconfirmed';
  availability: HostAvailability;
  reason?: 'os-approval-required' | 'os-state-unconfirmed' | 'os-change-unconfirmed';
}
/** Local is an explicit human selection, never a fallback for a remote host. */
export type HostAvailabilityTarget = { kind: 'local' } | { kind: 'remote'; fingerprint: string };
export function parseHostAvailabilityTarget(raw: unknown): HostAvailabilityTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (v.kind === 'local' && Object.keys(v).length === 1) return { kind: 'local' };
  if (v.kind === 'remote' && Object.keys(v).length === 2 && typeof v.fingerprint === 'string' && v.fingerprint.length > 0 && v.fingerprint.length <= 256) {
    return { kind: 'remote', fingerprint: v.fingerprint };
  }
  return null;
}
export function parseHostAvailabilityChange(raw: unknown): HostAvailabilityChange | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (Object.keys(v).length !== 4 || Object.keys(v).some(key => !['version', 'expectedRevision', 'key', 'value'].includes(key)) || v.version !== 1 || typeof v.expectedRevision !== 'string'
    || !/^[a-f0-9]{64}$/.test(v.expectedRevision) || !['keepAwake', 'startAtLogin'].includes(v.key as string)
    || typeof v.value !== 'boolean') return null;
  return { version: 1, expectedRevision: v.expectedRevision, key: v.key as HostAvailabilityChange['key'], value: v.value };
}

export function isHostAvailability(raw: unknown): raw is HostAvailability {
  if (!raw || typeof raw !== 'object') return false;
  const v = raw as HostAvailability;
  const nullableBoolean = (x: unknown) => x === null || typeof x === 'boolean';
  return v.version === 1 && typeof v.revision === 'string' && /^[a-f0-9]{64}$/.test(v.revision)
    && ['darwin', 'win32', 'linux', 'unsupported'].includes(v.platform)
    && !!v.keepAwake && typeof v.keepAwake.supported === 'boolean' && typeof v.keepAwake.requested === 'boolean' && nullableBoolean(v.keepAwake.active)
    && !!v.startAtLogin && typeof v.startAtLogin.supported === 'boolean' && nullableBoolean(v.startAtLogin.openAtLogin)
    && nullableBoolean(v.startAtLogin.effective) && ['enabled', 'disabled', 'requires-approval', 'not-found', 'unknown', 'unavailable', 'unsupported'].includes(v.startAtLogin.status);
}
