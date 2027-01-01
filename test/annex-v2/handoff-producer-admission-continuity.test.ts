import * as fs from 'fs/promises';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHandoff } from '../../src/shared/handoffs';
import {
  caller,
  catalog,
  cleanupContext,
  cleanupProducerAdmissionSeeds,
  configuredSource,
  current,
  deferred,
  fixtureDirectory,
  fixtureOwner,
  heldPostPositiveSource,
  offer,
  offerArgs,
  ownGrantIO,
  prepare,
  queuedOffer,
  receiver,
  remote,
  resultValue,
  runFixtureBody,
  setupReal,
  verifySource,
} from './__test-utils__/handoff-producer-admission-harness';

afterAll(cleanupProducerAdmissionSeeds);

describe('isolated real MCP producer domain admission', () => {
  // Real integration bodies have a category budget; protocol and hook clocks stay unchanged.
  describe('real fixture', { timeout: 15_000 }, () => {
    beforeEach(setupReal);
    afterEach(cleanupContext);

    describe('original producer continuity and admitted persistence', () => {
      it('retains original grant retirement even when Allow is restored before the queue resumes', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), seed = await offer(fx, summary);
        const before = await catalog(fx);
        const queued = await queuedOffer(fx, seed, summary);
        await fx.setGrant('off');
        await fx.setGrant('allow');
        queued.release();
        expect((await queued.pending).isError).toBe(true);
        expect(fx.host.store.list()).toEqual([seed]);
        expect(await catalog(fx)).toBe(before);
      }));

      it('preserves gate-forget-only completion, unrelated bindings and cosmetic runtime metadata', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), seed = await offer(fx, summary);
        const queued = await queuedOffer(fx, seed, summary);
        fx.gate.forgetMcpCaller(caller);
        fx.registry.agentRegistry.setRuntime(caller, 'chat');
        fx.binding.bindingManager.updateBinding(caller, receiver, { label: 'Cosmetic label' });
        fx.binding.bindingManager.bind(caller, { targetKind: 'agent', targetId: 'unrelated-fixture', label: 'Unrelated' });
        expect(fx.gate.mcpCallAccess(caller, fx.repository)).toBe('closed');
        queued.release();
        const result = await queued.pending;
        expect(result.isError).not.toBe(true);
        await verifySource(fx, parseHandoff(resultValue(result)), summary);
      }));

      it('ignores cosmetic binding changes during the actual target-project capture await', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), originalSource = fx.source.callerHandoffSource;
        let wired = false;
        vi.spyOn(fx.source, 'callerHandoffSource').mockImplementation(async (...args) => {
          const source = await originalSource(...args);
          if (!wired) {
            const producer = fx.host.producers.values().next().value;
            if (!producer) throw new Error('Missing original producer.');
            const capture: typeof producer.captureTarget = producer.captureTarget.bind(producer);
            vi.spyOn(producer, 'captureTarget').mockImplementation((target) => {
              const pending = capture(target);
              fx.binding.bindingManager.updateBinding(caller, receiver, { label: 'Cosmetic pending target' });
              return pending;
            });
            wired = true;
          }
          return source;
        });
        const record = await offer(fx, summary);
        expect(wired).toBe(true);
        await verifySource(fx, record, summary);
      }));

      it('does not adopt a replacement quick source with the same id and worktree', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), seed = await offer(fx, summary);
        const original = fx.registry.agentRegistry.get(caller);
        if (!original) throw new Error('Missing original caller.');
        const before = await catalog(fx);
        const queued = await queuedOffer(fx, seed, summary);
        fx.registry.agentRegistry.untrack(caller);
        fx.registry.agentRegistry.register(caller, { ...original });
        fx.gate.setMcpCallerQuick(caller, fx.repository);
        queued.release();
        expect((await queued.pending).isError).toBe(true);
        expect(fx.host.store.list()).toEqual([seed]);
        expect(await catalog(fx)).toBe(before);
      }));

      it('does not adopt a different registered caller worktree after preparation', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), seed = await offer(fx, summary);
        const original = fx.registry.agentRegistry.get(caller);
        if (!original) throw new Error('Missing original caller.');
        const before = await catalog(fx);
        const queued = await queuedOffer(fx, seed, summary);
        original.cwd = path.join(fixtureDirectory(), 'different-source');
        queued.release();
        expect((await queued.pending).isError).toBe(true);
        expect(fx.host.store.list()).toEqual([seed]);
        expect(await catalog(fx)).toBe(before);
      }));

      it('keeps a durable original source without a live runtime and ignores display name/color changes', async () => runFixtureBody(async () => {
        const fx = current(), config = await configuredSource(fx), summary = await prepare(fx, ['.clubhouse/**']);
        const seed = await offer(fx, summary), queued = await queuedOffer(fx, seed, summary);
        config.row.name = 'Cosmetic source'; config.row.color = 'blue';
        await config.write();
        fx.registry.agentRegistry.untrack(caller);
        fx.gate.forgetMcpCaller(caller);
        queued.release();
        const result = await queued.pending;
        expect(result.isError).not.toBe(true);
        const record = parseHandoff(resultValue(result));
        expect(record.senderName).toBe('Original source');
        await verifySource(fx, record, summary);
      }));

      it('refuses a durable source replacement with only its original createdAt changed', async () => runFixtureBody(async () => {
        const fx = current(), config = await configuredSource(fx), summary = await prepare(fx, ['.clubhouse/**']);
        const seed = await offer(fx, summary), before = await catalog(fx), queued = await queuedOffer(fx, seed, summary);
        config.row.createdAt = '2026-01-01T00:00:01.000Z';
        await config.write();
        queued.release();
        expect((await queued.pending).isError).toBe(true);
        expect(fx.host.store.list()).toEqual([seed]);
        expect(await catalog(fx)).toBe(before);
      }));

      it('rechecks retirement during the actual positive authorization await', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), seed = await offer(fx, summary);
        const permissions = await import('../../src/main/services/clubhouse-mcp/handoff-permissions');
        const approve = permissions.handoffAgreementCallApproved;
        const entered = deferred(), release = deferred();
        fixtureOwner().releases.push(release.resolve);
        vi.spyOn(permissions, 'handoffAgreementCallApproved').mockImplementation(async (...args) => {
          const allowed = await approve(...args);
          expect(allowed).toBe(true);
          entered.resolve();
          await release.promise;
          return allowed;
        });
        const before = await catalog(fx);
        const pending = fx.tools.callTool(caller, 'offer_handoff', offerArgs(summary));
        fixtureOwner().operations.push(pending);
        await entered.promise;
        await fx.setGrant('off');
        await fx.setGrant('allow');
        release.resolve();
        expect((await pending).isError).toBe(true);
        expect(fx.host.store.list()).toEqual([seed]);
        expect(await catalog(fx)).toBe(before);
      }));

      it('uses a synthetic isolated exact-call approval without changing standing Ask grants', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx);
        await fx.setGrant('ask');
        expect((await fx.tools.callTool(caller, 'offer_handoff', offerArgs(summary))).isError).toBe(true);
        const request = fx.requests.listGrantRequests()[0];
        fx.requests.takeGrantRequest(request.requestId, true);
        const before = fx.grants.getAgentGrantChanges(caller);
        await verifySource(fx, await offer(fx, summary), summary);
        expect(fx.grants.getAgentGrantChanges(caller)).toEqual(before);
        expect(fx.requests.listGrantRequests()).toEqual([]);
      }));

      it('requires still-valid consumed approval inside the queue, not merely a stable Ask grant', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), seed = await offer(fx, summary);
        await fx.setGrant('ask');
        expect((await fx.tools.callTool(caller, 'offer_handoff', offerArgs(summary))).isError).toBe(true);
        fx.requests.takeGrantRequest(fx.requests.listGrantRequests()[0].requestId, true);
        const before = await catalog(fx);
        const queued = await queuedOffer(fx, seed, summary);
        fx.requests.dropCallApprovalsFor(caller);
        queued.release();
        expect((await queued.pending).isError).toBe(true);
        expect(fx.host.store.list()).toEqual([seed]);
        expect(await catalog(fx)).toBe(before);
      }));

      it('preserves consumed Ask approval when only the general MCP gate forgets the caller', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), seed = await offer(fx, summary);
        await fx.setGrant('ask');
        expect((await fx.tools.callTool(caller, 'offer_handoff', offerArgs(summary))).isError).toBe(true);
        fx.requests.takeGrantRequest(fx.requests.listGrantRequests()[0].requestId, true);
        const queued = await queuedOffer(fx, seed, summary);
        fx.gate.forgetMcpCaller(caller);
        queued.release();
        expect((await queued.pending).isError).not.toBe(true);
        expect(fx.host.store.list()).toHaveLength(2);
      }));

      it('does not borrow consumed Ask approval for a changed exact approval context', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), seed = await offer(fx, summary);
        await fx.setGrant('ask');
        expect((await fx.tools.callTool(caller, 'offer_handoff', offerArgs(summary))).isError).toBe(true);
        fx.requests.takeGrantRequest(fx.requests.listGrantRequests()[0].requestId, true);
        const before = await catalog(fx);
        const queued = await queuedOffer(fx, seed, summary);
        fx.registry.agentRegistry.setRuntime(caller, 'chat');
        queued.release();
        expect((await queued.pending).isError).toBe(true);
        expect(fx.host.store.list()).toEqual([seed]);
        expect(await catalog(fx)).toBe(before);
      }));

      it.each(['dropped Ask approval', 'changed Ask context', 'current Ask', 'fresh Allow with changed approval/context', 'forget-only Ask'] as const)(
        'fences %s during real postpositive source verification', async (change) => runFixtureBody(async () => {
          const fx = current(), summary = await prepare(fx), peer = await remote(fx);
          const mode = change.startsWith('fresh Allow') ? 'allow' : 'ask';
          await ownGrantIO(fixtureOwner(), () => fx.grants.updateAgentGrantChanges(caller, () => ({
            changes: [{ action: 'handoff.offer', target: { kind: 'remote_dispatcher' }, mode }],
          })), fx);
          const args = { ...offerArgs(summary), to: `machine:${peer}` };
          if (mode === 'ask') {
            expect((await fx.tools.callTool(caller, 'offer_handoff', args)).isError).toBe(true);
            fx.requests.takeGrantRequest(fx.requests.listGrantRequests()[0].requestId, true);
          }
          const before = await catalog(fx), grants = fx.grants.getAgentGrantChanges(caller);
          const version = fx.requests.callApprovalVersion(caller);
          const mark = vi.spyOn(fx.host.commands, 'markUndelivered'), post = vi.spyOn(fx.machine.client, 'postToMachine');
          const notice = vi.spyOn(await import('../../src/main/services/dispatcher-federation-policy'), 'publishFederationHandoff');
          const held = await heldPostPositiveSource(fx, args);
          expect(fx.gate.mcpCallAccess(caller, fx.repository)).toBe('open');
          expect(fx.host.store.list()).toEqual([]);
          expect(await catalog(fx)).toBe(before);
          expect(mark).not.toHaveBeenCalled();
          expect(post).not.toHaveBeenCalled();
          expect(notice).not.toHaveBeenCalled();
          if (change === 'dropped Ask approval' || mode === 'allow') {
            fx.requests.dropCallApprovalsFor(caller);
            expect(fx.requests.callApprovalVersion(caller)).toBe(version + 1);
          }
          if (change === 'changed Ask context' || mode === 'allow') fx.registry.agentRegistry.setRuntime(caller, 'chat');
          if (change === 'forget-only Ask') fx.gate.forgetMcpCaller(caller);
          expect(fx.grants.getAgentGrantChanges(caller)).toEqual(grants);
          expect(await fx.source.callerHandoffSource(caller)).toMatchObject({ project: fx.project, worktreeRoot: fx.repository });
          expect(fx.hostApi.handoffHost()).toBe(fx.host);
          held.release();
          const result = await held.pending;
          if (change === 'dropped Ask approval' || change === 'changed Ask context') {
            expect.soft(result.isError).toBe(true);
            expect.soft(fx.host.store.list()).toEqual([]);
            expect.soft(await catalog(fx)).toBe(before);
            expect.soft(mark).not.toHaveBeenCalled();
            expect.soft(post).not.toHaveBeenCalled();
            expect.soft(notice).not.toHaveBeenCalled();
            await expect.soft(fs.access(path.join(fx.userData, 'handoffs.json'))).rejects.toMatchObject({ code: 'ENOENT' });
          } else {
            expect(result.isError).not.toBe(true);
            const record = parseHandoff(resultValue(result));
            await verifySource(fx, record, summary);
            expect(mark).toHaveBeenCalledExactlyOnceWith(record.id);
            expect(post).toHaveBeenCalledTimes(1);
            expect(notice).toHaveBeenCalledExactlyOnceWith(record);
            expect(JSON.parse(await catalog(fx))).toMatchObject({ entries: [{ boundTo: [record.id] }] });
          }
        }),
      );
    });
  });
});
