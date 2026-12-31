import { expect, it } from 'vitest';
import fixtures from '../../../specs/fixtures/chat-attachments-and-limits.json';
import { CHAT_ATTACHMENTS_MAX, CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES, isChatImageType, sniffMediaType } from '../chat';

it(fixtures.desktopFileSize.scenario, () => {
  const { inputs } = fixtures.desktopFileSize;
  expect(CHAT_FILE_MAX_BYTES).toBe(inputs.acceptedBytes);
  expect(inputs.refusedBytes).toBeGreaterThan(CHAT_FILE_MAX_BYTES);
});

it(fixtures.attachmentCount.scenario, () => {
  const { inputs } = fixtures.attachmentCount;
  expect(CHAT_ATTACHMENTS_MAX).toBe(inputs.acceptedCount);
  expect(inputs.refusedCount).toBeGreaterThan(CHAT_ATTACHMENTS_MAX);
});

it(fixtures.pastedImageSize.scenario, () => {
  const { inputs, expected } = fixtures.pastedImageSize;
  expect(CHAT_IMAGE_MAX_BYTES).toBe(inputs.wireMaxBytes);
  expect(CHAT_IMAGE_MAX_BYTES).toBe(expected.fittedMaxBytes);
  expect(CHAT_IMAGE_SOURCE_MAX_BYTES).toBe(inputs.sourceMaxBytes);
  expect(inputs.refusedBytes).toBe(CHAT_IMAGE_SOURCE_MAX_BYTES + 1);
});

it(fixtures.uploadImageSize.scenario, () => {
  const { inputs, expected } = fixtures.uploadImageSize;
  expect(CHAT_IMAGE_SOURCE_MAX_BYTES).toBe(inputs.advertisedBytes);
  expect(inputs.refusedBytes).toBe(CHAT_IMAGE_SOURCE_MAX_BYTES + 1);
  expect(CHAT_IMAGE_MAX_BYTES).toBe(expected.fittedMaxBytes);
});

it(fixtures.uploadContent.scenario, () => {
  const { inputs } = fixtures.uploadContent;
  expect(isChatImageType(inputs.declaredType)).toBe(true);
  expect(sniffMediaType(new TextEncoder().encode(inputs.body))).toBeUndefined();
});
