import { expect, it, vi } from 'vitest';
import fixture from '../../../test/fixtures/annex-mobile/received-artifact-previews-v1.json';
import { RECEIVED_ARTIFACT_PREVIEW_LIMITS as LIMITS } from '../../shared/received-artifact-previews';
import type { ArtifactDetectedType } from '../../shared/handoff-artifacts';
import { readArtifactPreviewContent } from './artifact-preview-content';

const source = (data: Uint8Array, name = 'sample.bin', reportedType: ArtifactDetectedType = 'binary') => ({
  name, reportedType, size: data.length, current: vi.fn(), read: vi.fn(async (offset: number, length: number) => data.subarray(offset, offset + length)),
});
it.each(['text', 'html', 'markdown', 'image', 'pdf', 'sniffMismatch'] as const)('matches the public %s preview without trusting its suffix', async key => {
  const expected = fixture.previews[key];
  const bytes = 'text' in expected ? Buffer.from(expected.text) : Buffer.from(expected.base64, 'base64');
  const input = source(bytes, expected.name, expected.reportedType as ArtifactDetectedType);
  const { data, ...actual } = await readArtifactPreviewContent(input, 'phone');
  expect({ ...actual, ...(data && { base64: Buffer.from(data).toString('base64') }) }).toEqual(expected);
});

it('never reads or allocates the payload of an offer over the preview staging cap', async () => {
  const input = { ...source(new Uint8Array(), 'large.zip', 'zip'), size: LIMITS.stagingBytes + 1 };
  expect(await readArtifactPreviewContent(input, 'phone')).toEqual(fixture.previews.overStagingCap);
  expect(input.read).not.toHaveBeenCalled();
});

it('uses the phone binary cap before reading a whole PDF and retains the existing larger desktop cap', async () => {
  const size = LIMITS.binaryBytes + 1;
  const input = { ...source(new Uint8Array(), 'large.pdf'), size, read: vi.fn(async (offset: number, length: number) => {
    const bytes = Buffer.alloc(length); if (offset === 0) bytes.write('%PDF-1.4\n'); return bytes;
  }) };
  expect(await readArtifactPreviewContent(input, 'phone')).toEqual(fixture.previews.binaryTooLarge);
  expect(input.read.mock.calls.every(([, length]) => length <= 4096)).toBe(true);
  expect((await readArtifactPreviewContent(input, 'desktop')).data).toHaveLength(size);
});

it('keeps HTML source inert while the desktop rendered viewer is unavailable', async () => {
  const text = '<!doctype html><html><body><script>throw new Error("inert")</script></body></html>';
  const preview = await readArtifactPreviewContent(source(Buffer.from(text), 'sample.html', 'text'), 'desktop');
  expect(preview).toMatchObject({ kind: 'text', text, mimeType: 'text/html', previewUnavailableReason: 'html_preview_unavailable' });
});

it('cuts text at its byte cap without manufacturing a broken UTF-8 character', async () => {
  const data = Buffer.concat([Buffer.alloc(LIMITS.textBytes - 1, 'x'), Buffer.from('🙂tail')]);
  const preview = await readArtifactPreviewContent(source(data, 'sample.txt'), 'phone');
  expect(preview.truncated).toBe(true); expect(preview.text).toHaveLength(LIMITS.textBytes - 1);
  expect(preview.text).not.toContain('\ufffd');
});

it('refuses image canvases above the existing pixel cap and treats undecodable text as metadata', async () => {
  const image = Buffer.from(fixture.previews.image.base64, 'base64'); image.writeUInt32BE(10000, 16); image.writeUInt32BE(10000, 20);
  expect(await readArtifactPreviewContent(source(image, 'bomb.png'), 'phone')).toMatchObject({ kind: 'image', tooLarge: true, previewUnavailableReason: 'binary_preview_limit' });
  expect(await readArtifactPreviewContent(source(Buffer.from([0xff, 0xfe, 0xfd]), 'fake.txt'), 'phone')).toMatchObject({ kind: 'other', typeMismatch: true });
});

it('uses the shared ZIP listing without entry data or extraction', async () => {
  const sample = fixture.zipCases.find(row => row.name === 'traversal-names')!;
  expect(await readArtifactPreviewContent(source(Buffer.from(sample.source.base64, 'base64'), sample.source.name, 'zip'), 'phone')).toEqual(sample.artifactResponse.json);
});

it('discards a completed read after the original authority retires', async () => {
  let active = true;
  const input = { ...source(Buffer.from('secret'), 'private.txt', 'text'), current: () => { if (!active) throw new Error('authority_retired'); },
    read: async () => { active = false; return Buffer.from('secret'); } };
  await expect(readArtifactPreviewContent(input, 'phone')).rejects.toThrow('authority_retired');
});
