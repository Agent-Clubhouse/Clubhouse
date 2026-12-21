/** Compatibility exports for callers that publish an already-staged file. */
export {
  RENAME_RETRY_DELAYS_MS,
  renameWithRetry,
  renameSyncWithRetry,
  _setRenameSleepForTesting,
  _setRenameSyncSleepForTesting,
} from '../util/atomic-file';
