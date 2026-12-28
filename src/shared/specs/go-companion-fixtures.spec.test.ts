import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import navigation from '../../../specs/fixtures/go-navigation-and-conversations.json';
import shares from '../../../specs/fixtures/go-share-extension-and-outbox.json';
import { formatAgentAddress, isMachineFingerprint, parseAgentAddress } from '../agent-address';
import { CHAT_ATTACHMENTS_MAX, CHAT_FILE_MAX_BYTES, isChatImageType } from '../chat/attachments';
import { MOBILE_PROTOCOL_VERSION, type MobileCommand, type MobileReceipt } from '../mobile-control';

// Desktop checks fixture structure and shared contracts. Go behavior runs are deferred
// until the fixtures are bound in Go's CompanionDomainTests and hosted extension tests.
const bindings = [
  ['go-navigation-and-drafts.feature', navigation.navigation],
  ['go-needs-you-triage.feature', navigation.triage],
  ['go-share-extension-intake.feature', shares.intake],
  ['go-share-offline-outbox.feature', shares.outbox],
] as const;

it.each(bindings)('binds every scenario in %s to one named fixture', (file, fixtures) => {
  const feature = readFileSync(new URL(`../../../specs/${file}`, import.meta.url), 'utf8');
  const titles = [...feature.matchAll(/^ {2}Scenario: (.+)$/gm)].map((match) => match[1]);
  const fixturesTitles = Object.values(fixtures).map(({ scenario }) => scenario);
  expect(titles.length).toBeGreaterThan(0);
  expect(new Set(titles).size).toBe(titles.length);
  expect(fixturesTitles.sort()).toEqual(titles.sort());
});

it('uses versioned fixture objects and distinct computer-qualified agent addresses', () => {
  expect(navigation.version).toBe(1);
  expect(shares.version).toBe(1);
  const { studio, travel } = navigation.targets;
  expect(studio).toMatchObject({ computer: 'Studio', project: 'Field Notes', agent: 'Reviewer' });
  expect(travel).toMatchObject({ computer: 'Travel', project: studio.project, agent: studio.agent });
  expect(studio.projectId).toBe(travel.projectId);
  expect(studio.agentId).toBe(travel.agentId);
  const references = [studio, travel].map(({ machine, agentId }) => {
    expect(isMachineFingerprint(machine)).toBe(true);
    const reference = formatAgentAddress({ machine, agentId });
    expect(parseAgentAddress(reference)).toEqual({ machine, agentId });
    return reference;
  });
  expect(new Set(references).size).toBe(2);
});

it('keeps search, recent conversations, and drafts scoped to their computer', () => {
  const { targets, navigation: cases } = navigation;
  expect(cases.searchByAgent.matches).toEqual(Object.keys(targets));
  expect(cases.searchByAgent.query).toBe(targets.travel.agent);
  expect(cases.searchByAgent.expectedConversation).toBe(cases.searchByAgent.chosen);
  expect(cases.searchByProject.matches).toEqual(Object.keys(targets));
  expect(cases.searchByProject.query).toBe(targets.studio.project);
  expect(cases.searchByProject.expectedReturnProject).toBe(cases.searchByProject.chosen);
  expect(cases.recentConversation.expectedConversation).toBe(cases.recentConversation.lastOpened);
  expect(cases.draftIsolation.drafts.studio).not.toBe(cases.draftIsolation.drafts.travel);
  expect(cases.draftIsolation.expectedAfterRelaunch).toEqual(cases.draftIsolation.drafts);
  expect(cases.draftIsolation.expectedSendCount).toBe(0);
  expect(cases.draftClear.expectedAfterRelaunch).toEqual({ travel: cases.draftClear.drafts.travel });
  expect(cases.draftClear.cleared).toBe('studio');
});

it('keeps the reconnect fixture ordered, unique, and attached to the unsent draft', () => {
  const { historyRefresh: history } = navigation.navigation;
  expect(history.target).toBe('travel');
  expect(history.session).toEqual(expect.any(String));
  expect(history.expectedHistory).toEqual(history.desktopHistory);
  expect(history.expectedHistory.slice(0, history.beforeDisconnect.length)).toEqual(history.beforeDisconnect);
  expect(history.expectedHistory).toHaveLength(history.beforeDisconnect.length + 1);
  expect(new Set(history.expectedHistory).size).toBe(history.expectedHistory.length);
  expect(history.expectedDraft).toBe(history.draft);
});

it('keeps decision expectations tied to the selected request and its settlement', () => {
  const { attentionRouting, olderRequest, submitting, undo, replacement, returnFromChat } = navigation.triage;
  expect(attentionRouting.requests.map(({ kind }) => kind)).toEqual(['approval', 'question']);
  expect(attentionRouting.requests.map(({ target }) => target)).toEqual(Object.keys(navigation.targets));
  expect(attentionRouting.expectedRequest).toEqual(attentionRouting.requests.find(({ target }) => target === attentionRouting.chosen));
  expect(olderRequest.target).toBe('studio');
  expect(olderRequest.entryPoint).toBe('Review');
  expect(olderRequest.recentHistory).not.toContain(olderRequest.olderApproval);
  expect(olderRequest.selectedRequest).toBe(olderRequest.olderApproval);
  expect(olderRequest.expectedOpenedRequest).toBe(olderRequest.selectedRequest);
  expect(olderRequest.recentHistory).toContain(olderRequest.expectedStillPending);
  expect(submitting.expectedWhileSubmitting).toEqual([submitting.approval, submitting.question]);
  expect(submitting.expectedAfterConfirmation).toEqual([submitting.question]);
  expect(undo.expectedSendCount).toBe(0);
  expect(undo.expectedPending).toEqual([undo.request]);
  expect(replacement.currentSummary).not.toBe(replacement.reviewedSummary);
  expect(replacement.expectedSendCount).toBe(0);
  expect(replacement.expectedPending).toEqual([replacement.request]);
  expect(returnFromChat.pendingAtOpen).toContain(returnFromChat.resolvedInChat);
  expect(returnFromChat.expectedOnReturn).toEqual(returnFromChat.pendingAtOpen.filter((id) => id !== returnFromChat.resolvedInChat));
});

it('describes durable intake and checks attachment boundaries against shared constants', () => {
  const { offlineLink, fileCopies, noDestination, privateLink, intakeLimits, saveFailure, cancelIntake } = shares.intake;
  expect(offlineLink.destinations.find(({ computer }) => computer === offlineLink.lastUsed)?.online).toBe(false);
  expect(offlineLink.destinations.some(({ online }) => online)).toBe(true);
  expect(URL.canParse(offlineLink.link)).toBe(true);
  expect(offlineLink.expectedDestination).toBe(offlineLink.lastUsed);
  expect(offlineLink.expectedMessage).toBe(`${offlineLink.note}\n\n${offlineLink.link}`);
  expect(offlineLink.expectedState).toBe('queued');
  expect(fileCopies.expectedLocalFiles).toEqual(fileCopies.attachments.map(({ filename }) => filename));
  for (const { bytes, filename, mimeType } of fileCopies.attachments) {
    expect(filename).toMatch(/\.(png|pdf)$/);
    expect(mimeType).toMatch(/^(image\/png|application\/pdf)$/);
    expect(Number.isSafeInteger(bytes)).toBe(true);
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(CHAT_FILE_MAX_BYTES);
  }
  expect(fileCopies.attachments.map(({ mimeType }) => isChatImageType(mimeType))).toEqual([true, false]);
  expect(noDestination.knownDestinations).toEqual([]);
  expect(URL.canParse(noDestination.link)).toBe(true);
  expect(noDestination.expectedCanQueue).toBe(false);
  expect(privateLink.sharedText).toContain('clubhousego://pair');
  expect(privateLink.expectedIssue).toBe('privateLink');
  expect(privateLink.expectedQueueCount).toBe(0);
  expect(intakeLimits.acceptedItemCount).toBe(CHAT_ATTACHMENTS_MAX);
  expect(intakeLimits.rejectedItemCount).toBe(CHAT_ATTACHMENTS_MAX + 1);
  expect(intakeLimits.acceptedFileBytes).toBe(CHAT_FILE_MAX_BYTES);
  expect(intakeLimits.rejectedFileBytes).toBe(CHAT_FILE_MAX_BYTES + 1);
  expect(intakeLimits.expectedQueueCount).toBe(0);
  expect(saveFailure).toMatchObject({ storageWritable: false, expectedIssue: 'storage', expectedConfirmed: false });
  expect(cancelIntake.expectedQueueCount).toBe(0);
});

it('uses the shared mobile send and receipt shape for the original delivery attempt', () => {
  const { lostReply, expiredAttempt, verifiedRejection } = shares.outbox;
  const { attempt } = lostReply;
  const command: Extract<MobileCommand, { type: 'chat.send' }> = {
    version: MOBILE_PROTOCOL_VERSION,
    type: 'chat.send',
    agentId: 'dispatcher',
    sessionId: attempt.session,
    commandId: attempt.commandId,
    epoch: attempt.epoch,
    text: lostReply.text,
    attachmentIds: attempt.attachmentIds,
  };
  const expectedReceipt = {
    version: MOBILE_PROTOCOL_VERSION,
    commandId: command.commandId,
    epoch: command.epoch,
    status: 'completed',
  } satisfies MobileReceipt;
  expect(command.sessionId).toMatch(/\S/);
  expect(command.text).toMatch(/\S/);
  expect(command.attachmentIds).toEqual([expect.stringMatching(/\S/)]);
  expect(lostReply.expectedReceipt).toEqual(expectedReceipt);
  expect(Number.isSafeInteger(attempt.startedAtMs)).toBe(true);
  expect(Number.isSafeInteger(attempt.expiresAtMs)).toBe(true);
  expect(Number.isSafeInteger(lostReply.reconnectAtMs)).toBe(true);
  expect(lostReply.reconnectAtMs).toBeGreaterThan(attempt.startedAtMs);
  expect(lostReply.reconnectAtMs).toBeLessThan(attempt.expiresAtMs);
  expect(lostReply.expectedMessages).toBe(1);
  expect(expiredAttempt.reconnectAtMs).toBeGreaterThanOrEqual(expiredAttempt.expiresAtMs);
  expect(expiredAttempt).toMatchObject({ expectedIssue: 'unknown', expectedFreshAttempts: 0, expectedRemovalConfirmation: true });
  const rejectedReceipt = {
    version: MOBILE_PROTOCOL_VERSION,
    status: 'rejected',
  } satisfies Pick<MobileReceipt, 'version' | 'status'>;
  expect(verifiedRejection.originalReceipt).toMatchObject(rejectedReceipt);
  expect(verifiedRejection.originalReceipt.commandId).not.toBe(attempt.commandId);
  expect(verifiedRejection).toMatchObject({
    expectedAutomaticAttempts: 0, expectedExplicitAttempts: 1, expectedNewCommand: true, expectedQueueCountAfterReceipt: 0,
  });
});

it('keeps rate-limited shares ordered while allowing the other computer to deliver', () => {
  const { rateLimit, relaunch, cancelOutbox, unsupportedFiles } = shares.outbox;
  expect(rateLimit.relaunchedAtMs).toBeLessThan(rateLimit.retryAfterMs);
  expect(new Set(rateLimit.queued.map(({ id }) => id)).size).toBe(rateLimit.queued.length);
  expect(rateLimit.expectedBeforeDeadline).toEqual(rateLimit.queued.filter(({ computer }) => computer === 'Travel').map(({ id }) => id));
  expect(rateLimit.expectedAfterDeadline).toEqual(rateLimit.queued.filter(({ computer }) => computer === 'Studio').map(({ id }) => id));
  expect(relaunch).toMatchObject({ computer: 'Studio', expectedRelaunchState: 'queued', expectedQueueCountAfterReceipt: 0 });
  expect(relaunch.attachment).toEqual(shares.intake.fileCopies.attachments.find(({ filename }) => filename === 'Report.pdf'));
  expect(unsupportedFiles).toMatchObject({ supportsFiles: false, expectedIssue: 'unsupported', expectedMessageCount: 0 });
  expect(unsupportedFiles.attachment).toEqual(relaunch.attachment);
  expect(cancelOutbox).toMatchObject({ previousAttempts: 0, expectedMessageCount: 0, expectedQueueCount: 0 });
});
