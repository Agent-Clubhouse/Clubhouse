import { afterEach, expect, it, vi } from 'vitest';
import previews from '../../../specs/fixtures/files-galleries-and-html-previews.json';
import approvals from '../../../specs/fixtures/approvals-and-permission-gating.json';
import { AgentArtifactManifest } from '../services/agent-artifact-sandbox';
import { createPermission, listPending, resolvePermissionDetailed, reset, type PermissionDecision, type PermissionResolveSource } from '../services/annex-permission-queue';
import { readArtifactPreviewContent, type ArtifactPreviewSource } from '../services/artifact-preview-content';
import { _resetGrantRequestsForTesting, callKey, consumeCallApproval, listGrantRequests, recordGrantRequest, takeGrantRequest } from '../services/grant-requests';
import { answerBrowserEvaluateApproval, browserEvaluateDigest, requestBrowserEvaluateApproval } from '../services/browser-evaluate-approval';
import { withSettingsSurface } from '../services/settings-audit';
import { HtmlPreviewBudget } from '../services/html-preview-budget';
import { htmlPreviewHeaders } from '../services/html-preview-document';
import { toMobileGrantRequest } from '../services/mobile-grant-requests';
import type { GrantRequest } from '../../shared/grant-requests';

vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));

afterEach(() => {
  reset();
  _resetGrantRequestsForTesting();
  vi.useRealTimers();
});

function stagedBytes(name: string, bytes: Buffer, reportedType: ArtifactPreviewSource['reportedType'] = 'binary'): ArtifactPreviewSource {
  return {
    name,
    size: bytes.length,
    reportedType,
    current: () => {},
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  };
}

it.each(previews.imageTypes)('$scenario', async ({ inputs, expected }) => {
  const file = await readArtifactPreviewContent(stagedBytes(inputs.name, Buffer.from(inputs.base64, 'base64')), 'phone');
  expect(file).toMatchObject({ name: inputs.name, kind: 'image', mimeType: expected.mimeType, typeMismatch: expected.typeMismatch });
  expect(file.data).toEqual(Buffer.from(inputs.base64, 'base64'));
});

it.each(previews.receivedText)('$scenario', async ({ inputs, expected }) => {
  for (const viewer of ['desktop', 'phone'] as const) {
    const file = await readArtifactPreviewContent(stagedBytes(inputs.name, Buffer.from(inputs.source), 'text'), viewer);
    expect(file).toMatchObject({ kind: 'text', text: expected.source, mimeType: expected.mimeType, truncated: false });
    expect(file.previewUnavailableReason !== 'html_preview_unavailable').toBe(expected.renderedPreview);
  }
});

it.each(previews.previewLimits)('$scenario', async ({ inputs, expected }) => {
  const read = vi.fn(async (_offset: number, length: number) => {
    const bytes = Buffer.alloc(length);
    bytes.write(inputs.head);
    return bytes;
  });
  const file = await readArtifactPreviewContent({
    ...stagedBytes(inputs.name, Buffer.alloc(0)), size: inputs.size, read,
  }, 'phone');
  expect(file).toMatchObject({ name: inputs.name, size: inputs.size, kind: expected.kind, tooLarge: true, previewUnavailableReason: expected.reason });
  expect(file.data).toBeUndefined();
  expect(Math.max(0, ...read.mock.calls.map(([, length]) => length))).toBe(expected.largestRead);
});

it.each(previews.textBoundary)('$scenario', async ({ inputs, expected }) => {
  const prefix = inputs.prefix.repeat(inputs.prefixLength);
  const file = await readArtifactPreviewContent(stagedBytes(inputs.name, Buffer.from(prefix + inputs.suffix), 'text'), 'phone');
  expect(file).toMatchObject({ kind: 'text', text: prefix, truncated: expected.truncated });
  expect(file.text).toHaveLength(expected.textLength);
});

it.each(previews.zipListings)('$scenario', async ({ inputs, expected }) => {
  const file = await readArtifactPreviewContent(stagedBytes(inputs.name, Buffer.from(inputs.base64, 'base64'), 'zip'), 'phone');
  expect(file).toMatchObject({ kind: 'zip', entries: expected.entries, entryCount: expected.entries.length, truncated: expected.truncated });
  expect(file.data).toBeUndefined();
});

it.each(previews.desktopResourcePolicy)('$scenario', ({ inputs, expected }) => {
  const directives = htmlPreviewHeaders(inputs.remote)['Content-Security-Policy'].split('; ');
  expect(directives).toEqual(expect.arrayContaining(expected.directives));
});

it.each(previews.desktopBudget)('$scenario', ({ inputs, expected }) => {
  expect(new HtmlPreviewBudget().sample(inputs)).toBe(expected.reason);
});

const artifactBinding = {
  hostId: 'desktop', pairingIncarnation: 'pairing', projectId: 'project', agentId: 'writer',
  artifactId: 'report', immutableVersion: '1', clearGeneration: 0,
};

it.each(previews.sealedCompanions)('$scenario', async ({ inputs, expected }) => {
  const entry = { name: 'index.html', bytes: Buffer.from('<p>Report</p>') };
  const original = { name: inputs.name, bytes: Buffer.from(inputs.published) };
  const view = new AgentArtifactManifest(artifactBinding, [entry, original]);
  const request = new Request(`${view.origin}/${inputs.name}`);
  if (expected.body !== undefined) {
    original.bytes.write(inputs.edited);
    expect(await view.response(request, false).text()).toBe(expected.body);
  } else {
    const next = new AgentArtifactManifest({ ...artifactBinding, immutableVersion: '2' }, [
      entry, { name: inputs.name, bytes: Buffer.from(inputs.edited) },
    ]);
    expect(view.response(request, false).status).toBe(expected.ownStatus);
    expect(next.response(request, false).status).toBe(expected.otherStatus);
  }
});

it.each(previews.retiredReads)('$scenario', async ({ inputs, expected }) => {
  const bytes = Buffer.from(inputs.source);
  let authorized = true;
  await expect(readArtifactPreviewContent({
    ...stagedBytes(inputs.name, bytes, 'text'),
    current() { if (!authorized) throw new Error(expected.reason); },
    async read() {
      authorized = false;
      return bytes;
    },
  }, 'phone')).rejects.toThrow(expected.reason);
});

const requestDetails = {
  agentName: 'Writer', projectPath: '/project', actions: ['agent.read'] as const, where: 'the reviewer',
};

it.each(approvals.grantChoices)('$scenario', ({ inputs, expected }) => {
  const places = { projects: [{ id: 'project', path: requestDetails.projectPath }] };
  const request = {
    ...requestDetails, actions: [...requestDetails.actions], agentId: 'writer',
    requestId: 'request', createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-02T00:00:00Z',
  };
  expect(toMobileGrantRequest({ ...request, kind: inputs.callKind as GrantRequest['kind'] }, places)?.answers).toEqual(expected.callAnswers);
  expect(toMobileGrantRequest({ ...request, kind: inputs.permissionKind as GrantRequest['kind'] }, places)?.answers).toEqual(expected.permissionAnswers);
});

it.each(approvals.providerAnswers)('$scenario', async ({ inputs, expected }) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const pending = createPermission(inputs.agent, inputs.tool, undefined, undefined, inputs.timeoutMs);
  expect(listPending().map(row => row.requestId)).toEqual([pending.requestId]);
  vi.setSystemTime(inputs.delayMs);
  const responses = inputs.attempts.map(attempt => resolvePermissionDetailed(pending.requestId, attempt.decision as PermissionDecision, {
    expectedAgentId: attempt.agent, source: attempt.source as PermissionResolveSource,
  }));
  expect(responses).toEqual(expected.responses);
  await vi.runOnlyPendingTimersAsync();
  await expect(pending.decision).resolves.toBe(expected.decision);
  expect(listPending()).toEqual([]);
});

it.each(approvals.exactCallRetries)('$scenario', ({ inputs, expected }) => {
  const original = callKey(inputs.agent, inputs.name, inputs.original);
  const different = callKey(inputs.agent, inputs.name, inputs.different);
  const pending = recordGrantRequest(original, {
    ...requestDetails, actions: [...requestDetails.actions], kind: 'call', agentId: inputs.agent,
    toolName: inputs.name, argumentsText: JSON.stringify(inputs.original),
  });
  expect(pending.ok).toBe(true);
  if (!pending.ok) throw new Error('Expected a pending call');
  expect(takeGrantRequest(pending.request.requestId, true)).toEqual(pending.request);
  expect([different, original, original].map(key => consumeCallApproval(key))).toEqual(expected.approved);
});

it.each(approvals.browserReview)('$scenario', async ({ inputs, expected }) => {
  let context = inputs.review.uniqueContextId;
  const pending = requestBrowserEvaluateApproval(
    inputs.review, { projectPath: requestDetails.projectPath, agentName: requestDetails.agentName },
    () => context === inputs.review.uniqueContextId,
    () => () => {},
  );
  const [request] = listGrantRequests();
  const places = { projects: [{ id: 'project', path: requestDetails.projectPath }] };
  expect(toMobileGrantRequest(request, places)).toMatchObject({
    browserEvaluateReview: inputs.review, allowEffect: expected.effect,
  });
  const reviewed = browserEvaluateDigest(request);
  expect(reviewed).toBeTruthy();
  context = inputs.newContext;
  const answer = withSettingsSurface('ui', undefined, () => answerBrowserEvaluateApproval(request.requestId, true, reviewed!));
  expect(answer).toMatchObject({ ok: false });
  await expect(pending).resolves.toMatchObject({ allowed: false });
  expect(listGrantRequests()).toEqual([]);
});
