import { describe, expect, it } from 'vitest';
import { MOBILE_CONTENT_MAX_BASE64 } from '../../shared/annex-binary-limits';
import { CONTROL_FRAME_MAX_BYTES } from '../../shared/annex-control-protocol';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES } from '../../shared/chat';
import { HANDOFF_TRANSFER_BODY_BYTES, HANDOFF_TRANSFER_ROUTE } from '../../shared/handoff-transfer';
import { ICON_SERVED_MAX_BYTES } from '../../shared/icon-limits';
import {
  binaryPath,
  CANCELLED_REQUEST_MAX_PER_LINK,
  CANCELLED_REQUEST_TTL_MS,
  CONTROL_SEND_BUFFER_MAX_BYTES,
  HEARTBEAT_MS,
  HELLO_TIMEOUT_MS,
  isAttachmentUploadPath,
  MAX_IN_FLIGHT,
  MAX_PENDING,
  REQUEST_TIMEOUT_MS,
  requestBodyLimit,
  responseBodyLimit,
  TARGET_TIMEOUT_MS,
} from './annex-control-limits';
import { FULL_EVENT_MAX_BYTES } from './annex-full-events';

const mobile = '/api/v1/mobile/agents';
const envelope = 64 * 1024;
const defaultResponse = CONTROL_FRAME_MAX_BYTES + envelope;

it('bounds connection liveness, requests, cancellations and queued writes', () => {
  expect(HELLO_TIMEOUT_MS).toBe(10_000);
  expect(HEARTBEAT_MS).toBe(30_000);
  expect(REQUEST_TIMEOUT_MS).toBe(30_000);
  expect(TARGET_TIMEOUT_MS).toBe(60_000);
  expect(MAX_IN_FLIGHT).toBe(16);
  expect(MAX_PENDING).toBe(64);
  expect(CANCELLED_REQUEST_TTL_MS).toBe(30_000);
  expect(CANCELLED_REQUEST_MAX_PER_LINK).toBe(MAX_PENDING);
  expect(CONTROL_SEND_BUFFER_MAX_BYTES).toBe(16 * 1024 * 1024);
});

describe('bulk routing', () => {
  it.each(['attachments', 'file-attachments', 'content', 'files/read', 'handoffs/transfer', 'icons/a', 'chat/events/42'])(
    'routes /%s on the bulk lane', segment => {
      expect(binaryPath(`/api/v1/${segment}`)).toBe(true);
    },
  );

  it.each(['/health', '/icons', '/chat/events', '/not-attachments'])('keeps %s on the control lane', path => {
    expect(binaryPath(path)).toBe(false);
  });

  it('accepts upload queries only for file attachments', () => {
    expect(isAttachmentUploadPath('/agents/a/attachments')).toBe(true);
    expect(isAttachmentUploadPath('/agents/a/attachments?x')).toBe(false);
    expect(isAttachmentUploadPath('/agents/a/attachments/id')).toBe(false);
    expect(isAttachmentUploadPath('/agents/a/file-attachments')).toBe(true);
    expect(isAttachmentUploadPath('/agents/a/file-attachments?name=report')).toBe(true);
    expect(isAttachmentUploadPath('/agents/a/file-attachments/id')).toBe(false);
  });
});

describe('request bodies', () => {
  it('allows the image or file size only for the corresponding mobile upload', () => {
    expect(requestBodyLimit(`${mobile}/a/attachments`)).toBe(CHAT_IMAGE_SOURCE_MAX_BYTES);
    expect(requestBodyLimit(`${mobile}/a/attachments?x`)).toBe(CONTROL_FRAME_MAX_BYTES);
    expect(requestBodyLimit(`${mobile}/a/file-attachments`)).toBe(CHAT_FILE_MAX_BYTES);
    expect(requestBodyLimit(`${mobile}/a/file-attachments?name=report`)).toBe(CHAT_FILE_MAX_BYTES);
    expect(requestBodyLimit('/api/v1/agents/a/attachments')).toBe(CONTROL_FRAME_MAX_BYTES);
    expect(requestBodyLimit('/health')).toBe(CONTROL_FRAME_MAX_BYTES);
  });

  it.each(['attachments', 'file-attachments'])('requires one agent ID and a final /%s segment', route => {
    for (const id of ['', 'one/two', 'a?x']) {
      expect(requestBodyLimit(`${mobile}/${id}/${route}`), id).toBe(CONTROL_FRAME_MAX_BYTES);
    }
    expect(requestBodyLimit(`/nested${mobile}/a/${route}`)).toBe(CONTROL_FRAME_MAX_BYTES);
    expect(requestBodyLimit(`${mobile}/a/${route}/id`)).toBe(CONTROL_FRAME_MAX_BYTES);
  });
});

describe('response bodies', () => {
  it.each([
    '/api/v1/projects/p/git/diff',
    '/api/v1/group-projects/g/bulletin/messages',
    '/api/v1/group-projects/g/bulletin/topics/topic',
    '/api/v1/agents/a/sessions/s/transcript',
  ])('allows 32 MiB only for GET %s with an optional query', path => {
    expect(responseBodyLimit(path, 'GET')).toBe(32 * 1024 * 1024);
    expect(responseBodyLimit(`${path}?page=2`, 'GET')).toBe(32 * 1024 * 1024);
    expect(responseBodyLimit(`/nested${path}`, 'GET')).toBe(defaultResponse);
    expect(responseBodyLimit(`${path}#fragment`, 'GET')).toBe(defaultResponse);
    expect(responseBodyLimit(`${path}?page=2#fragment`, 'GET')).toBe(defaultResponse);
    expect(responseBodyLimit(path, 'POST')).toBe(defaultResponse);
    expect(responseBodyLimit(path)).toBe(defaultResponse);
  });

  it.each([
    '/api/v1/projects/p?x/git/diff',
    '/api/v1/group-projects/g?x/bulletin/messages',
    '/api/v1/group-projects/g#x/bulletin/topics/topic',
    '/api/v1/agents/a?x/sessions/s/transcript',
    '/api/v1/agents/a/sessions/s#x/transcript',
    '/api/v1/agents/a?x/permissions/request',
    `${mobile}/a#x/attachments/id`,
    `${mobile}/a/attachments/id#fragment`,
    `${mobile}/a/attachments/id?x#fragment`,
  ])('keeps the default limit for misplaced delimiters in %s', path => {
    expect(responseBodyLimit(path, 'GET')).toBe(defaultResponse);
  });

  it('leaves file reads to the handler, with or without a query', () => {
    const path = '/api/v1/projects/p/files/read';
    expect(responseBodyLimit(path)).toBe(Infinity);
    expect(responseBodyLimit(`${path}?path=a.ts`, 'GET')).toBe(Infinity);
    expect(responseBodyLimit(`/nested${path}`, 'GET')).toBe(defaultResponse);
    expect(responseBodyLimit(`${path}/extra`, 'GET')).toBe(defaultResponse);
  });

  it('reserves a full event for a GET of a single pending permission', () => {
    const path = '/api/v1/agents/a/permissions/request';
    expect(responseBodyLimit(path, 'GET')).toBe(FULL_EVENT_MAX_BYTES);
    expect(responseBodyLimit(path, 'PATCH')).toBe(defaultResponse);
    expect(responseBodyLimit(`${path}/extra`, 'GET')).toBe(defaultResponse);
    expect(responseBodyLimit(`${path}?x`, 'GET')).toBe(defaultResponse);
  });

  it('requires a complete numeric chat sequence', () => {
    const events = '/api/v1/agents/a/chat/events';
    expect(responseBodyLimit(`${events}/0`)).toBe(FULL_EVENT_MAX_BYTES);
    expect(responseBodyLimit(`${events}/123?session=s`)).toBe(FULL_EVENT_MAX_BYTES);
    expect(responseBodyLimit(`${events}/12a`)).toBe(defaultResponse);
    expect(responseBodyLimit(`${events}/latest`)).toBe(defaultResponse);
  });

  it('uses the icon and transfer budgets at their respective route boundaries', () => {
    expect(responseBodyLimit('/api/v1/icons/a.png')).toBe(ICON_SERVED_MAX_BYTES);
    expect(responseBodyLimit('/api/v1/icons')).toBe(defaultResponse);
    expect(responseBodyLimit(HANDOFF_TRANSFER_ROUTE, 'POST')).toBe(HANDOFF_TRANSFER_BODY_BYTES);
    expect(responseBodyLimit(`${HANDOFF_TRANSFER_ROUTE}?id=1`, 'POST')).toBe(defaultResponse);
  });

  it.each(['/api/v1/items/a/content', `${mobile}/a/attachments/id`])('budgets base64 and metadata for %s', path => {
    expect(responseBodyLimit(path)).toBe(MOBILE_CONTENT_MAX_BASE64 + envelope);
    expect(responseBodyLimit(`${path}?download=true`)).toBe(MOBILE_CONTENT_MAX_BASE64 + envelope);
    expect(responseBodyLimit(`${path}/extra`)).toBe(defaultResponse);
  });

  it('uses the default for unrelated paths and nested mobile routes', () => {
    expect(responseBodyLimit('/health', 'GET')).toBe(defaultResponse);
    expect(responseBodyLimit(`/nested${mobile}/a/attachments/id`, 'GET')).toBe(defaultResponse);
  });
});
