/** Safe failures shared by native artifact IO and its pinned transport adapter. */
import type { ArtifactFailureCode } from '../../shared/handoff-artifacts';
export type ArtifactFailure = ArtifactFailureCode;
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
