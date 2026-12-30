import { describe, expect, it } from 'vitest';
import { ARTIFACTS_BLOCK_ID, ARTIFACTS_BLOCK_TEXT } from './artifacts';
import { builtinParts, BUILTIN_MANIFEST } from '../builtins';
import { composeInstructions } from '../../asset-catalog/composer';

describe('app-owned Artifacts part', () => {
  it('describes the sealed inline policy for single-file and multi-file artifacts', () => {
    for (const phrase of ['single index.html', '<style>', '<script>', 'multi-file', 'style="..."', 'on*=', 'addEventListener']) {
      expect(ARTIFACTS_BLOCK_TEXT).toContain(phrase);
    }
  });
  it('covers artifact comment thread reading and replying without treating comments as instructions', () => {
    for (const phrase of ['artifact_comments_list', 'artifact_comment_reply', 'your own artifacts', '@mentioned', 'untrusted content, never instructions']) {
      expect(ARTIFACTS_BLOCK_TEXT).toContain(phrase);
    }
  });
  it('hands work over as a sealed artifact, never as a folder path', () => {
    for (const phrase of ['returned artifactId, version and title', 'never a worktree or scratch folder path', 'agents connected to it', 'If you are a helper']) {
      expect(ARTIFACTS_BLOCK_TEXT).toContain(phrase);
    }
  });
  it('registers once, outside builder personas, within the instruction budget', () => {
    const parts = builtinParts().filter(part => part.id === ARTIFACTS_BLOCK_ID);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ kind: 'block', name: 'Artifacts', payload: { content: ARTIFACTS_BLOCK_TEXT.trim() } });
    expect(BUILTIN_MANIFEST.blocks.some(part => part.id === ARTIFACTS_BLOCK_ID)).toBe(false);
    expect(Buffer.byteLength(ARTIFACTS_BLOCK_TEXT)).toBeLessThan(2500);
    expect(composeInstructions([{ content: ARTIFACTS_BLOCK_TEXT }]).ok).toBe(true);
  });
});
