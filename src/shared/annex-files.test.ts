import { expect, it } from 'vitest';
import { remoteLargeSaveUnavailableReason, WINDOWS_METADATA_RESTORE_FIELDS, WINDOWS_METADATA_RESTORE_MISMATCH, WINDOWS_SECURITY_CONTROL_BITS, windowsSecurityControlDiff, windowsMetadataRestoreDiagnostic } from './annex-files';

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

it('explains a native absent-DACL refusal without suggesting changed permissions', () => {
  const help = remoteLargeSaveUnavailableReason('unsupported_windows_absent_dacl');
  expect(help).toContain('absent DACL'); expect(help).toContain('The original file was not replaced.');
  expect(help).toContain('Save it with an editor on the Windows host.');
});

it.each(Object.entries(WINDOWS_SECURITY_CONTROL_BITS))('reports only changed %s presence, in either direction', (name, mask) => {
  expect(windowsSecurityControlDiff(0, mask)).toBe(`${name}=0>1`);
  expect(windowsSecurityControlDiff(0xffff, 0xffff ^ mask)).toBe(`${name}=1>0`);
  expect(windowsSecurityControlDiff(mask, mask)).toBe('');
});

it('bounds control diagnostics to the sixteen named bits and safe presence values', () => {
  expect(Object.values(WINDOWS_SECURITY_CONTROL_BITS).reduce((all, bit) => all | bit, 0)).toBe(0xffff);
  const controlDiff = windowsSecurityControlDiff(0xffff, 0);
  const reason = `${WINDOWS_METADATA_RESTORE_MISMATCH}_control[${controlDiff}]`;
  expect(windowsMetadataRestoreDiagnostic(reason)).toEqual({ field: 'control', controlDiff });
  expect(reason.length).toBeLessThanOrEqual(1024);
  expect(remoteLargeSaveUnavailableReason(reason)).toContain(controlDiff);
  expect(remoteLargeSaveUnavailableReason(reason)).toContain('The original file was not replaced.');
});

it('names the documented DACL and SACL inheritance/protection masks independently', () => {
  expect(windowsSecurityControlDiff(0x1500, 0x2a00)).toBe(
    'SE_DACL_AUTO_INHERIT_REQ=1>0,SE_SACL_AUTO_INHERIT_REQ=0>1,SE_DACL_AUTO_INHERITED=1>0,SE_SACL_AUTO_INHERITED=0>1,SE_DACL_PROTECTED=1>0,SE_SACL_PROTECTED=0>1',
  );
});

it.each([
  '', 'SE_DACL_PROTECTED=1>1', 'SE_DACL_PROTECTED=2>0', 'SE_FAKE_FLAG=1>0',
  'SE_DACL_PROTECTED=1>0,SE_DACL_PROTECTED=0>1', 'SE_DACL_PROTECTED=1>0,PRIVATE-SID-ACL-BYTES',
  'SE_DACL_PROTECTED=1>0]PRIVATE-SID-ACL-BYTES[', 'SE_DACL_PROTECTED=1>0,'.repeat(17),
])('rejects malformed or unbounded control diagnostics (%s)', controlDiff => {
  const reason = `${WINDOWS_METADATA_RESTORE_MISMATCH}_control[${controlDiff}]`;
  expect(windowsMetadataRestoreDiagnostic(reason)).toBeUndefined();
  expect(remoteLargeSaveUnavailableReason(reason)).toBe('The Windows host could not preserve every visible permission and attribute');
});
