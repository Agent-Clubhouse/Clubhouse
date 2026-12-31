import type { UpdateSettings, UpdateStatus } from '../../../shared/types';

// Keep older IPC shapes distinct from an explicit applyAttempted flag.
export function idleUpdate() {
  return {
    state: 'idle',
    availableVersion: null,
    releaseNotes: null,
    releaseMessage: null,
    downloadProgress: 0,
    error: null,
    downloadPath: null,
    artifactUrl: null,
  } satisfies Omit<UpdateStatus, 'applyAttempted'>;
}

export function readyUpdate() {
  return {
    ...idleUpdate(),
    state: 'ready',
    availableVersion: '0.26.0',
    downloadProgress: 100,
    downloadPath: '/tmp/update.zip',
  } satisfies Omit<UpdateStatus, 'applyAttempted'>;
}

// The store, banner and What's New surfaces reset different additional fields.
export function initialUpdateState() {
  return {
    status: { ...idleUpdate(), applyAttempted: false } satisfies UpdateStatus,
    settings: {
      autoUpdate: true,
      lastCheck: null,
      dismissedVersion: null,
      lastSeenVersion: null,
    } satisfies Omit<UpdateSettings, 'previewChannel' | 'lastCheckError'>,
    dismissed: false,
  };
}
