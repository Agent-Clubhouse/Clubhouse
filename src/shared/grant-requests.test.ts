import { describe, expect, it } from 'vitest';
import type { DeleteAgentsReviewItem } from './delete-agents';
import {
  BROWSER_EVALUATE_APPROVAL_TTL_MS, GRANT_REQUEST_DETAILS_MAX, GRANT_REQUEST_REASON_MAX, GRANT_REQUEST_TTL_MS,
  MAX_PENDING_GRANT_REQUESTS_PER_AGENT, MAX_PENDING_REMOTE_CREATES,
  describeGrantRequest, formatFileOfferSize, grantRequestAllowEffect, grantRequestActionLabels,
  type FileOfferReview, type GrantChangeReview, type GrantRequest,
} from './grant-requests';

const call: Pick<GrantRequest, 'kind' | 'actions' | 'toolName' | 'where'> = {
  kind: 'call', actions: ['agent.wake', 'agent.message'],
  toolName: 'send_message', where: 'your helpers',
};

describe('permission review', () => {
  it('keeps browser expiry separate from normal request expiry and bounds pending reviews', () => {
    expect(BROWSER_EVALUATE_APPROVAL_TTL_MS).toBe(60_000);
    expect(GRANT_REQUEST_TTL_MS).toBe(86_400_000);
    expect(MAX_PENDING_GRANT_REQUESTS_PER_AGENT).toBe(3);
    expect(MAX_PENDING_REMOTE_CREATES).toBe(6);
    expect(GRANT_REQUEST_REASON_MAX).toBe(500);
    expect(GRANT_REQUEST_DETAILS_MAX).toBe(20_000);
  });

  it('preserves unrecognized action names and scope without exposing call arguments', () => {
    const request = {
      ...call, actions: ['agent.wake', 'future.action'] as GrantRequest['actions'],
      toolName: undefined, argumentsText: 'private', reason: 'private',
    };
    expect(grantRequestActionLabels(request)).toEqual(['Wake', 'future.action']);
    expect(describeGrantRequest(request)).toBe('Wants to run a tool, which needs: Wake, future.action on your helpers.');
  });

  it('distinguishes one retry from a removable standing permission', () => {
    expect(describeGrantRequest(call)).toBe('Wants to run send_message, which needs: Wake, Send messages and files on your helpers.');
    expect(grantRequestAllowEffect(call)).toContain('this one call when it tries again');
    const grant = { ...call, kind: 'grant' as const };
    expect(describeGrantRequest(grant)).toBe('Asks for Wake, Send messages and files on your helpers.');
    expect(grantRequestAllowEffect(grant)).toContain('remove it later');
  });

  it('names only the reviewed browser widget and limits approval to one expression', () => {
    const request = { ...call, browserEvaluateReview: {
      agentId: 'a', widgetId: 'preview', webContentsId: 4, url: 'https://private.example',
      uniqueContextId: 'context', expression: 'document.cookie',
    } };
    expect(describeGrantRequest(request)).toBe('Wants to evaluate JavaScript in browser widget "preview".');
    expect(grantRequestAllowEffect(request)).toBe(
      'Allow runs this waiting expression once on the reviewed page. This request expires after one minute; permissions stay as they are.',
    );
  });

  it('shows the exact target, transition and remaining wider restriction', () => {
    const grantChangeReview: GrantChangeReview = {
      action: 'agent.wake', actionLabel: 'Wake', target: { kind: 'parent' }, targetLabel: 'Parent',
      beforeMode: 'ask', afterMode: 'off', direction: 'lower', widerAskLabel: 'All agents',
    };
    const request = { ...call, kind: 'grant' as const, grantChangeReview };
    expect(describeGrantRequest(request)).toBe('Asks to change Wake on Parent: Ask first → Off.');
    const effect = grantRequestAllowEffect(request);
    expect(effect).toContain('from Ask first to Off');
    expect(effect).toContain('All agents still asks first');
    expect(effect).not.toContain('remote');
  });

  it('discloses remote provenance independently of a wider restriction', () => {
    const grantChangeReview: GrantChangeReview = {
      action: 'agent.wake', actionLabel: 'Wake', target: { kind: 'parent' }, targetLabel: 'Parent',
      beforeMode: 'off', afterMode: 'allow', direction: 'raise', triggeredByRemote: true,
    };
    const effect = grantRequestAllowEffect({ kind: 'grant', grantChangeReview });
    expect(effect).toContain('from Off to Allow');
    expect(effect).toContain('remote or federated turn');
    expect(effect).not.toContain('still asks first');
  });

  it('counts only ready deletions and omits refused targets', () => {
    const item: DeleteAgentsReviewItem = {
      index: 0, requestedProject: 'project', requestedAgent: 'worker', status: 'ready',
      worktree: 'keep', helpers: 'keep', helperTargets: [], force: false,
    };
    const refused = { ...item, index: 1, status: 'refused' as const, reason: 'private' };
    const review = (...items: DeleteAgentsReviewItem[]) => describeGrantRequest({ ...call, deleteReview: { items } });
    expect(review(refused)).toBe('Review deleting 0 agents together.');
    expect(review(item, refused)).toBe('Review deleting 1 agent together.');
    expect(review(item, refused, { ...item, index: 2 })).toBe('Review deleting 2 agents together.');
  });

  it('explains restart consequences instead of offering a generic retry for an update', () => {
    const request = { ...call, update: { version: '4.1', workingAgents: [{ agentId: 'a', name: 'private' }] } };
    expect(describeGrantRequest(request)).toBe('Update Clubhouse to 4.1');
    const effect = grantRequestAllowEffect(request);
    expect(effect).toContain('Restart now interrupts');
    expect(effect).toContain('Restart when idle waits up to 30 minutes and never interrupts');
    expect(effect).toContain('Agent sessions resume, not interrupted turns');
  });

  it('distinguishes a local create from paired device changes requiring a retry', () => {
    const create = { ...call, remoteCreateReview: {
      machine: 'fingerprint', machineName: 'Laptop', name: 'Demo', scopeLabel: 'App',
      membershipLabel: 'Team', excluded: ['private'],
    } };
    expect(describeGrantRequest(create)).toBe('Laptop asks to create the group project "Demo" on this computer.');
    expect(grantRequestAllowEffect(create)).toContain('once, hosted on this computer. Decline creates nothing');
    const changes = { ...call, remoteProjectManagement: true as const };
    expect(describeGrantRequest(changes)).toBe('Review project changes requested from a paired device.');
    expect(grantRequestAllowEffect(changes)).toContain('once when the requesting device retries. Permissions stay as they are');
  });
});

describe('file offer review', () => {
  it('attributes each sender without revealing machine identifiers or hidden names', () => {
    const offer = (actor: FileOfferReview['sender']['actor']): FileOfferReview => ({
      offerId: 'offer', machine: 'fingerprint', machineName: 'Laptop', sender: { actor, name: 'Ada' },
      file: { name: 'report.pdf', size: 1536, reportedType: 'application/pdf' }, offerExpiresAt: '2027-01-01T00:00:00Z',
    });
    const summary = (actor: FileOfferReview['sender']['actor']) => describeGrantRequest({ ...call, fileOfferReview: offer(actor) });
    expect(summary('human')).toBe('Laptop offers the file "report.pdf" (1.5 KB).');
    expect(summary('dispatcher')).toBe('The Dispatcher on Laptop offers the file "report.pdf" (1.5 KB).');
    expect(summary('agent')).toBe('Agent Ada on Laptop offers the file "report.pdf" (1.5 KB).');
    const effect = grantRequestAllowEffect({ ...call, fileOfferReview: offer('human') });
    expect(effect).toContain('checks it, and saves it on this computer');
    expect(effect).toContain('Downloads when you accept from another device');
  });

  it.each([
    [0, '0 bytes'], [1, '1 byte'], [1023, '1023 bytes'], [1024, '1 KB'],
    [1024 ** 2, '1 MB'], [Math.round(9.76 * 1024), '9.8 KB'], [10.75 * 1024, '11 KB'],
    [1024 ** 3, '1 GB'], [1024 ** 5, '1024 TB'],
  ] as const)('formats %i bytes as %s', (bytes, expected) => {
    expect(formatFileOfferSize(bytes)).toBe(expected);
  });
});
