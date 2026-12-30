import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import fixture from '../../../specs/fixtures/artifact-comments-and-ordering.json';
import {
  anchorDisplaySummary,
  assignToDispatcherLabel,
  assignToDispatcherMention,
  parseArtifactMentions,
  sortArtifactsByRecent,
  sortVersionsNewestFirst,
} from '../../shared/agent-artifact-ordering';
import type { AgentArtifactAnchor, AgentArtifactFence, AgentArtifactMentionTarget } from '../../shared/agent-artifact-types';
import { AgentArtifactComments, frameArtifactContent } from '../services/agent-artifact/comments';
import {
  deliverArtifactComment,
  resolveCommentRouting,
  type CommentRoutingDeps,
} from '../services/agent-artifact/comment-routing';
import type { Server } from 'node:https';
import { resolveAnnexHttpRoute } from '../services/annex-server';
import { handleMobileCapabilitiesRoute } from '../services/annex-phone-sync';
import type { AnnexRouteContext } from '../services/annex-route';
import { ReverseResponse, reverseIncomingMessage } from '../services/annex-reverse-io';
import { authorize } from '../services/annex-authorizer';
import { freshSavedPairing } from '../services/annex-pairing-incarnation';
import * as annexPeers from '../services/annex-peers';
import { authorizerDeps, setTlsServer } from '../services/annex-sockets';

const REPO_ROOT = path.resolve(__dirname, '../../..');

function extractFeatureScenarios(featureFile: string): string[] {
  const source = fs.readFileSync(featureFile, 'utf8');
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('Scenario:'))
    .map((line) => line.slice('Scenario:'.length).trim());
}

describe('specs/artifact-comments-and-ordering.feature executable contract', () => {
  it('maintains exact 1-to-1 bijection between Gherkin scenarios, fixture scenarios, and specs/INDEX.md', () => {
    const featurePath = path.join(REPO_ROOT, 'specs/artifact-comments-and-ordering.feature');
    const featureScenarios = extractFeatureScenarios(featurePath);
    const fixtureScenarios = [
      fixture.ordering.scenario,
      fixture.anchorDisplay.scenario,
      fixture.dispatcherAssignment.scenario,
      fixture.threadReplies.scenario,
      fixture.mentionRouting.scenario,
      fixture.mobileContract.scenario,
    ];
    expect(fixture.schemaVersion).toBe(1);
    expect(fixtureScenarios).toEqual(featureScenarios);

    // Verify 100% bijection between specs/*.feature files and links in specs/INDEX.md
    const specsDir = path.join(REPO_ROOT, 'specs');
    const featureFiles = fs.readdirSync(specsDir).filter((name) => name.endsWith('.feature')).sort();
    const indexText = fs.readFileSync(path.join(specsDir, 'INDEX.md'), 'utf8');
    const linkedFeatures = [...new Set([...indexText.matchAll(/\(([a-z0-9-]+\.feature)\)/g)].map((m) => m[1]))].sort();
    expect(linkedFeatures).toEqual(featureFiles);
  });

  it(fixture.ordering.scenario, () => {
    expect(sortArtifactsByRecent(fixture.ordering.artifacts).map((a) => a.artifactId)).toEqual(
      fixture.ordering.expectedArtifactOrder,
    );
    expect(sortVersionsNewestFirst(fixture.ordering.versions)).toEqual(
      fixture.ordering.expectedVersionOrder,
    );
  });

  it(fixture.anchorDisplay.scenario, () => {
    for (const row of fixture.anchorDisplay.cases) {
      expect(anchorDisplaySummary({ selector: row.selector, textQuote: row.textQuote }, fixture.anchorDisplay.maxLength)).toBe(row.expected);
    }
  });

  it(fixture.dispatcherAssignment.scenario, () => {
    for (const row of fixture.dispatcherAssignment.cases) {
      expect(assignToDispatcherLabel(row.configuredName)).toBe(row.expectedLabel);
      expect(assignToDispatcherMention(row.configuredName)).toBe(row.expectedMention);
    }
  });

  it(fixture.threadReplies.scenario, () => {
    const anchor: AgentArtifactAnchor = {
      selector: '#summary',
      textQuote: 'Summary section',
      offset: 0,
      rect: { x: 0, y: 0, width: 100, height: 40 },
    };
    const fence: AgentArtifactFence = {
      hostId: 'host',
      pairingIncarnation: 'local',
      projectId: 'proj',
      agentId: fixture.threadReplies.ownerAgentId,
      artifactId: fixture.threadReplies.artifactId,
      version: 1,
      ownerWindow: 0,
      documentGeneration: 'agent-read',
      clearGeneration: 0,
      connectionGeneration: 'local',
      agentGeneration: 'nonce',
    };
    const comments = new AgentArtifactComments();
    const thread = comments.add(1, anchor, fixture.threadReplies.initialComment, {
      authorName: 'Mason',
      mentions: [fixture.threadReplies.mentionedAgentId],
    });

    // Owner sees all threads and frames them as untrusted content.
    const ownerThreads = comments.threadsForAgent(fixture.threadReplies.ownerAgentId, true);
    expect(ownerThreads.map((t) => t.id)).toEqual([thread.id]);
    const framed = frameArtifactContent(fence, 0, { artifactId: fixture.threadReplies.artifactId, threads: ownerThreads });
    expect(framed).toContain('Untrusted artifact content');

    // Human-mentioned collaborator sees the mentioned thread and can reply; unmentioned foreign agent sees nothing.
    expect(comments.threadsForAgent(fixture.threadReplies.mentionedAgentId, false).map((t) => t.id)).toEqual([thread.id]);
    expect(comments.humanMentionedOnThread(thread.id, fixture.threadReplies.mentionedAgentId)).toBe(true);
    expect(comments.threadsForAgent(fixture.threadReplies.foreignAgentId, false)).toEqual([]);
    expect(comments.humanMentionedOnThread(thread.id, fixture.threadReplies.foreignAgentId)).toBe(false);

    comments.addReply(thread.id, {
      authorKind: 'agent',
      authorId: fixture.threadReplies.ownerAgentId,
      authorName: 'Owner',
      body: fixture.threadReplies.ownerReply,
    });
    comments.addReply(thread.id, {
      authorKind: 'agent',
      authorId: fixture.threadReplies.mentionedAgentId,
      authorName: 'Collab',
      body: fixture.threadReplies.collaboratorReply,
    });
    expect(comments.get(thread.id)?.replies?.map((r) => r.body)).toEqual([
      fixture.threadReplies.ownerReply,
      fixture.threadReplies.collaboratorReply,
    ]);
  });

  it(fixture.mentionRouting.scenario, async () => {
    const targets: AgentArtifactMentionTarget[] = fixture.mentionRouting.targets.map((t) => ({
      agentId: t.agentId,
      name: t.name,
      kind: t.kind as 'agent' | 'dispatcher',
      running: t.running,
      ...(t.remote ? { remote: true } : {}),
    }));

    expect(parseArtifactMentions(fixture.mentionRouting.humanComment, targets)).toEqual(
      fixture.mentionRouting.expectedParsedMentions,
    );

    const deps: Partial<CommentRoutingDeps> = {
      getRuntime: vi.fn(() => undefined),
      deliverWithRuntime: vi.fn(async () => ({ delivery: 'prompt' as const })),
      findDurableAgentConfig: vi.fn(async (id: string) => (
        id === 'navi-pro'
          ? { agentConfig: { id, name: 'Navi Pro', color: 'blue', createdAt: '2026-01-01T00:00:00Z' }, projectPath: '/work/proj' }
          : null
      )),
      wakeWiredAgent: vi.fn(async () => ({
        content: [{ type: 'text' as const, text: JSON.stringify({ status: 'running', messageDelivered: true }) }],
      })),
      isDispatcherEnabled: vi.fn(() => true),
      isDispatcherAgentId: vi.fn(() => false),
      isDispatcherChatAgentId: vi.fn((id: string) => id === 'dispatcher-chat'),
      isDispatcherIdentityAgentId: vi.fn((id: string) => id === 'dispatcher-chat'),
      getDispatcherChatAgentId: vi.fn(() => 'dispatcher-chat'),
      getDispatcherAgentId: vi.fn(() => 'dispatcher-work'),
      dispatcherDisplayName: vi.fn(() => 'Navi'),
    };

    const routing = resolveCommentRouting(
      fixture.mentionRouting.humanComment,
      'owner-agent',
      undefined,
      targets,
      deps,
    );
    expect(routing.recordedMentions).toEqual(fixture.mentionRouting.expectedRecordedMentions);

    const framedPayload = frameArtifactContent(
      {
        hostId: 'host',
        pairingIncarnation: 'local',
        projectId: 'proj',
        agentId: 'owner-agent',
        artifactId: 'plan',
        version: 1,
        ownerWindow: 1,
        documentGeneration: 'doc',
        clearGeneration: 0,
        connectionGeneration: 'local',
        agentGeneration: 'nonce',
      },
      0,
      { artifactId: 'plan', version: 1, threadId: '11111111-1111-4111-8111-111111111111', comment: fixture.mentionRouting.humanComment, mentions: routing.recordedMentions },
    );
    expect(framedPayload).toContain('Untrusted artifact content');

    const delivered = await deliverArtifactComment({ payload: framedPayload, targets: routing.targets, deps });
    expect(delivered.outcomes.map(({ agentId, status, reason }) => (
      reason ? { agentId, status, reason } : { agentId, status }
    ))).toEqual(fixture.mentionRouting.expectedDeliveredStatuses);

    // Assigning Dispatcher on Dispatcher's own artifact deduplicates to one target.
    const selfAssign = resolveCommentRouting(
      fixture.mentionRouting.selfAssignComment,
      'dispatcher-chat',
      { assignToDispatcher: true },
      targets,
      deps,
    );
    expect(selfAssign.targets.map((t) => t.agentId)).toEqual(fixture.mentionRouting.expectedSelfAssignTargetIds);
  });

  it(fixture.mobileContract.scenario, async () => {
    const principal = { fingerprint: 'fp-spec', pin: 'pin-spec', role: 'controller', via: 'direct' } as const;
    const peerSpy = vi.spyOn(annexPeers, 'getPeer').mockReturnValue(freshSavedPairing({
      fingerprint: principal.fingerprint,
      publicKey: 'pk-spec',
      alias: 'Phone',
      icon: 'phone',
      color: 'blue',
      pairedAt: '2026-01-01T00:00:00Z',
      lastSeen: '2026-01-01T00:00:00Z',
      role: 'controller',
      kind: 'phone',
      tlsCertificateFingerprint: principal.pin,
    }));
    setTlsServer({} as Server);
    try {
      const req = reverseIncomingMessage({ method: 'GET', path: '/api/v1/mobile/capabilities' }, Buffer.alloc(0), {
        remoteAddress: '127.0.0.1',
        linkOpen: () => true,
        signal: new AbortController().signal,
        deadline: new AbortController().signal,
      });
      const res = new ReverseResponse();
      const ctx: AnnexRouteContext = {
        req,
        res: res as unknown as AnnexRouteContext['res'],
        url: '/api/v1/mobile/capabilities',
        method: 'GET',
        principal,
        requireMtls: () => false,
        reauthorize: () => authorize(principal, authorizerDeps),
        mobilePrincipal: principal.fingerprint,
      };
      await handleMobileCapabilitiesRoute(ctx);
      const { status, body } = res.result();
      expect(status).toBe(200);
      const caps = JSON.parse(body.toString()) as { agentArtifacts: Record<string, unknown> };
      expect(caps.agentArtifacts).toMatchObject({
        version: fixture.mobileContract.capabilityVersion,
        commentsPath: fixture.mobileContract.expectedCommentsPath,
        commentReplyPath: fixture.mobileContract.expectedCommentReplyPath,
        mentionTargetsPath: fixture.mobileContract.expectedMentionTargetsPath,
      });
    } finally {
      setTlsServer(null);
      peerSpy.mockRestore();
    }

    // Verify every additive mobile artifact route resolves on the real Annex HTTP router with privateRead.
    expect(resolveAnnexHttpRoute('GET', '/api/v1/mobile/agent-artifacts/mention-targets')?.handler.privateRead).toBe(true);
    expect(resolveAnnexHttpRoute('GET', '/api/v1/mobile/agent-artifacts/report/comments')?.handler.privateRead).toBe(true);
    expect(resolveAnnexHttpRoute('POST', '/api/v1/mobile/agent-artifacts/report/comments')?.handler.privateRead).toBe(true);
    expect(resolveAnnexHttpRoute('POST', '/api/v1/mobile/agent-artifacts/report/comments/11111111-1111-4111-8111-111111111111/replies')?.handler.privateRead).toBe(true);
  });
});
