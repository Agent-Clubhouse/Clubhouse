import { mkdtemp, rm, truncate, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import attachments from '../../../specs/fixtures/chat-attachments-and-limits.json';
import recovery from '../../../specs/fixtures/chat-streaming-and-recovery.json';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES, type ChatEvent } from '../../shared/chat';
import { chatSessionFoldOf, pendingOf } from '../../shared/chat/session-folds';
import { remoteChatEvent } from '../services/annex-chat-echo';
import { buildChatPage } from '../services/annex-chat-pages';
import { clearStagedAttachments, resolveAttachments, stageAttachmentData, stageAttachmentPath } from '../services/agent-runtime/chat-attachments';
import { isUploadContentType, MOBILE_ATTACHMENTS_CAPABILITY, MobileAttachmentService } from '../services/mobile-attachments';

const sandbox = vi.hoisted(() => ({ root: '', decodeImage: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => sandbox.root }, nativeImage: { createFromBuffer: sandbox.decodeImage } }));

const acceptsImages = { ...MINIMAL_CHAT_CAPABILITIES, images: true };
const agent = 'agent-a';
const peer = 'phone';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');

describe('chat attachment staging', () => {
  beforeEach(async () => {
    sandbox.root = await mkdtemp(join(tmpdir(), 'chat-spec-'));
  });

  afterEach(async () => {
    clearStagedAttachments();
    await rm(sandbox.root, { recursive: true, force: true });
  });

  it(attachments.desktopFileSize.scenario, async () => {
    const { inputs, expected } = attachments.desktopFileSize;
    const path = join(sandbox.root, 'report.txt');
    await writeFile(path, '');
    await truncate(path, inputs.acceptedBytes);
    const staged = await stageAttachmentPath(agent, path);
    expect(staged.size).toBe(inputs.acceptedBytes);
    await expect(resolveAttachments(agent, [staged.id], MINIMAL_CHAT_CAPABILITIES)).resolves.toMatchObject([{ type: expected.acceptedKind }]);
    await truncate(path, inputs.refusedBytes);
    await expect(stageAttachmentPath(agent, path)).rejects.toThrow(expected.refusal);
  });

  it(attachments.selectedImage.scenario, async () => {
    const { inputs, expected } = attachments.selectedImage;
    const path = join(sandbox.root, inputs.fileName);
    await writeFile(path, png);
    const staged = await stageAttachmentPath(agent, path);
    expect(staged.kind).toBe('image');
    const caps = { ...acceptsImages, images: inputs.imagesSupported };
    await expect(resolveAttachments(agent, [staged.id], caps)).resolves.toMatchObject([{ type: expected.kind, name: inputs.fileName }]);
  });

  it(attachments.pastedImage.scenario, async () => {
    const { inputs, expected } = attachments.pastedImage;
    const staged = await stageAttachmentData(agent, png);
    const pasteCapabilities = { ...acceptsImages, images: inputs.imagesSupportedAtPaste };
    const sendCapabilities = { ...acceptsImages, images: inputs.imagesSupportedAtSend };
    await expect(resolveAttachments(agent, [staged.id], pasteCapabilities)).resolves.toMatchObject([{ type: 'image' }]);
    await expect(resolveAttachments(agent, [staged.id], sendCapabilities)).rejects.toThrow(expected.refusal);
  });

  it(attachments.deletedFile.scenario, async () => {
    const { inputs, expected } = attachments.deletedFile;
    const path = join(sandbox.root, inputs.fileName);
    await writeFile(path, 'Quarterly results');
    const staged = await stageAttachmentPath(agent, path);
    await unlink(path);
    await expect(resolveAttachments(agent, [staged.id], acceptsImages)).rejects.toThrow(expected.refusal);
  });

  it(attachments.attachmentCount.scenario, async () => {
    const { inputs, expected } = attachments.attachmentCount;
    const paths = Array.from({ length: inputs.refusedCount }, (_, index) => join(sandbox.root, `report-${index}.txt`));
    const staged = await Promise.all(paths.map(async path => {
      await writeFile(path, 'Quarterly results');
      return stageAttachmentPath(agent, path);
    }));
    const ids = staged.map(file => file.id);
    await expect(resolveAttachments(agent, ids.slice(0, inputs.acceptedCount), acceptsImages)).resolves.toHaveLength(inputs.acceptedCount);
    await expect(resolveAttachments(agent, ids, acceptsImages)).rejects.toThrow(expected.refusal);
  });

  it(attachments.pastedImageSize.scenario, async () => {
    const { inputs, expected } = attachments.pastedImageSize;
    const oversized = Buffer.alloc(inputs.refusedBytes);
    png.copy(oversized);
    await expect(stageAttachmentData(agent, oversized)).rejects.toThrow(expected.refusal);
  });

  it(attachments.uploadImageSize.scenario, async () => {
    const { inputs, expected } = attachments.uploadImageSize;
    expect(MOBILE_ATTACHMENTS_CAPABILITY.maxImageBytes).toBe(inputs.advertisedBytes);
    const upload = new MobileAttachmentService();
    const image = Buffer.alloc(inputs.refusedBytes);
    png.copy(image);
    sandbox.decodeImage.mockReturnValueOnce({
      isEmpty: () => false,
      getSize: () => ({ width: 1, height: 1 }),
      toBitmap: () => Buffer.alloc(4),
      toPNG: () => png,
    });
    const staged = await upload.upload(peer, agent, image.subarray(0, inputs.advertisedBytes));
    expect(sandbox.decodeImage).toHaveBeenCalledOnce();
    expect(staged).toMatchObject({ mimeType: expected.mimeType, bytes: png.length, width: 1, height: 1 });
    expect(staged.bytes).toBeLessThanOrEqual(expected.fittedMaxBytes);
    await expect(upload.resolveFor(peer, agent, [staged.attachmentId], acceptsImages)).resolves.toMatchObject([{
      type: 'image', mimeType: expected.mimeType,
    }]);
    await expect(upload.upload(peer, agent, image)).rejects.toMatchObject({ code: expected.refusal, statusCode: expected.status });
  });

  it(attachments.uploadOwnership.scenario, async () => {
    const { inputs, expected } = attachments.uploadOwnership;
    const upload = new MobileAttachmentService();
    const { attachmentId } = await upload.upload(inputs.peer, inputs.agent, png);
    await expect(upload.resolveFor(inputs.otherPeer, inputs.agent, [attachmentId], acceptsImages)).rejects.toThrow('Unknown attachment');
    await expect(upload.resolveFor(inputs.peer, inputs.otherAgent, [attachmentId], acceptsImages)).rejects.toThrow('Unknown attachment');
    await expect(upload.resolveFor(inputs.peer, inputs.agent, [attachmentId], acceptsImages)).resolves.toMatchObject([{ type: expected.kind }]);
  });

  it(attachments.uploadCapabilityChange.scenario, async () => {
    const { inputs, expected } = attachments.uploadCapabilityChange;
    const upload = new MobileAttachmentService();
    const { attachmentId } = await upload.upload(peer, agent, png);
    await expect(upload.resolveFor(peer, agent, [attachmentId], { ...acceptsImages, images: inputs.supportBefore })).resolves.toHaveLength(1);
    await expect(upload.resolveFor(peer, agent, [attachmentId], { ...acceptsImages, images: inputs.supportAfter })).rejects.toMatchObject({ code: expected.refusal });
  });

  it(attachments.uploadContent.scenario, async () => {
    const { inputs, expected } = attachments.uploadContent;
    const upload = new MobileAttachmentService();
    expect(isUploadContentType(inputs.declaredType)).toBe(true);
    await expect(upload.upload(peer, agent, Buffer.from(inputs.body))).rejects.toMatchObject({
      code: expected.refusal, statusCode: expected.status,
    });
    await expect(upload.upload(peer, agent, png)).resolves.toMatchObject({ mimeType: inputs.declaredType });
  });

  it(attachments.uploadRestart.scenario, async () => {
    const { inputs, expected } = attachments.uploadRestart;
    const upload = new MobileAttachmentService();
    const original = await upload.upload(inputs.peer, inputs.agent, png);
    upload.reset();
    clearStagedAttachments();
    await expect(upload.resolveFor(inputs.peer, inputs.agent, [original.attachmentId], acceptsImages)).rejects.toThrow('Unknown attachment');
    const fresh = await upload.upload(inputs.peer, inputs.agent, png);
    expect(fresh.attachmentId).not.toBe(original.attachmentId);
    await expect(upload.resolveFor(inputs.peer, inputs.agent, [fresh.attachmentId], acceptsImages)).resolves.toMatchObject([{ type: expected.kind }]);
  });
});

const envelope = { v: CHAT_CONTRACT_VERSION, agentId: agent, sessionId: 'conversation', ts: 1 } as const;

it(`${recovery.earlyEcho.scenario} (host echo)`, () => {
  const { inputs, expected } = recovery.earlyEcho;
  const event: ChatEvent = {
    ...envelope, seq: 1, type: 'user_message',
    data: {
      messageId: inputs.messageId, clientCommandId: inputs.commandIds[inputs.publishedCommandIndex],
      source: 'user', delivery: 'queued', content: [{ type: 'text', text: inputs.text }],
    },
  };
  const published = remoteChatEvent(event);
  expect(published).toMatchObject({ type: 'user_message', data: { messageId: inputs.messageId, clientCommandId: expected.matchedCommandId } });
  const other = remoteChatEvent({ ...event, data: { ...event.data, messageId: 'other-send', clientCommandId: expected.waitingCommandId } });
  expect(other).toMatchObject({ data: { clientCommandId: expected.waitingCommandId } });
  expect(published).not.toMatchObject({ data: { clientCommandId: expected.waitingCommandId } });
});

it(recovery.pendingQuestion.scenario, () => {
  const { inputs, expected } = recovery.pendingQuestion;
  const questions: ChatEvent[] = inputs.questionIds.map((requestId, index) => ({
    ...envelope, seq: index + 1, type: 'question',
    data: { requestId, questions: [{ id: requestId, prompt: 'Which option?', allowFreeText: true }] },
  }));
  const events: ChatEvent[] = [
    ...questions,
    { ...envelope, seq: questions.length + 1, type: 'question_resolved', data: { requestId: inputs.answeredId, answers: { [inputs.answeredId]: 'Chosen' } } },
    { ...envelope, seq: questions.length + 2, type: 'agent_message', data: { messageId: 'reply', text: inputs.latestReply } },
  ];
  const pending = pendingOf(chatSessionFoldOf(events).pending);
  const page = buildChatPage({ metadata: { sessionId: envelope.sessionId }, eligible: events, limit: inputs.pageLimit, ...pending });
  expect(page.ok).toBe(true);
  if (page.ok === false) throw new Error(page.failure.message);
  expect(JSON.parse(page.body)).toMatchObject({
    events: [{ type: 'agent_message', data: { text: expected.latestReply } }],
    pendingQuestions: expected.pendingIds.map(requestId => ({ data: { requestId } })),
  });
  const afterAnswer = chatSessionFoldOf([...events, {
    ...envelope, seq: events.length + 1, type: 'question_resolved',
    data: { requestId: expected.pendingIds[0], answers: { [expected.pendingIds[0]]: 'Chosen' } },
  }]);
  expect(pendingOf(afterAnswer.pending).pendingQuestions).toEqual([]);
});
