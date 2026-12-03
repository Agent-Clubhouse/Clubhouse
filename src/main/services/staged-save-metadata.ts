/** Host-only metadata preparation seam shared by staged-save platform backends. */
export interface StagedSaveMetadataBackend {
  inspect(target: string): Promise<string>;
  prepare(source: string, stage: string, expected: {
    metadata?: string; originalVersion: string; stage: { dev: string; ino: string; identity?: string };
  }): Promise<void>;
}
