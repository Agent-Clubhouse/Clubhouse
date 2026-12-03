/** Public wire samples only; no listener, transfer, extraction or production capability is enabled here. */
import { expect, it } from 'vitest';
import fixture from '../../../test/fixtures/annex-mobile/received-artifact-previews-v1.json';
import { RECEIVED_ARTIFACT_PREVIEW_LIMITS, RECEIVED_ARTIFACT_PREVIEW_ROUTES, ZIP_LISTING_CAPS, type ZipListingPreview } from '../../shared/received-artifact-previews';
import { isArtifactId } from '../../shared/handoff-artifacts';

it('publishes guarded route discovery and existing text/binary/image caps without enabling a production capability', () => {
  expect(fixture.implementation).toBe('contract-only');
  expect(fixture.capabilities.receivedArtifacts).toEqual({ version: 1, enabled: true, listPath: RECEIVED_ARTIFACT_PREVIEW_ROUTES.list,
    contentPath: RECEIVED_ARTIFACT_PREVIEW_ROUTES.content, previewStagingMaxBytes: RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes });
  expect(fixture.capabilities.richContent.maximumBytes).toBe(RECEIVED_ARTIFACT_PREVIEW_LIMITS.binaryBytes);
  expect(fixture.capabilities.richContent.zipListing).toEqual({ version: 1, caps: ZIP_LISTING_CAPS });
  expect(fixture.legacyCapabilities).not.toHaveProperty('receivedArtifacts');
  expect(fixture.legacyCapabilities.richContent).not.toHaveProperty('zipListing');
  expect(fixture.requests.artifact.path).toBe(RECEIVED_ARTIFACT_PREVIEW_ROUTES.content.replace('{id}', fixture.inbox.artifacts[0].id));
});

it('keeps the host inbox separate from conversations and omits ownership secrets and paths', () => {
  for (const row of fixture.inbox.artifacts) {
    expect(isArtifactId(row.id)).toBe(true);
    expect(Object.keys(row).sort()).toEqual(['expiresAt', 'id', 'name', 'previewAvailable', ...(row.previewAvailable ? [] : ['previewUnavailableReason']), 'reportedType', 'size', 'state'].sort());
  }
  expect(fixture.inbox.artifacts[1]).toMatchObject({ previewAvailable: false, previewUnavailableReason: 'preview_staging_limit' });
  expect(fixture.previews.overStagingCap.size).toBe(RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes + 1);
  expect(fixture.previews.overStagingCap).not.toHaveProperty('base64');
  expect(fixture.previews.overStagingCap).not.toHaveProperty('typeMismatch');
  expect(fixture.previews.overStagingCap).not.toHaveProperty('mimeType');
});

it('keeps text literal and binary complete, with sniffed mismatch and over-limit metadata explicit', () => {
  for (const key of ['text', 'html', 'markdown'] as const) {
    const value = fixture.previews[key];
    expect(Buffer.byteLength(value.text)).toBe(value.size);
    expect(value.size).toBeLessThanOrEqual(RECEIVED_ARTIFACT_PREVIEW_LIMITS.textBytes);
  }
  for (const key of ['image', 'pdf'] as const) {
    const value = fixture.previews[key], bytes = Buffer.from(value.base64, 'base64');
    expect(bytes.toString('base64')).toBe(value.base64);
    expect(bytes.length).toBe(value.size);
    expect(bytes.length).toBeLessThanOrEqual(RECEIVED_ARTIFACT_PREVIEW_LIMITS.binaryBytes);
  }
  expect(fixture.previews.sniffMismatch).toMatchObject({ kind: 'image', name: 'claimed.zip', reportedType: 'binary', typeMismatch: true });
  expect(fixture.previews.binaryTooLarge).toMatchObject({ tooLarge: true, previewUnavailableReason: 'binary_preview_limit' });
  expect(fixture.previews.binaryTooLarge).not.toHaveProperty('base64');
});

it.each(fixture.zipCases)('publishes bounded central-directory sample $name for both content surfaces', sample => {
  const bytes = Buffer.from(sample.source.base64, 'base64');
  expect(bytes.toString('base64')).toBe(sample.source.base64);
  expect(bytes.subarray(0, 2).toString()).toBe('PK');
  expect(sample.surfaces).toEqual(['chat', 'artifact', 'desktop']);
  if (sample.response.status === 422) {
    expect(sample.response.json).toMatchObject({ error: 'zip_preview_unavailable' });
    expect(sample.artifactResponse).toEqual(sample.response);
    expect(sample.response.json).not.toHaveProperty('entries');
    return;
  }
  const value = sample.response.json as unknown as ZipListingPreview;
  expect(value.kind).toBe('zip');
  expect(value.size).toBe(bytes.length);
  expect(value.caps).toEqual(ZIP_LISTING_CAPS);
  expect(value.entries.length).toBe(Math.min(value.entryCount, ZIP_LISTING_CAPS.maxEntries));
  expect(value.truncated).toBe(value.entryCount > ZIP_LISTING_CAPS.maxEntries);
  for (const entry of value.entries) {
    expect(Buffer.byteLength(entry.name)).toBeLessThanOrEqual(ZIP_LISTING_CAPS.maxNameBytes);
    expect(Number.isSafeInteger(entry.compressedSize) && entry.compressedSize >= 0).toBe(true);
    expect(Number.isSafeInteger(entry.uncompressedSize) && entry.uncompressedSize >= 0).toBe(true);
  }
  expect(sample.artifactResponse.json).toEqual({ ...value, reportedType: 'zip', typeMismatch: false });
});

it('reports traversal names as inert literal text and demonstrates truncation without extraction', () => {
  const traversal = fixture.zipCases.find(row => row.name === 'traversal-names')!.response.json as unknown as ZipListingPreview;
  expect(traversal.entries.map(row => row.name)).toEqual(['../outside.txt', '/absolute.txt', 'C:\\not-a-destination.txt']);
  const many = fixture.zipCases.find(row => row.name === 'oversized-listed-count')!.response.json as unknown as ZipListingPreview;
  expect(many).toMatchObject({ entryCount: 1001, truncated: true });
  expect(many.entries).toHaveLength(1000);
});

it('does not disclose artifact identity or bytes on expiry, decline, invisibility or revocation', () => {
  for (const value of Object.values(fixture.errors)) expect(Object.keys(value.json)).toEqual(['error']);
  expect(fixture.errors.expired).toEqual(fixture.errors.declined);
  expect(fixture.errors.declined).toEqual(fixture.errors.invisible);
  expect(fixture.errors.invisible).toEqual(fixture.errors.ownerChanged);
  expect(fixture.errors.notReady).toEqual({ status: 409, json: { error: 'artifact_not_ready' } });
  expect(fixture.errors.revokedAfterRead).toEqual({ status: 403, json: { error: 'authorization_revoked' } });
});
