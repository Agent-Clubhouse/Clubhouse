/** Local plain-export preview only; never authorizes a remote or agent-tool delete. */
export const LEGACY_IGNORED_LIST_LIMITS = { entries: 100_000, wallMs: 15_000, namedFiles: 20, folders: 10, namedFileBytes: 64 * 1024 } as const;
export const LEGACY_IGNORED_LIST_REFUSAL = 'too many ignored files to list; nothing was deleted';
export interface LegacyIgnoredSummary {
  files: number; folders: number;
  namedFiles: string[]; moreNamedFiles: number;
  folderNames: string[]; moreFolders: number;
  otherFiles: number;
}
export interface LegacyPatchExportPreview { reference: string; ignored: LegacyIgnoredSummary }
