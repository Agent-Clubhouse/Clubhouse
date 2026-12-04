import { expect, it } from 'vitest';
import { remoteLargeSaveUnavailableReason, WINDOWS_METADATA_RESTORE_FIELDS, WINDOWS_METADATA_RESTORE_MISMATCH } from './annex-files';

it.each(WINDOWS_METADATA_RESTORE_FIELDS)('gives specific safe help for a Windows %s restore mismatch', (field) => {
  const reason = `${WINDOWS_METADATA_RESTORE_MISMATCH}_${field}`;
  const help = remoteLargeSaveUnavailableReason(reason);
  expect(help).toContain(`(${field})`);
  expect(help).toContain('The original file was not replaced.');
  expect(help).toContain('Save it with an editor on the Windows host.');
});

it('keeps legacy mismatch help and never echoes unrecognized descriptor suffixes', () => {
  const legacy = 'The Windows host could not preserve every visible permission and attribute';
  expect(remoteLargeSaveUnavailableReason(WINDOWS_METADATA_RESTORE_MISMATCH)).toBe(legacy);
  const privateData = 'S-1-5-PRIVATE-SID-AND-ACL-BYTES';
  expect(remoteLargeSaveUnavailableReason(`${WINDOWS_METADATA_RESTORE_MISMATCH}_${privateData}`)).toBe(legacy);
  expect(remoteLargeSaveUnavailableReason(`${WINDOWS_METADATA_RESTORE_MISMATCH}_owner_${privateData}`)).toBe(legacy);
});
