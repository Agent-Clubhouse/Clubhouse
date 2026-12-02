/** Safe failures shared by native artifact IO and its pinned transport adapter. */
export type ArtifactFailure = 'invalid' | 'unsafe_entry' | 'bounds_exceeded' | 'secret_blocked' | 'changed' | 'busy' | 'hash_mismatch' | 'interrupted' | 'cancelled' | 'refused' | 'filesystem_failed' | 'outcome_unknown' | 'transport_retired';
export class HandoffArtifactError extends Error {
  readonly findingClasses: string[];
  cleanupFailed = false;
  indeterminate: boolean;
  constructor(readonly code: ArtifactFailure, findings: readonly { rule: string }[] = []) {
    super(`artifact_${code}`); this.indeterminate = code === 'outcome_unknown'; this.findingClasses = [...new Set(findings.map(finding => finding.rule))].slice(0, 64);
  }
}
export function artifactFailure(error: unknown): HandoffArtifactError {
  return error instanceof HandoffArtifactError ? error : new HandoffArtifactError('filesystem_failed');
}
