import { expect, it } from 'vitest';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from './__test-utils__/delete-patch-fixture';
import { parseDeletePatchOutcome, parseDeletePatchPreview, parseDeletePatchSelection } from './delete-patch-wire';
it('accepts detached complete host review/outcome DTOs and preserves the original expiry', () => {
  const preview = deletePatchPreviewFixture(), original = parseDeletePatchPreview(preview), outcome = deletePatchOutcomeFixture(preview);
  expect(original).toEqual(preview); expect(parseDeletePatchOutcome(outcome, original)).toEqual(outcome);
  preview.deleteReview.items[0].target!.name = 'mutated'; outcome.artifacts[0].artifact.bytes = 100;
  expect(original.deleteReview.items[0].target!.name).toBe('Original'); expect(original.expiresAt).toBe(preview.expiresAt);
});
it('preserves fractional host expiry from the actual monotonic-to-wall review clock without rounding or extending it', () => {
  const value = deletePatchPreviewFixture('fractional', 1730000300000.25);
  expect(parseDeletePatchPreview(value).expiresAt).toBe(1730000300000.25);
});
it.each([null, [], true, 1, 'text', {}, { projectId: 'p', agentId: 'a', helpers: 'keep', force: true, destination: '/local' }])('refuses invalid or controller-path selection %j', value => {
  expect(() => parseDeletePatchSelection(value)).toThrow(); expect(() => parseDeletePatchPreview(value)).toThrow();
});
it.each(['target', 'extra-output', 'bytes', 'failed-check', 'mode', 'oversize'] as const)('refuses changed or unbounded review %s', reason => {
  const preview = deletePatchPreviewFixture();
  if (reason === 'target') preview.selection.agentId = 'other';
  if (reason === 'extra-output') preview.outputs.push(structuredClone(preview.outputs[0]));
  if (reason === 'bytes') preview.outputs[0].plain.bytes = 8 * 1024 ** 2 + 1;
  if (reason === 'failed-check') preview.deleteReview.items[0].target!.work!.checkError = 'inert error';
  if (reason === 'mode') preview.deleteReview.items[0].mode = 'delete';
  if (reason === 'oversize') preview.deleteReview.items[0].target!.name = 'x'.repeat(512 * 1024);
  expect(() => parseDeletePatchPreview(preview)).toThrow();
});
it.each(['generic-success', 'missing-ref', 'wrong-ref-bytes', 'wrong-target', 'no-publication', 'cache-unknown', 'gate-unknown'] as const)('cannot confirm completed with %s', reason => {
  const preview = deletePatchPreviewFixture(), outcome = deletePatchOutcomeFixture(preview);
  if (reason === 'generic-success') { delete outcome.targets; delete outcome.lifecycle; outcome.artifacts = []; }
  if (reason === 'missing-ref') outcome.artifacts.pop();
  if (reason === 'wrong-ref-bytes') outcome.artifacts[0].artifact.bytes++;
  if (reason === 'wrong-target') outcome.targets![0].target.agentId = 'other';
  if (reason === 'no-publication') outcome.targets![0].metadata = [];
  if (reason === 'cache-unknown') outcome.targets![0].metadata![0].cache = 'unknown';
  if (reason === 'gate-unknown') outcome.lifecycle!.gate = 'unknown';
  expect(() => parseDeletePatchOutcome(outcome, preview)).toThrow();
});
it('projects only bounded known outcome fields, withholding private native extras', () => {
  const preview = deletePatchPreviewFixture(), value = deletePatchOutcomeFixture(preview);
  Object.assign(value, { privatePath: '/private/host', result: { ok: true, message: '/private/native-error' } });
  value.targets![0].branch!.reason = '/private/branch-diagnostic';
  const output = JSON.stringify(parseDeletePatchOutcome(value, preview)); expect(output).not.toContain('/private'); expect(output).toContain('host_kept_branch');
});

it.each([0, 300_000])('accepts bounded host remaining %i independently of absolute wall expiry', remainingMs => {
  const preview = deletePatchPreviewFixture('original', 1); preview.remainingMs = remainingMs;
  expect(parseDeletePatchPreview(preview).remainingMs).toBe(remainingMs);
});
it.each([-1, 300001, 0.5, NaN, Infinity, '300000', null])('refuses invalid host remaining %s', remainingMs => {
  const preview = { ...deletePatchPreviewFixture(), remainingMs }; expect(() => parseDeletePatchPreview(preview)).toThrow();
});
it('decodes missing timing evidence for original status without manufacturing a fresh budget', () => {
  const preview = deletePatchPreviewFixture(); delete preview.remainingMs;
  const original = parseDeletePatchPreview(preview); expect(original.remainingMs).toBeUndefined();
  expect(parseDeletePatchOutcome(deletePatchOutcomeFixture(preview), original).state).toBe('completed');
});
