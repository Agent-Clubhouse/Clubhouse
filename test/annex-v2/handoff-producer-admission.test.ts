import * as nativeFs from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHandoff } from '../../src/shared/handoffs';
import type { McpToolResult } from '../../src/main/services/clubhouse-mcp/types';
import {
  acknowledgeExpected,
  admitOwner,
  attachPhaseObserver,
  bodyOwner,
  caller,
  catalog,
  cleanupContext,
  cleanupFixture,
  cleanupProducerAdmissionSeeds,
  coreCompletion,
  current,
  deferred,
  fixtureDirectory,
  fixtureOwner,
  flushMicrotasks,
  heldFixturePreparation,
  heldRelease,
  hookCompletion,
  installFixture,
  markPreparation,
  observe,
  observePhaseSettlement,
  observePreparationMcp,
  observePreparationStage,
  offer,
  ownFixtureRead,
  ownGrantIO,
  phaseControl,
  phaseUnavailable,
  prepare,
  preparationControl,
  preparationInvocation,
  preparationMcp,
  preparationUnavailable,
  preparationUnavailableOnce,
  queuedOffer,
  receiver,
  registerExpected,
  remote,
  resultValue,
  runFixtureBody,
  sentinelOwner,
  setActiveOwner,
  setupLight,
  setupReal,
  verifySource,
  windowsCleanup,
  type Completion,
  type CoreCompletion,
} from './__test-utils__/handoff-producer-admission-harness';

afterAll(cleanupProducerAdmissionSeeds);

describe('isolated real MCP producer domain admission', () => {
  // Real integration bodies have a category budget; protocol and hook clocks stay unchanged.
  describe('real fixture', { timeout: 15_000 }, () => {
    beforeEach(setupReal);
    afterEach(cleanupContext);

    it('keeps overlapping cleanup behind the original actual preparation drain', async () => runFixtureBody(async () => {
      const fx = current(), failure = new Error('Original overlap fixture caller rejection.');
      registerExpected(fixtureOwner(), [failure]);
      const grant = fx.tools.listToolGrants().find((tool) => tool.kind === 'global' && tool.name === 'offer_handoff')?.grant;
      if (!grant) throw new Error('Missing actual offer grant declaration.');
      fx.tools.registerGlobalTool('fixture_overlap_rejection', {
        description: 'Isolated actual overlapping teardown rejection control.',
        inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
      }, async () => { throw failure; }, { grant });
      const rejecting = fx.tools.callTool(caller, 'fixture_overlap_rejection', { to: receiver });
      observePhaseSettlement(fixtureOwner(), rejecting, 'rejection');
      const rejection = await rejecting.then(
        () => { throw new Error('Expected an actual registered caller rejection.'); },
        (error: unknown) => error,
      );
      expect(rejection).toBe(failure);
      const held = await heldFixturePreparation(fx);
      const stop = fx.hostApi.stopHandoffs;
      let stopCalls = 0, firstFinished = false, overlapFinished = false;
      vi.spyOn(fx.hostApi, 'stopHandoffs').mockImplementation(async () => {
        stopCalls++;
        await stop();
      });
      const first = cleanupFixture().then(
        () => { firstFinished = true; return { ok: true }; },
        (error: unknown) => { firstFinished = true; return { ok: false, error }; },
      );
      const overlap = cleanupFixture().then(
        () => { overlapFinished = true; return { ok: true }; },
        (error: unknown) => { overlapFinished = true; return { ok: false, error }; },
      );
      try {
        await Promise.race([overlap, flushMicrotasks()]);
        expect.soft(firstFinished).toBe(false);
        expect.soft(overlapFinished).toBe(false);
        expect.soft(stopCalls).toBe(0);
        expect.soft(nativeFs.existsSync(fx.userData)).toBe(true);
      } finally {
        held.release();
        try { await held.pending; } finally {
          for (const outcome of await Promise.all([first, overlap])) {
            if ('error' in outcome) {
              expect.soft(outcome.error).toBe(failure);
              await acknowledgeExpected(fixtureOwner(), outcome.error);
            }
            else expect.soft(false, 'Expected both cleanup callers to retain the original actual caller rejection.').toBe(true);
          }
          expect.soft(stopCalls).toBe(1);
          expect.soft(nativeFs.existsSync(fx.userData)).toBe(false);
        }
      }
    }));

    it('keeps admitted direct grant IO ahead of original owner directory removal', async () => runFixtureBody(async () => {
      const fx = current(), owner = fixtureOwner(), directory = fixtureDirectory(owner);
      const destination = path.join(fx.userData, 'agent-grants.json');
      const entered = deferred(), release = deferred();
      const rename: typeof nativeFs.promises.rename = nativeFs.promises.rename.bind(nativeFs.promises);
      const stop = fx.hostApi.stopHandoffs, reset = fx.requests._resetGrantRequestsForTesting;
      let stopCalls = 0, resetCalls = 0, renameEntries = 0, nativeCalls = 0, ioSettled = false, coreFinished = false;
      let source: string | undefined, nativePromise: Promise<void> | undefined, nativeError: unknown;
      let core: Promise<CoreCompletion> | undefined;
      vi.spyOn(fx.hostApi, 'stopHandoffs').mockImplementation(async () => { stopCalls++; await stop(); });
      vi.spyOn(fx.requests, '_resetGrantRequestsForTesting').mockImplementation(() => { resetCalls++; reset(); });
      vi.spyOn(nativeFs.promises, 'rename').mockImplementation((from, to) => {
        if (to !== destination) return rename(from, to);
        renameEntries++;
        return (async () => {
          if (typeof from !== 'string') throw new Error('Expected the actual settings temporary path.');
          source = from;
          expect(path.dirname(from)).toBe(fx.userData);
          expect(path.basename(from).startsWith('.agent-grants.json.tmp-')).toBe(true);
          expect((await fs.stat(from)).isFile()).toBe(true);
          expect(JSON.parse(await fs.readFile(from, 'utf8'))).toMatchObject({ agents: { [caller]: {
            changes: expect.arrayContaining([expect.objectContaining({ action: 'handoff.offer', mode: 'off' })]),
          } } });
          entered.resolve();
          await release.promise;
          nativeCalls++;
          nativePromise = rename(from, to);
          void nativePromise.then(() => {}, (error: unknown) => { nativeError = error; });
          return nativePromise;
        })();
      });
      const update = fx.grants.updateAgentGrantChanges;
      let originalGrant: ReturnType<typeof update> | undefined;
      vi.spyOn(fx.grants, 'updateAgentGrantChanges').mockImplementation((...args) => { originalGrant = update(...args); return originalGrant; });
      const actual = fx.setGrant('off');
      expect(actual).toBe(originalGrant);
      const outcome = actual.then(
        (value) => { ioSettled = true; return { status: 'fulfilled' as const, value }; },
        (error: unknown) => { ioSettled = true; return { status: 'rejected' as const, error }; },
      );
      const errors: unknown[] = [];
      try {
        await Promise.race([
          entered.promise,
          outcome.then((settled) => {
            if (settled.status === 'rejected') throw settled.error;
            throw new Error('Direct grant update settled before its actual native rename hold.');
          }),
        ]);
        expect(renameEntries).toBe(1);
        expect(nativeCalls).toBe(0);
        expect(ioSettled).toBe(false);
        // The frozen red has zero work; this successor must reserve before invocation.
        expect(owner.operations).toHaveLength(1);
        expect(owner.operations[0]).not.toBe(actual);
        expect(nativeFs.existsSync(directory)).toBe(true);
        expect(source && nativeFs.existsSync(source)).toBe(true);
        const hook = hookCompletion(owner);
        core = coreCompletion(owner);
        expect(hookCompletion(owner)).toBe(hook);
        expect(coreCompletion(owner)).toBe(core);
        const observedCore = core.then(() => { coreFinished = true; }, () => {});
        await Promise.race([observedCore, flushMicrotasks()]);
        expect.soft({
          ioSettled, nativeCalls, coreFinished,
          originalDirectoryPresent: nativeFs.existsSync(directory),
          originalUserDataPresent: nativeFs.existsSync(fx.userData),
        }, 'An already-admitted actual grant rename must precede original core completion/removal.').toEqual({
          ioSettled: false, nativeCalls: 0, coreFinished: false,
          originalDirectoryPresent: true, originalUserDataPresent: true,
        });
      } catch (error) { errors.push(error); } finally {
        release.resolve();
        if (!core) { hookCompletion(owner); core = coreCompletion(owner); }
        const settled = await Promise.allSettled([actual, core] as const);
        expect.soft(renameEntries).toBe(1);
        expect.soft(nativeCalls).toBe(1);
        expect.soft(nativePromise).toBeInstanceOf(Promise);
        expect.soft(stopCalls).toBe(1);
        expect.soft(resetCalls).toBe(1);
        expect.soft(nativeFs.existsSync(directory)).toBe(false);
        if (settled[0].status === 'fulfilled') {
          const originalOutcome = await outcome;
          expect.soft(originalOutcome.status).toBe('fulfilled');
          if (originalOutcome.status === 'fulfilled') expect.soft(settled[0].value).toBe(originalOutcome.value);
          expect.soft(settled[0].value).toMatchObject({ changes: expect.arrayContaining([expect.objectContaining({ action: 'handoff.offer', mode: 'off' })]) });
        }
        if (settled[0].status === 'rejected') {
          if (nativePromise) expect.soft(settled[0].reason).toBe(nativeError);
          errors.push(settled[0].reason);
        }
        if (settled[1].status === 'rejected') errors.push(settled[1].reason);
        else {
          expect.soft(settled[1].value.teardown).toHaveLength(7);
          if (settled[1].value.failures.length) errors.push(settled[1].value.error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw Object.assign(new Error('Original direct IO and core failures retained.'), { errors: Object.freeze(errors) });
    }));

    it.each([1, 9])('drains a real held preparation and completes teardown before reporting its original caller rejection (%i failures)', async (count) => runFixtureBody(async () => {
      const fx = current();
      const failures = Array.from({ length: count }, (_, index) => new Error(`Original fixture caller rejection ${index}.`));
      registerExpected(fixtureOwner(), failures);
      let next = 0;
      const grant = fx.tools.listToolGrants().find((tool) => tool.kind === 'global' && tool.name === 'offer_handoff')?.grant;
      if (!grant) throw new Error('Missing actual offer grant declaration.');
      const name = `fixture_teardown_rejection_${'x'.repeat(80)}`;
      fx.tools.registerGlobalTool(name, {
        description: 'Isolated fixture rejection control.',
        inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
      }, async () => { throw failures[next++]; }, { grant });
      for (const failure of failures) {
        const rejection = await fx.tools.callTool(caller, name, { to: receiver }).then(
          () => { throw new Error('Expected an actual registered caller rejection.'); },
          (error: unknown) => error,
        );
        expect(rejection).toBe(failure);
      }
      const held = await heldFixturePreparation(fx);
      const stop = vi.spyOn(fx.hostApi, 'stopHandoffs');
      const reset = vi.spyOn(fx.requests, '_resetGrantRequestsForTesting');
      let finished = false;
      let diagnostics: unknown;
      const logging = count > 1 ? vi.spyOn(console, 'error').mockImplementation((_label, rows: unknown) => { diagnostics = rows; }) : undefined;
      const cleaning = (count > 1 ? windowsCleanup() : cleanupFixture()).then(
        () => { finished = true; return { ok: true }; },
        (error: unknown) => { finished = true; return { ok: false, error }; },
      );
      logging?.mockRestore();
      let overlapFinished = false;
      const overlap = count > 1 ? cleanupFixture().then(
        () => { overlapFinished = true; return { ok: true }; },
        (error: unknown) => { overlapFinished = true; return { ok: false, error }; },
      ) : undefined;
      try {
        await flushMicrotasks();
        expect.soft(finished).toBe(false);
        expect.soft(nativeFs.existsSync(fx.userData)).toBe(true);
        expect.soft(stop).not.toHaveBeenCalled();
        if (overlap) expect.soft(overlapFinished).toBe(false);
      } finally {
        held.release();
        const prepared = await held.pending;
        const outcome = await cleaning;
        if (overlap) {
          const joined = await overlap;
          expect('error' in joined && 'error' in outcome).toBe(true);
          if ('error' in joined && 'error' in outcome) expect(joined.error).toBe(outcome.error);
        }
        expect.soft(prepared.isError).not.toBe(true);
        if ('error' in outcome) {
          if (count === 1) expect.soft(outcome.error).toBe(failures[0]);
          else {
            const error = outcome.error;
            expect.soft(error).toBeInstanceOf(Error);
            if (error && typeof error === 'object' && 'errors' in error && Array.isArray(error.errors)) {
              const originals: unknown[] = error.errors;
              expect.soft(originals).toHaveLength(count);
              failures.forEach((failure, index) => expect.soft(originals[index]).toBe(failure));
            } else expect.soft(false, 'Expected every original caller rejection after mandatory teardown.').toBe(true);
          }
          await acknowledgeExpected(fixtureOwner(), outcome.error);
        } else expect.soft(false, 'Expected original caller rejection after mandatory teardown.').toBe(true);
        expect.soft(stop).toHaveBeenCalledOnce();
        expect.soft(reset).toHaveBeenCalledOnce();
        expect.soft(nativeFs.existsSync(fx.userData)).toBe(false);
        expect.soft(current).toThrow('Producer fixture is not initialized.');
        if (count > 1) {
          expect.soft(Array.isArray(diagnostics)).toBe(true);
          if (Array.isArray(diagnostics)) {
            expect.soft(diagnostics).toHaveLength(8);
            const rows: unknown[] = diagnostics;
            const names: string[] = [];
            for (const row of rows) {
              if (row && typeof row === 'object' && 'tool' in row && typeof row.tool === 'string') {
                expect.soft(Object.keys(row).sort()).toEqual(['ageMs', 'state', 'tool']);
                expect.soft(row.tool.length).toBeLessThanOrEqual(80);
                names.push(row.tool);
              } else expect.soft(false, 'Expected bounded diagnostic metadata only.').toBe(true);
            }
            expect.soft(names).toHaveLength(8);
            expect.soft(names[0]).toHaveLength(80);
          }
        }
      }
    }));

    it.each(['clock', 'logger'] as const)('completes actual fixture teardown when its Windows %s diagnostic throws', async (port) => runFixtureBody(async () => {
      const fx = current(), held = await heldFixturePreparation(fx);
      const release = vi.fn(held.release);
      fixtureOwner().releases.push(release);
      const stop = vi.spyOn(fx.hostApi, 'stopHandoffs');
      const reset = vi.spyOn(fx.requests, '_resetGrantRequestsForTesting');
      const failure = new Error(`Original fixture ${port} diagnostic fault.`);
      let faulted = false;
      const diagnosticFailure = () => { faulted = true; throw failure; };
      const diagnostic = port === 'clock'
        ? vi.spyOn(Date, 'now').mockImplementationOnce(diagnosticFailure)
        : vi.spyOn(console, 'error').mockImplementationOnce(diagnosticFailure);
      let cleaning: Promise<void>;
      try {
        cleaning = windowsCleanup();
      } finally {
        diagnostic.mockRestore();
      }
      const observed = cleaning.then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error }),
      );
      try {
        expect.soft(faulted).toBe(true);
        expect.soft(await observed).toEqual({ ok: true });
        expect.soft(release).toHaveBeenCalledOnce();
        expect.soft(stop).toHaveBeenCalledOnce();
        expect.soft(reset).toHaveBeenCalledOnce();
        expect.soft(nativeFs.existsSync(fx.userData)).toBe(false);
        expect.soft(current).toThrow('Producer fixture is not initialized.');
      } finally {
        held.release();
        expect.soft((await held.pending).isError).not.toBe(true);
      }
    }));

    it('forwards actual preparation once when its pre-forward diagnostic clock throws', async () => runFixtureBody(async () => {
      const fx = current();
      const source = vi.spyOn(fx.source, 'callerHandoffSource');
      let faulted = false;
      const clock = vi.spyOn(Date, 'now').mockImplementationOnce(() => {
        faulted = true;
        throw new Error('Original pre-forward diagnostic clock fault.');
      });
      const pending = (async () => fx.tools.callTool(caller, 'prepare_handoff', { mode: 'worktree' }))();
      clock.mockRestore();
      const outcome = await pending.then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      expect.soft(faulted).toBe(true);
      expect.soft(source).toHaveBeenCalledOnce();
      if ('result' in outcome) expect.soft(outcome.result.isError).not.toBe(true);
      else expect.soft(false, 'Diagnostic failure masked the actual preparation.').toBe(true);
      expect.soft(nativeFs.existsSync(path.join(fx.userData, 'handoff-preparations.json'))).toBe(true);
    }));

    it('reports actual early offer settlement without entering an unreachable history hold', async () => runFixtureBody(async () => {
      const fx = current(), summary = await prepare(fx), seed = await offer(fx, summary);
      const before = await catalog(fx);
      await fx.setGrant('off');
      await expect(queuedOffer(fx, seed, summary)).rejects.toThrow('Offer settled before its actual history-queue hold:');
      expect(fx.host.store.list()).toEqual([seed]);
      expect(await catalog(fx)).toBe(before);
    }));

    it('keeps actual fixture preparation alive until teardown settles it', async () => runFixtureBody(async () => {
      const fx = current(), entered = deferred(), release = deferred();
      heldRelease(fixtureOwner(), release.resolve);
      const source = fx.source.callerHandoffSource;
      vi.spyOn(fx.source, 'callerHandoffSource').mockImplementation(async (...args) => {
        const selected = await source(...args);
        entered.resolve();
        await release.promise;
        return selected;
      });
      const pending = fx.tools.callTool(caller, 'prepare_handoff', { mode: 'worktree' });
      await entered.promise;
      let settled = false;
      const cleaning = cleanupFixture().then(() => { settled = true; });
      try {
        await flushMicrotasks();
        expect.soft(settled).toBe(false);
        expect.soft(nativeFs.existsSync(fx.userData)).toBe(true);
      } finally {
        release.resolve();
        const result = await pending;
        await cleaning;
        expect.soft(result.isError).not.toBe(true);
      }
    }));

    it('keeps current sender authority, source bytes and durable binding through a held history queue', async () => runFixtureBody(async () => {
      const fx = current(), summary = await prepare(fx);
      const seed = await offer(fx, summary);
      await verifySource(fx, seed, summary);
      const queued = await queuedOffer(fx, seed, summary);
      expect(fx.host.store.list()).toEqual([seed]);
      queued.release();
      const result = await queued.pending;
      expect(result.isError).not.toBe(true);
      await verifySource(fx, parseHandoff(resultValue(result)), summary);
      expect(fx.host.store.list()).toHaveLength(2);
      expect(fx.requests.listGrantRequests()).toEqual([]);
    }));
  });

  describe('ownership models', () => {
    beforeEach(setupLight);
    afterEach(cleanupContext);

    it('fixture read ownership reserves before synchronous reentry and returns actual work unchanged', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), gate = deferred();
      const file = path.join(fixtureDirectory(owner), 'read.txt');
      await fs.writeFile(file, 'captured read');
      const actual = gate.promise.then(() => fs.readFile(file, 'utf8'));
      let core: Promise<CoreCompletion> | undefined, starts = 0;
      const returned = ownFixtureRead(owner, () => {
        starts++;
        expect(owner.operations).toHaveLength(1);
        core = coreCompletion(owner);
        return actual;
      });
      expect(returned).toBe(actual);
      expect(() => ownFixtureRead(owner, () => { starts++; return actual; })).toThrow('Producer fixture read cannot be admitted.');
      expect(starts).toBe(1);
      expect(nativeFs.existsSync(file)).toBe(true);
      gate.resolve();
      expect(await returned).toBe('captured read');
      expect((await core!).failures).toEqual([]);
      expect((await hookCompletion(owner)).failures).toEqual([]);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it.each(['sync', 'async'] as const)('fixture read ownership preserves original %s failure through its rejecting claim', async (kind) => runFixtureBody(async () => {
      const owner = await sentinelOwner(), original = new Error('Original read failure.');
      registerExpected(owner, [original]);
      if (kind === 'sync') expect(() => ownFixtureRead(owner, () => { throw original; })).toThrow(original);
      else {
        const actual = Promise.reject(original);
        const returned = ownFixtureRead(owner, () => actual);
        expect(returned).toBe(actual);
        await expect(returned).rejects.toBe(original);
      }
      const record = await coreCompletion(owner);
      expect(record.failures).toEqual([{ stage: 'work', error: original }]);
      expect(record.error).toBe(original);
      await acknowledgeExpected(owner, original);
      expect((await hookCompletion(owner)).failures).toEqual([]);
    }));

    it.each(['before', 'after'] as const)('fixture read ownership refuses invocation when registration fails %s insertion', async (point) => runFixtureBody(async () => {
      const owner = await sentinelOwner(), original = new Error('Original read registration failure.');
      let starts = 0;
      const push = owner.operations.push.bind(owner.operations);
      owner.operations.push = (...pending) => { if (point === 'after') push(...pending); throw original; };
      expect(() => ownFixtureRead(owner, () => { starts++; return Promise.resolve('unexpected'); })).toThrow(original);
      expect(starts).toBe(0);
      const record = await coreCompletion(owner);
      expect(record.failures).toEqual(point === 'after' ? [{ stage: 'work', error: original }] : []);
      expect((await hookCompletion(owner)).failures).toEqual(record.failures);
    }));

    it('fixture read ownership keeps late body lifetime separate from manual core completion', async () => runFixtureBody(async () => {
      const original = fixtureOwner(), owner = await sentinelOwner(), bodyGate = deferred(), reached = deferred();
      const file = path.join(fixtureDirectory(owner), 'body-read.txt');
      await fs.writeFile(file, 'original body');
      const actual = observe(owner, 'body', async () => {
        expect(await ownFixtureRead(owner, () => fs.readFile(file, 'utf8'))).toBe('original body');
        await cleanupFixture(owner);
        reached.resolve();
        await bodyGate.promise;
      });
      setActiveOwner(owner);
      try {
        await Promise.race([reached.promise, actual.then(() => { throw new Error('Body settled before its continuation.'); })]);
        expect(owner.complete).toBe(false);
        expect(() => admitOwner()).toThrow('Previous producer fixture owner is unfinished');
      } finally {
        bodyGate.resolve();
        try { await actual; expect((await hookCompletion(owner)).failures).toEqual([]); }
        finally { setActiveOwner(original); }
      }
    }));

    it('fixture read ownership retains unrelated mandatory cleanup failures', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), original = new Error('Original rejected read.'), cleanup = new Error('Original cleanup failure.');
      registerExpected(owner, [original]);
      owner.teardown.unshift(() => { throw cleanup; });
      await expect(ownFixtureRead(owner, () => Promise.reject(original))).rejects.toBe(original);
      const record = await coreCompletion(owner);
      expect(record.failures).toEqual([{ stage: 'work', error: original }, { stage: 'teardown', error: cleanup }]);
      await expect(acknowledgeExpected(owner, record.error)).rejects.toThrow();
      expect((await hookCompletion(owner)).failures).toEqual(record.failures);
    }));

    it.each([
      { label: 'ready true absent error', result: { content: [{ type: 'text', text: '{"ready":true}' }] }, ready: true, isError: 'absent', error: 'none' },
      { label: 'exact16KiB JSON', result: { content: [{ type: 'text', text: '{"ready":true}' + ' '.repeat(16 * 1024 - 14) }] }, ready: true, isError: 'absent', error: 'none' },
      { label: 'structured not ready without tool error', result: { content: [{ type: 'text', text: '{"ready":false,"reason":"filesystem_failed","findings":["private"]}' }] }, ready: false, isError: 'absent', error: 'filesystem_failed' },
      { label: 'generic tool error', result: { content: [{ type: 'text', text: 'Private generic error text.' }], isError: true }, ready: 'unknown', isError: true, error: 'unknown' },
      { label: 'explicit false tool error', result: { content: [{ type: 'text', text: '{"ready":true}' }], isError: false }, ready: true, isError: false, error: 'none' },
      { label: 'malformed JSON', result: { content: [{ type: 'text', text: '{private' }] }, ready: 'unknown', isError: 'absent', error: 'unknown' },
      { label: 'oversize ASCII', result: { content: [{ type: 'text', text: ' '.repeat(16 * 1024) + '{"ready":true}' }] }, ready: 'unknown', isError: 'absent', error: 'unknown' },
      { label: 'oversize UTF8', result: { content: [{ type: 'text', text: 'é'.repeat(9 * 1024) }] }, ready: 'unknown', isError: 'absent', error: 'unknown' },
      { label: 'unexpected content', result: { content: [{ type: 'image', text: '{"ready":true}' }] }, ready: 'unknown', isError: 'absent', error: 'unknown' },
      { label: 'nonboolean ready', result: { content: [{ type: 'text', text: '{"ready":"true"}' }] }, ready: 'unknown', isError: 'absent', error: 'unknown' },
      { label: 'unknown reason', result: { content: [{ type: 'text', text: '{"ready":false,"reason":"private/path"}' }] }, ready: false, isError: 'absent', error: 'unknown' },
    ])('preparation observation classifies $label without changing actual metadata', async ({ result, ready, isError, error }) => runFixtureBody(async () => {
      const { observer, lines } = preparationControl(), actual = Promise.resolve(result as McpToolResult);
      observePreparationMcp(observer, actual);
      expect(await actual).toBe(result);
      expect(preparationMcp(result)).toEqual({ ready, isError, error });
      expect(observer.rows.mcp).toMatchObject({ ready, isError, error, event: 'fulfilled' });
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain('private');
      expect(Object.isFrozen(observer.rows.mcp)).toBe(true);
    }));

    it.each(['invalid-isError', 'throwing-content'] as const)('preparation observation retains actual %s metadata and marks unavailable', async (fault) => runFixtureBody(async () => {
      const { observer, lines } = preparationControl();
      const value = fault === 'invalid-isError' ? { isError: 'private invalid metadata' }
        : Object.defineProperty({}, 'content', { get: () => { throw new Error('Private metadata getter failure.'); } });
      const actual = Promise.resolve(value as McpToolResult);
      observePreparationMcp(observer, actual);
      expect(await actual).toBe(value);
      expect(observer.unavailable).toBe(true);
      expect(observer.rows.mcp).toBeUndefined();
      expect(lines).toEqual([preparationUnavailable]);
    }));

    it('preparation observation retains original rejected MCP promise without inferring not-ready', async () => runFixtureBody(async () => {
      const { observer, lines } = preparationControl(), error = Object.assign(new Error('Private MCP rejection.'), { code: 'git_failed' });
      const actual = Promise.reject<McpToolResult>(error);
      observePreparationMcp(observer, actual);
      await expect(actual).rejects.toBe(error);
      expect(observer.rows.mcp).toMatchObject({ event: 'rejected', ready: 'unknown', isError: 'absent', error: 'git_failed' });
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain('Private');
    }));

    it('preparation observation marks successful MCP with missing actual stage coverage unavailable', async () => runFixtureBody(async () => {
      const { observer, lines } = preparationControl(), value: McpToolResult = { content: [{ type: 'text', text: '{"ready":true}' }] };
      observer.selected = true;
      const actual = Promise.resolve(value);
      observePreparationMcp(observer, actual);
      expect(await actual).toBe(value);
      expect(observer.rows.mcp).toBeUndefined();
      expect(observer.unavailable).toBe(true);
      expect(lines).toEqual([preparationUnavailable]);
    }));

    it.each(['fulfilled', 'rejected', 'threw'] as const)('preparation observation preserves original this args promise value and %s outcome', async (kind) => runFixtureBody(async () => {
      const { observer, lines } = preparationControl(), receiver = Object.freeze({ identity: 'original receiver' }), arg = Object.freeze({ identity: 'original argument' });
      const value = Object.freeze({ ready: true, manifest: 'not serialized' }), error = Object.assign(new Error('Private original stage error.'), { code: 'filesystem_failed' });
      let calls = 0;
      const actual = kind === 'rejected' ? Promise.reject(error) : Promise.resolve(value);
      function original(this: unknown, input: typeof arg) {
        calls++;
        expect(this).toBe(receiver);
        expect(input).toBe(arg);
        if (kind === 'threw') throw error;
        return actual;
      }
      if (kind === 'threw') expect(() => observer.context.run(observer, () => observePreparationStage(observer, 'outer', original, receiver, [arg]))).toThrow(error);
      else {
        const returned = observer.context.run(observer, () => observePreparationStage(observer, 'outer', original, receiver, [arg]));
        expect(returned).toBe(actual);
        if (kind === 'rejected') await expect(returned).rejects.toBe(error);
        else expect(await returned).toBe(value);
      }
      expect(calls).toBe(1);
      expect(observer.rows['outer-entered']?.event).toBe('entered');
      expect(observer.rows['outer-settled']).toMatchObject({ event: kind, error: kind === 'fulfilled' ? 'none' : 'filesystem_failed' });
      expect(lines).toHaveLength(2);
      expect(lines.join('\n')).not.toContain('Private');
    }));

    it('preparation observation retains early entry and actual pending settlement without manufacturing readiness', async () => runFixtureBody(async () => {
      const { observer, lines } = preparationControl(), gate = deferred(), value = Object.freeze({ ready: true });
      const raw = gate.promise.then(() => value);
      const actual = observer.context.run(observer, () => observePreparationStage(observer, 'outer', () => raw, undefined, []));
      expect(actual).toBe(raw);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observer.rows['outer-entered']?.event).toBe('entered');
      expect(observer.rows['outer-settled']).toBeUndefined();
      expect(observer.rows.mcp).toBeUndefined();
      expect(lines).toHaveLength(1);
      gate.resolve();
      expect(await actual).toBe(value);
      expect(observer.rows['outer-settled']).toMatchObject({ event: 'fulfilled', ready: true });
    }));

    it('preparation observation masks unrelated reentrant calls and marks repeated selected coverage unavailable', async () => runFixtureBody(async () => {
      const { observer, lines } = preparationControl(), value = Object.freeze({ ready: true });
      let calls = 0;
      const original = () => { calls++; return Promise.resolve(value); };
      await observer.context.run(observer, () => observePreparationStage(observer, 'outer', original, undefined, []));
      const prior = lines.length;
      expect(await observer.context.run(observer, () => preparationInvocation(observer, false, () => observePreparationStage(observer, 'outer', original, undefined, [])))).toBe(value);
      expect(lines).toHaveLength(prior);
      expect(observer.unavailable).toBe(false);
      expect(await observer.context.run(observer, () => observePreparationStage(observer, 'outer', original, undefined, []))).toBe(value);
      expect(calls).toBe(3);
      expect(observer.unavailable).toBe(true);
      expect(lines.filter((line) => line === preparationUnavailable)).toHaveLength(1);
    }));

    it.each(['clock', 'regression', 'nonfinite', 'construction', 'slot-storage', 'storage', 'serialization', 'publisher', 'baseline'] as const)(
      'preparation observation contains %s fault while original work and teardown settle', async (fault) => runFixtureBody(async () => {
        const owner = await sentinelOwner(), { observer, lines } = preparationControl();
        const marker = path.join(fixtureDirectory(owner), 'actual-stage-work');
        let calls = 0, attempts = 0, teardowns = 0;
        owner.teardown.unshift(() => { teardowns++; });
        const publish = observer.publish;
        observer.publish = (line) => { attempts++; if (fault === 'publisher') throw new Error('Optional publisher failure.'); publish(line); };
        if (fault === 'clock') observer.clock = () => { throw new Error('Optional clock failure.'); };
        if (fault === 'regression') observer.clock = () => observer.baseline! - 1;
        if (fault === 'nonfinite') observer.clock = () => Number.NaN;
        if (fault === 'construction') observer.build = () => { throw new Error('Optional builder failure.'); };
        if (fault === 'slot-storage') vi.spyOn(observer.claimed, 'add').mockImplementation(() => { throw new Error('Optional slot storage failure.'); });
        if (fault === 'storage') observer.rows = new Proxy({}, { set: () => { throw new Error('Optional row storage failure.'); } });
        if (fault === 'serialization') observer.serialize = () => 'x'.repeat(256);
        if (fault === 'baseline') observer.baseline = undefined;
        const raw = fs.writeFile(marker, 'actual'); owner.operations.push(raw);
        const actual = observer.context.run(observer, () => observePreparationStage(observer, 'snapshot', () => { calls++; return raw; }, undefined, []));
        expect(actual).toBe(raw);
        await actual;
        expect(calls).toBe(1);
        expect(observer.unavailable).toBe(true);
        expect(observer.noticeAttempted).toBe(true);
        expect(attempts).toBe(fault === 'publisher' ? 2 : 1);
        expect(lines).toEqual(fault === 'publisher' ? [] : [preparationUnavailable]);
        expect((await hookCompletion(owner)).failures).toEqual([]);
        expect(teardowns).toBe(1);
        expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
      }));

    it.each(['before', 'after'] as const)('preparation observation preserves once forwarding through context failure %s invocation', async (when) => runFixtureBody(async () => {
      const { observer, lines } = preparationControl(), value = Object.freeze({ ready: true });
      const raw = Promise.resolve(value);
      let calls = 0;
      vi.spyOn(observer.context, 'run').mockImplementation((_store, callback) => {
        if (when === 'after') callback();
        throw new Error('Optional context failure.');
      });
      const actual = preparationInvocation(observer, true, () => { calls++; return raw; });
      expect(actual).toBe(raw);
      expect(await actual).toBe(value);
      expect(calls).toBe(1);
      expect(observer.unavailable).toBe(true);
      expect(lines).toEqual([]); // Functional caller ledger registration precedes this deferred optional notice.
      preparationUnavailableOnce(observer);
      expect(lines).toEqual([preparationUnavailable]);
    }));

    it.each(['clock', 'serialization', 'publisher'] as const)('preparation observation contains reentrant %s failure after original fences', async (port) => runFixtureBody(async () => {
      const owner = await sentinelOwner(), { observer, lines } = preparationControl();
      const error = new Error('Optional reentrant preparation port failure.');
      let calls = 0, joined: Promise<CoreCompletion> | undefined, hook: Promise<Completion> | undefined;
      const fail = () => { hook = hookCompletion(owner); joined = coreCompletion(owner); throw error; };
      if (port === 'clock') observer.clock = fail;
      if (port === 'serialization') observer.serialize = fail;
      if (port === 'publisher') observer.publish = fail;
      const raw = fs.writeFile(path.join(fixtureDirectory(owner), 'actual'), 'owned'); owner.operations.push(raw);
      const actual = observer.context.run(observer, () => observePreparationStage(observer, 'outer', () => { calls++; return raw; }, undefined, []));
      expect(actual).toBe(raw);
      await actual;
      expect(owner.retiring).toBe(true);
      expect(coreCompletion(owner)).toBe(joined);
      expect(hookCompletion(owner)).toBe(hook);
      expect((await coreCompletion(owner)).failures).toEqual([]);
      expect((await hookCompletion(owner)).failures).toEqual([]);
      expect(calls).toBe(1);
      expect(observer.unavailable).toBe(true);
      expect(observer.noticeAttempted).toBe(true);
      expect(lines).toEqual(port === 'publisher' ? [] : [preparationUnavailable]);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it('preparation observation stops an in-flight rich row after reserved-slot clock reentry', async () => runFixtureBody(async () => {
      const { observer, lines } = preparationControl(), value = Object.freeze({ ready: true });
      const clock = observer.clock;
      observer.clock = () => {
        markPreparation(observer, 'outer-entered', (elapsedMs) => ({ owner: 1, stage: 'outer', event: 'entered', elapsedMs }));
        return clock();
      };
      let calls = 0;
      const raw = Promise.resolve(value);
      const actual = observer.context.run(observer, () => observePreparationStage(observer, 'outer', () => { calls++; return raw; }, undefined, []));
      expect(actual).toBe(raw);
      expect(await actual).toBe(value);
      expect(calls).toBe(1);
      expect(observer.unavailable).toBe(true);
      expect(lines).toEqual([preparationUnavailable]);
      expect(observer.rows).toEqual({});
    }));

    it('preparation observation forwards nested already-admitted work after fenced publisher reentry', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), { observer, lines } = preparationControl(), release = deferred();
      const marker = path.join(fixtureDirectory(owner), 'nested-work');
      let calls = 0, lateStarts = 0, refusal: unknown, joined: Promise<CoreCompletion> | undefined, hook: Promise<Completion> | undefined, present = false;
      owner.teardown.unshift(() => { present = nativeFs.readFileSync(marker, 'utf8') === 'actual nested work'; });
      const publish = observer.publish;
      observer.publish = (line) => {
        publish(line);
        if (line.includes('"stage":"outer"') && line.includes('"event":"entered"')) {
          hook = hookCompletion(owner); joined = coreCompletion(owner);
          try { bodyOwner.run(owner, () => runFixtureBody(async () => { lateStarts++; })); } catch (error) { refusal = error; }
        }
      };
      const raw = observer.context.run(observer, () => release.promise.then(() => observePreparationStage(observer, 'transfer', () => {
        calls++; expect(owner.retiring).toBe(true); return fs.writeFile(marker, 'actual nested work');
      }, undefined, [])));
      owner.operations.push(raw);
      const actual = observer.context.run(observer, () => observePreparationStage(observer, 'outer', () => raw, undefined, []));
      expect(actual).toBe(raw);
      expect(owner.retiring).toBe(true);
      expect(coreCompletion(owner)).toBe(joined);
      expect(hookCompletion(owner)).toBe(hook);
      expect(refusal).toBeInstanceOf(Error);
      expect(lateStarts).toBe(0);
      try { expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(true); }
      finally { release.resolve(); }
      await actual;
      expect((await coreCompletion(owner)).failures).toEqual([]);
      expect((await hookCompletion(owner)).failures).toEqual([]);
      expect(calls).toBe(1);
      expect(present).toBe(true);
      expect(observer.rows['transfer-settled']?.event).toBe('fulfilled');
      expect(lines.length).toBeLessThanOrEqual(9);
    }));

    it('grant IO ownership reserves before synchronous start reentry and returns actual work unchanged', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), gate = deferred(), marker = path.join(fixtureDirectory(owner), 'actual-write');
      const value = Object.freeze({ original: 'actual result' });
      let starts = 0, refusedStarts = 0, visible = false, coreFinished = false, sawFile = false;
      let original: Promise<typeof value> | undefined, core: Promise<CoreCompletion> | undefined, hook: Promise<Completion> | undefined, refusal: unknown;
      owner.teardown.unshift(() => { sawFile = nativeFs.readFileSync(marker, 'utf8') === 'owned'; });
      const actual = ownGrantIO(owner, () => {
        starts++;
        visible = owner.operations.length === 1;
        hook = hookCompletion(owner);
        core = coreCompletion(owner);
        try { ownGrantIO(owner, () => { refusedStarts++; return fs.writeFile(marker, 'unadmitted'); }); }
        catch (error) { refusal = error; }
        original = gate.promise.then(async () => { await fs.writeFile(marker, 'owned'); return value; });
        return original;
      });
      expect(actual).toBe(original);
      expect(visible).toBe(true);
      expect(starts).toBe(1);
      expect(refusedStarts).toBe(0);
      expect(refusal).toBeInstanceOf(Error);
      expect(coreCompletion(owner)).toBe(core);
      expect(hookCompletion(owner)).toBe(hook);
      const observed = coreCompletion(owner).then(() => { coreFinished = true; });
      try {
        await Promise.race([observed, flushMicrotasks()]);
        expect.soft(coreFinished).toBe(false);
        expect.soft(nativeFs.existsSync(fixtureDirectory(owner))).toBe(true);
      } finally { gate.resolve(); }
      expect(await actual).toBe(value);
      expect((await coreCompletion(owner)).failures).toEqual([]);
      expect((await hookCompletion(owner)).failures).toEqual([]);
      expect(sawFile).toBe(true);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it.each(['sync', 'async'] as const)('grant IO ownership preserves original %s rejection through one rejected claim', async (kind) => runFixtureBody(async () => {
      const owner = await sentinelOwner(), syncError = new Error('Original synchronous grant-work failure.');
      let original: Promise<string> | undefined, returned: Promise<string> | undefined, error: unknown, starts = 0;
      try {
        returned = ownGrantIO(owner, () => {
          starts++;
          if (kind === 'sync') throw syncError;
          original = fs.readFile(path.join(fixtureDirectory(owner), 'actual-missing'), 'utf8');
          return original;
        });
      } catch (reason) { error = reason; }
      if (kind === 'async') {
        expect(returned).toBe(original);
        error = await returned!.then(() => { throw new Error('Expected the actual missing-file error.'); }, (reason: unknown) => reason);
        expect(await original!.catch((reason: unknown) => reason)).toBe(error);
      } else expect(error).toBe(syncError);
      expect(starts).toBe(1);
      if (!(error instanceof Error)) throw new Error('Expected an original operation Error reference.');
      await new Promise<void>((resolve) => setImmediate(resolve));
      registerExpected(owner, [error]);
      const record = await coreCompletion(owner);
      expect(record.failures).toHaveLength(1);
      expect(record.failures[0].stage).toBe('work');
      expect(record.failures[0].error).toBe(error);
      expect(record.error).toBe(error);
      await acknowledgeExpected(owner, error);
      expect((await hookCompletion(owner)).failures).toEqual([]);
      expect(owner.final?.failures[0].error).toBe(error);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it.each(['before', 'after'] as const)('grant IO ownership does not invoke work when registration fails %s insertion', async (when) => runFixtureBody(async () => {
      const owner = await sentinelOwner(), error = new Error('Original reservation registration fault.');
      let starts = 0, joined: Promise<CoreCompletion> | undefined;
      if (when === 'after') registerExpected(owner, [error]);
      const push = owner.operations.push.bind(owner.operations);
      const registration = vi.spyOn(owner.operations, 'push').mockImplementation((...claims) => {
        if (when === 'after') { push(...claims); joined = coreCompletion(owner); }
        throw error;
      });
      expect(() => ownGrantIO(owner, () => { starts++; return fs.writeFile(path.join(fixtureDirectory(owner), 'unstarted'), 'bad'); })).toThrow(error);
      registration.mockRestore();
      expect(starts).toBe(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const core = coreCompletion(owner);
      if (joined) expect(core).toBe(joined);
      const record = await core;
      if (when === 'after') {
        expect(record.failures).toHaveLength(1);
        expect(record.failures[0].error).toBe(error);
        await acknowledgeExpected(owner, error);
      } else expect(record.failures).toEqual([]);
      expect((await hookCompletion(owner)).failures).toEqual([]);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it('grant IO ownership retains an extra teardown error outside expected work acknowledgment', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), workError = new Error('Original grant IO failure.'), teardownError = new Error('Original additional teardown failure.');
      registerExpected(owner, [workError]);
      owner.teardown.unshift(() => { throw teardownError; });
      const actual = ownGrantIO(owner, () => Promise.reject(workError));
      await expect(actual).rejects.toBe(workError);
      const record = await coreCompletion(owner);
      expect(record.failures.map((failure) => failure.error)).toEqual([workError, teardownError]);
      await expect(acknowledgeExpected(owner, record.error)).rejects.toThrow();
      expect(owner.acknowledged.size).toBe(0);
      expect((await hookCompletion(owner)).failures).toEqual(record.failures);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it('grant IO ownership permits body-to-core completion while retaining later body lifetime and stale admission', async () => runFixtureBody(async () => {
      const original = fixtureOwner(), owner = await sentinelOwner(), ioGate = deferred(), bodyGate = deferred(), reached = deferred();
      const marker = path.join(fixtureDirectory(owner), 'actual-owned-write');
      setActiveOwner(owner);
      const actualBody = observe(owner, 'body', async () => {
        const actualIO = ownGrantIO(owner, () => ioGate.promise.then(() => fs.writeFile(marker, 'owned')));
        const cleaning = cleanupFixture(owner);
        ioGate.resolve();
        await actualIO;
        await cleaning;
        reached.resolve();
        await bodyGate.promise;
      });
      let hook: Promise<Completion> | undefined;
      try {
        await Promise.race([reached.promise, actualBody.then(() => { throw new Error('Body ended before its continuation hold.'); })]);
        hook = hookCompletion(owner);
        expect(owner.complete).toBe(false);
        expect(() => admitOwner()).toThrow('Previous producer fixture owner is unfinished');
      } finally {
        bodyGate.resolve();
        try { await actualBody; await (hook ?? hookCompletion(owner)); }
        finally { setActiveOwner(original); }
      }
      setActiveOwner(owner);
      const next = await sentinelOwner(admitOwner());
      let starts = 0;
      try {
        expect(() => ownGrantIO(owner, () => { starts++; return fs.writeFile(path.join(fixtureDirectory(next), 'late'), 'bad'); })).toThrow('Producer fixture grant IO cannot be admitted.');
        expect(starts).toBe(0);
        expect(nativeFs.existsSync(fixtureDirectory(next))).toBe(true);
        expect(next.operations).toHaveLength(0);
      } finally { await hookCompletion(next); setActiveOwner(original); }
    }));
  });

  describe('real fixture', { timeout: 15_000 }, () => {
    beforeEach(setupReal);
    afterEach(cleanupContext);

    it('grant IO ownership binds exposed grants and rejects a mismatched fixture before remote effects', async () => runFixtureBody(async () => {
      const fx = current(), owner = fixtureOwner(), update = fx.grants.updateAgentGrantChanges;
      let starts = 0, original: ReturnType<typeof update> | undefined;
      vi.spyOn(fx.grants, 'updateAgentGrantChanges').mockImplementation((...args) => { starts++; original = update(...args); return original; });
      const peer = vi.spyOn(fx.machine.peers, 'addPeer');
      expect(() => remote({ ...fx })).toThrow('Producer grant IO requires its original fixture owner.');
      expect(starts).toBe(0);
      expect(peer).not.toHaveBeenCalled();
      const actual = fx.setGrant('off');
      expect(actual).toBe(original);
      expect((await actual)?.changes).toEqual(expect.arrayContaining([expect.objectContaining({ mode: 'off' })]));
      expect(starts).toBe(1);
      await cleanupFixture(owner);
      expect(() => fx.setGrant('allow')).toThrow('Producer fixture grant IO cannot be admitted.');
      expect(() => remote(fx)).toThrow('Producer fixture grant IO cannot be admitted.');
      expect(owner.operations).toHaveLength(0);
    }));

    it('grant IO ownership records a whole remote helper rejection once without a nested claim', async () => runFixtureBody(async () => {
      const fx = current(), owner = fixtureOwner(), error = new Error('Original remote grant rejection.'), ready = fx.machine.client.isMachineConnected;
      registerExpected(owner, [error]);
      vi.spyOn(fx.grants, 'updateAgentGrantChanges').mockRejectedValueOnce(error);
      await expect(remote(fx)).rejects.toBe(error);
      expect(fx.machine.client.isMachineConnected).toBe(ready);
      const record = await coreCompletion(owner);
      expect(record.failures).toHaveLength(1);
      expect(record.failures[0].stage).toBe('work');
      expect(record.failures[0].error).toBe(error);
      await acknowledgeExpected(owner, error);
    }));
  });

  describe('ownership models', () => {
    beforeEach(setupLight);
    afterEach(cleanupContext);

    it.each(['manual', 'hook'] as const)('phase observer retains first %s origin and reserved late terminal slots through actual release reentry', async (origin) => runFixtureBody(async () => {
      const owner = await sentinelOwner(), { observer, lines } = phaseControl(owner);
      const bodyGate = deferred(), workGate = deferred(), reached = deferred();
      let releases = 0, teardowns = 0;
      const fences: Array<{ retiring: boolean; core?: Promise<CoreCompletion> }> = [];
      owner.teardown.unshift(() => { teardowns++; });
      const work = workGate.promise.then(() => fs.writeFile(path.join(fixtureDirectory(owner), 'actual-work'), 'owned'));
      owner.operations.push(work);
      observePhaseSettlement(owner, work, 'preparation');
      let reenteredHook: Promise<Completion> | undefined, reenteredCore: Promise<CoreCompletion> | undefined;
      const release = heldRelease(owner, () => {
        releases++;
        reenteredHook = hookCompletion(owner);
        reenteredCore = coreCompletion(owner, 'other');
        workGate.resolve();
      }, true);
      const publishing = observer.publish;
      observer.publish = (line) => {
        publishing(line);
        if (line.includes('core-created-')) {
          fences.push({ retiring: owner.retiring, core: owner.core });
          reenteredCore = coreCompletion(owner, 'other');
        }
        if (line.includes('hold-release-') && line.includes('-enter')) release('other');
      };
      const actual = observe(owner, 'body', async () => { reached.resolve(); await bodyGate.promise; });
      await reached.promise;
      let joining: Promise<Completion> | undefined;
      if (origin === 'manual') {
        const original = coreCompletion(owner, 'manual');
        for (let repeat = 0; repeat < 20; repeat++) expect(coreCompletion(owner, 'other')).toBe(original);
        release('body');
        await original;
      } else joining = hookCompletion(owner);
      const core = coreCompletion(owner);
      expect(fences).toEqual([{ retiring: true, core }]);
      expect((await core).failures).toEqual([]);
      expect(reenteredCore).toBe(core);
      expect(reenteredHook).toBe(joining ?? hookCompletion(owner));
      joining ??= hookCompletion(owner);
      expect(owner.complete).toBe(false);
      expect(observer.rows.complete).toBeUndefined();
      expect(observer.rows.hook).toBeUndefined();
      expect(observer.rows.coreEntry?.phase).toBe(`core-created-${origin}`);
      expect(observer.rows.releaseEntry?.phase).toBe(`hold-release-${origin === 'manual' ? 'body' : 'hook'}-enter`);
      expect(observer.rows.releaseReturn?.phase).toBe(`hold-release-${origin === 'manual' ? 'body' : 'hook'}-returned`);
      bodyGate.resolve();
      await actual;
      expect((await joining).failures).toEqual([]);
      for (let repeat = 0; repeat < 20; repeat++) { release('other'); expect(hookCompletion(owner)).toBe(joining); }
      expect(releases).toBe(1);
      expect(teardowns).toBe(1);
      expect(observer.rows.body?.phase).toBe('body-fulfilled');
      expect(observer.rows.complete?.phase).toBe('owner-complete');
      expect(observer.rows.hook?.phase).toBe('hook-fulfilled');
      expect(lines).toHaveLength(Object.keys(observer.rows).length);
      expect(lines.length).toBeLessThanOrEqual(12);
      for (const row of Object.values(observer.rows)) expect(Object.isFrozen(row)).toBe(true);
      expect(new Set(lines).size).toBe(lines.length);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it('phase observer leaves owner and hook terminal slots for a genuinely late original hook', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), { observer, lines } = phaseControl(owner);
      const actual = observe(owner, 'body', async () => { await cleanupFixture(owner); });
      await actual;
      const core = coreCompletion(owner);
      expect((await core).failures).toEqual([]);
      for (let repeat = 0; repeat < 20; repeat++) expect(coreCompletion(owner, 'hook')).toBe(core);
      expect(observer.rows.body?.phase).toBe('body-fulfilled');
      expect(observer.rows.complete).toBeUndefined();
      expect(observer.rows.hook).toBeUndefined();
      expect(owner.complete).toBe(false);
      const hook = hookCompletion(owner);
      expect((await hook).failures).toEqual([]);
      expect(observer.rows.coreEntry?.phase).toBe('core-created-manual');
      expect(observer.rows.hookEntry?.phase).toBe('hook-request-fenced');
      expect(observer.rows.complete?.phase).toBe('owner-complete');
      expect(observer.rows.hook?.phase).toBe('hook-fulfilled');
      expect(lines).toHaveLength(7);
    }));

    it('phase observer attributes immediate late registration release to its actual other invocation', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), { observer } = phaseControl(owner), gate = deferred(), entered = deferred();
      const actual = observe(owner, 'body', async () => { entered.resolve(); await gate.promise; });
      await entered.promise;
      const hook = hookCompletion(owner);
      let releases = 0;
      const release = heldRelease(owner, () => { releases++; }, true);
      release('body');
      expect(observer.rows.releaseEntry?.phase).toBe('hold-release-other-enter');
      expect(observer.rows.releaseReturn?.phase).toBe('hold-release-other-returned');
      expect(observer.rows.coreEntry?.phase).toBe('core-created-hook');
      expect(owner.complete).toBe(false);
      gate.resolve();
      await actual;
      expect((await hook).failures).toEqual([]);
      expect(releases).toBe(1);
      expect(observer.rows.complete?.phase).toBe('owner-complete');
      expect(observer.rows.hook?.phase).toBe('hook-fulfilled');
    }));

    it('phase observer baseline failure remains unavailable while actual owner accounting continues', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), lines: unknown[] = [];
      const logging = vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(line); });
      const clock = vi.spyOn(performance, 'now').mockImplementationOnce(() => { throw new Error('Optional baseline fault.'); });
      try { attachPhaseObserver(owner); } finally { clock.mockRestore(); logging.mockRestore(); }
      expect(owner.phases?.unavailable).toBe(true);
      expect(lines).toEqual([phaseUnavailable]);
      await observe(owner, 'body', async () => { await fs.writeFile(path.join(fixtureDirectory(owner), 'actual'), 'owned'); });
      expect((await hookCompletion(owner)).failures).toEqual([]);
      expect(owner.complete).toBe(true);
      expect(owner.phases?.rows).toEqual({});
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it.each(['clock', 'regression', 'nonfinite', 'construction', 'slot-storage', 'storage', 'serialization', 'publisher'] as const)('phase observer contains %s faults without changing actual promises errors or teardown', async (fault) => runFixtureBody(async () => {
      const owner = await sentinelOwner(), { observer, lines } = phaseControl(owner);
      const releaseError = new Error('Original actual phase-control release failure.');
      const bodyError = new Error('Original actual phase-control body failure.');
      let releases = 0, teardowns = 0, publicationAttempts = 0;
      owner.teardown.unshift(() => { teardowns++; });
      const publish = observer.publish;
      observer.publish = (line) => {
        publicationAttempts++;
        if (fault === 'publisher') throw new Error('Optional publisher fault.');
        publish(line);
      };
      if (fault === 'clock') observer.clock = () => { throw new Error('Optional clock fault.'); };
      if (fault === 'regression') observer.clock = () => (observer.baseline ?? 0) - 1;
      if (fault === 'nonfinite') observer.clock = () => Number.NaN;
      if (fault === 'construction') observer.build = () => { throw new Error('Optional construction fault.'); };
      if (fault === 'slot-storage') vi.spyOn(observer.claimed, 'add').mockImplementation(() => { throw new Error('Optional slot reservation fault.'); });
      if (fault === 'storage') observer.rows = new Proxy({}, { set: () => { throw new Error('Optional row storage fault.'); } });
      if (fault === 'serialization') observer.serialize = () => { throw new Error('Optional serialization fault.'); };
      const release = heldRelease(owner, () => { releases++; throw releaseError; }, true);
      const actual = observe(owner, 'body', async () => { throw bodyError; });
      await expect(actual).rejects.toBe(bodyError);
      expect(owner.body).not.toBe(actual);
      const hook = hookCompletion(owner), core = coreCompletion(owner);
      expect(coreCompletion(owner)).toBe(core);
      expect(hookCompletion(owner)).toBe(hook);
      const record = await core, final = await hook;
      release();
      expect(record.failures.some((failure) => failure.stage === 'release' && failure.error === releaseError)).toBe(true);
      expect(final.failures.some((failure) => failure.stage === 'body' && failure.error === bodyError)).toBe(true);
      expect(final.failures.filter((failure) => failure.error === releaseError)).toHaveLength(1);
      expect(releases).toBe(1);
      expect(teardowns).toBe(1);
      expect(owner.complete).toBe(true);
      expect(observer.unavailable).toBe(true);
      expect(observer.noticeAttempted).toBe(true);
      expect(publicationAttempts).toBe(fault === 'publisher' ? 2 : 1);
      expect(lines).toEqual(fault === 'publisher' ? [] : [phaseUnavailable]);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it('phase observer reserves before optional reentry and records release throw without swallowing the original', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), { observer, lines } = phaseControl(owner);
      const original = new Error('Original release throw after optional reentry.');
      let releases = 0;
      const fences: Array<{ retiring: boolean; core?: Promise<CoreCompletion>; joined: Promise<CoreCompletion> }> = [];
      const release = heldRelease(owner, () => { releases++; throw original; }, true);
      const publish = observer.publish;
      observer.publish = (line) => {
        publish(line);
        if (line.includes('hold-release-body-enter')) release('other');
        if (line.includes('core-created-')) {
          fences.push({ retiring: owner.retiring, core: owner.core, joined: coreCompletion(owner, 'hook') });
        }
      };
      expect(() => release('body')).toThrow(original);
      release('hook');
      const core = coreCompletion(owner, 'manual');
      expect(fences).toEqual([{ retiring: true, core, joined: core }]);
      const record = await core;
      expect(record.error).toBe(original);
      await expect(cleanupFixture(owner)).rejects.toBe(original);
      expect((await hookCompletion(owner)).failures[0].error).toBe(original);
      expect(observer.rows.releaseEntry?.phase).toBe('hold-release-body-enter');
      expect(observer.rows.releaseReturn?.phase).toBe('hold-release-body-threw');
      expect(observer.rows.coreEntry?.phase).toBe('core-created-manual');
      expect(releases).toBe(1);
      expect(lines.filter((line) => line.includes('hold-release-body-enter'))).toHaveLength(1);
      expect(observer.rows.complete?.phase).toBe('owner-complete');
      expect(observer.rows.hook?.phase).toBe('hook-fulfilled');
    }));
  });

  describe.each(['caller', 'body'] as const)('hook intake (%s)', (kind) => {
    beforeEach(kind === 'caller' ? setupReal : setupLight);
    afterEach(cleanupContext);

    it(`owner lifecycle closes automatic hook intake before synchronous release admission (${kind})`, async () => runFixtureBody(async () => {
      const fx = kind === 'caller' ? current() : undefined;
      const owner = kind === 'caller' ? fixtureOwner() : await sentinelOwner();
      const marker = path.join(fixtureDirectory(owner), 'hook-release-admission.txt');
      let calls = 0, bodyBytes: string | undefined, presentAtTeardown = false;
      const name = 'fixture_hook_release_admission';
      if (fx) {
        const grant = fx.tools.listToolGrants().find((tool) => tool.kind === 'global' && tool.name === 'offer_handoff')?.grant;
        if (!grant) throw new Error('Missing actual offer grant declaration.');
        fx.tools.registerGlobalTool(name, {
          description: 'Isolated actual hook-release caller admission control.',
          inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
        }, async () => {
          calls++;
          await fs.writeFile(marker, 'actual registered caller');
          return { content: [{ type: 'text', text: JSON.stringify({ bytes: await fs.readFile(marker, 'utf8') }) }] };
        }, { grant });
        const result = await fx.tools.callTool(caller, name, { to: receiver });
        expect(result.isError).not.toBe(true);
        expect(resultValue(result)).toEqual({ bytes: 'actual registered caller' });
        await fs.unlink(marker);
      }
      owner.teardown.unshift(() => { presentAtTeardown = nativeFs.existsSync(marker); });
      const stop = fx ? vi.spyOn(fx.hostApi, 'stopHandoffs') : undefined;
      let admitted: Promise<unknown> | undefined, refusal: unknown;
      let reenteredHook: Promise<Completion> | undefined, reenteredCore: Promise<CoreCompletion> | undefined;
      heldRelease(owner, () => {
        reenteredHook = hookCompletion(owner);
        try {
          admitted = fx
            ? fx.tools.callTool(caller, name, { to: receiver })
            : bodyOwner.run(owner, () => runFixtureBody(async () => {
              await fs.writeFile(marker, 'actual registered body');
              bodyBytes = await fs.readFile(marker, 'utf8');
            }));
          owner.operations.push(admitted);
        } catch (error) { refusal = error; }
        reenteredCore = coreCompletion(owner);
      });
      const joining = hookCompletion(owner);
      expect(reenteredHook).toBe(joining);
      expect(reenteredCore).toBe(coreCompletion(owner));
      const core = await coreCompletion(owner);
      expect(core.failures).toEqual([]);
      expect.soft(admitted).toBeUndefined();
      expect.soft(refusal).toBeInstanceOf(Error);
      if (refusal instanceof Error) {
        expect.soft(refusal.message).toBe(kind === 'caller'
          ? 'Producer fixture is retiring; no new test calls may start.'
          : 'Producer fixture body cannot be admitted.');
      }
      expect.soft(presentAtTeardown).toBe(false);
      expect.soft(calls).toBe(kind === 'caller' ? 1 : 0);
      expect.soft(bodyBytes).toBeUndefined();
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
      if (stop) expect(stop).toHaveBeenCalledOnce();
      if (kind === 'body') expect((await joining).failures).toEqual([]);
    }));
  });

  describe('ownership models', () => {
    beforeEach(setupLight);
    afterEach(cleanupContext);

    it('owner lifecycle excludes later setup until the actual body finishes without a manual self-cycle', async () => runFixtureBody(async () => {
      const original = fixtureOwner(), owner = await sentinelOwner();
      const reached = deferred(), release = deferred();
      const actual = observe(owner, 'body', async () => {
        await cleanupFixture(owner);
        reached.resolve();
        await release.promise;
      });
      setActiveOwner(owner);
      let joined: Promise<Completion> | undefined;
      try {
        await Promise.race([reached.promise, actual.then(() => { throw new Error('Body settled before its continuation hold.'); })]);
        joined = hookCompletion(owner);
        expect(await Promise.race([joined, Promise.resolve('expired waiter')])).toBe('expired waiter');
        expect(owner.complete).toBe(false);
        expect(() => admitOwner()).toThrow('Previous producer fixture owner is unfinished');
        expect(bodyOwner.getStore()).toBe(original);
      } finally {
        release.resolve();
        await actual;
        expect((await (joined ?? hookCompletion(owner))).failures).toEqual([]);
        setActiveOwner(original);
      }
      expect(owner.complete).toBe(true);
      setActiveOwner(owner);
      const next = await sentinelOwner(admitOwner());
      try {
        let touched = 0;
        next.teardown.unshift(() => { touched++; });
        setActiveOwner(next);
        await cleanupFixture(owner);
        expect(nativeFs.existsSync(fixtureDirectory(next))).toBe(true);
        expect(touched).toBe(0);
        expect(owner.final?.failures).toEqual([]);
        expect((await hookCompletion(next)).failures).toEqual([]);
      } finally {
        await hookCompletion(next);
        setActiveOwner(original);
      }
    }));

    it('owner lifecycle hook releases original and late body holds exactly once before joining core', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), gate = deferred(), bodyGate = deferred();
      let releases = 0;
      const release = heldRelease(owner, () => { releases++; gate.resolve(); });
      owner.operations.push(gate.promise);
      const actual = observe(owner, 'body', async () => {
        await cleanupFixture(owner);
        heldRelease(owner, bodyGate.resolve);
        await bodyGate.promise;
        release();
      });
      const joining = hookCompletion(owner);
      expect((await joining).failures).toEqual([]);
      await actual;
      expect(releases).toBe(1);
      expect(owner.complete).toBe(true);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it('owner lifecycle drains appended actual filesystem work and retains rejection plus every teardown outcome', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), gate = deferred();
      const directory = fixtureDirectory(owner);
      const file = path.join(directory, 'settled.txt');
      const first = gate.promise.then(() => fs.writeFile(file, 'settled'));
      owner.operations.push(first, first);
      let readyAtTeardown = false;
      const teardownError = new Error('Original mandatory teardown fault.');
      owner.teardown.unshift(() => {
        readyAtTeardown = nativeFs.existsSync(file);
        throw teardownError;
      });
      const core = coreCompletion(owner);
      await Promise.resolve();
      const appended = fs.readFile(path.join(directory, 'missing'));
      const rejected = appended.then(
        () => { throw new Error('Expected an actual missing-file rejection.'); },
        (error: unknown) => error,
      );
      owner.operations.push(appended, appended);
      gate.resolve();
      const record = await core;
      const actualError = await rejected;
      expect(record.failures.map((failure) => failure.stage)).toEqual(['work', 'teardown']);
      expect(record.failures[0].error).toBe(actualError);
      expect(record.failures[1].error).toBe(teardownError);
      expect(record.teardown).toHaveLength(3);
      expect(readyAtTeardown).toBe(true);
      expect(nativeFs.existsSync(directory)).toBe(false);
      await expect(cleanupFixture(owner)).rejects.toBe(record.error);
      const final = await hookCompletion(owner);
      expect(final.failures).toEqual(record.failures);
    }));

    it.each(['caller', 'release', 'teardown', 'body'] as const)('owner lifecycle preserves unexpected %s errors without inferred acknowledgment', async (stage) => runFixtureBody(async () => {
      const owner = await sentinelOwner();
      const expected = new Error('Registered synthetic caller fault.'), unexpected = new Error(`Original unexpected ${stage} fault.`);
      registerExpected(owner, [expected]);
      owner.operations.push(Promise.reject(expected));
      if (stage === 'caller') owner.operations.push(Promise.reject(unexpected));
      if (stage === 'teardown') owner.teardown.unshift(() => { throw unexpected; });
      const record = await coreCompletion(owner);
      if (stage === 'caller' || stage === 'teardown') {
        await expect(acknowledgeExpected(owner, record.error)).rejects.toThrow();
        expect(owner.acknowledged.size).toBe(0);
        await observe(owner, 'body', async () => {});
      } else {
        await acknowledgeExpected(owner, record.error);
        if (stage === 'release') heldRelease(owner, () => { throw unexpected; });
        else await expect(observe(owner, 'body', async () => { throw unexpected; })).rejects.toBe(unexpected);
      }
      const final = await hookCompletion(owner);
      expect(final.failures.some((failure) => failure.error === unexpected)).toBe(true);
      expect(owner.final?.failures.some((failure) => failure.error === expected)).toBe(true);
      expect(final.failures.filter((failure) => failure.error === expected)).toHaveLength(stage === 'caller' || stage === 'teardown' ? 1 : 0);
      expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
    }));

    it('owner lifecycle rejects equal-message unregistered error references despite fulfilled body', async () => runFixtureBody(async () => {
      const owner = await sentinelOwner(), expected = new Error('Synthetic reference.'), actual = new Error('Synthetic reference.');
      registerExpected(owner, [expected]);
      owner.operations.push(Promise.reject(actual));
      const record = await coreCompletion(owner);
      await expect(acknowledgeExpected(owner, record.error)).rejects.toThrow();
      await observe(owner, 'body', async () => {});
      expect(owner.acknowledged.size).toBe(0);
      const final = await hookCompletion(owner);
      expect(final.failures).toHaveLength(1);
      expect(final.failures[0].error).toBe(actual);
      expect(final.failures[0].stage).toBe('work');
    }));
  });

  describe('real fixture', { timeout: 15_000 }, () => {
    beforeEach(setupReal);
    afterEach(cleanupContext);

    it('owner lifecycle refuses incomplete actual setup and retains partial storage and late-install failure until settlement', async () => runFixtureBody(async () => {
      const original = fixtureOwner(), fx = current(), owner = await sentinelOwner(), gate = deferred();
      const raw = observe(owner, 'setup', async () => {
        await fs.writeFile(path.join(fixtureDirectory(owner), 'partial.txt'), 'partial');
        await gate.promise;
        installFixture(owner, fx);
      });
      setActiveOwner(owner);
      const core = coreCompletion(owner);
      try {
        await Promise.resolve();
        expect(() => admitOwner()).toThrow('Previous producer fixture owner is unfinished');
        expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(true);
      } finally {
        gate.resolve();
        await expect(raw).rejects.toThrow('setup retired before caller wrapper installation');
        const record = await core;
        expect(record.failures.map((failure) => failure.stage)).toEqual(['setup']);
        expect(nativeFs.existsSync(fixtureDirectory(owner))).toBe(false);
        expect((await hookCompletion(owner)).failures).toEqual(record.failures);
        setActiveOwner(original);
      }
      expect(fx.tools.callTool).toBeDefined();
    }));

    it('owner lifecycle reports actual early preparation refusal instead of stranding source entry', async () => runFixtureBody(async () => {
      const fx = current();
      const original = fx.registry.agentRegistry.get(caller);
      if (!original) throw new Error('Missing original fixture caller registration.');
      original.projectPath = path.join(fixtureDirectory(), 'unregistered-source');
      await expect(heldFixturePreparation(fx)).rejects.toThrow('Preparation settled before its actual source hold.');
      expect(nativeFs.existsSync(fx.userData)).toBe(true);
    }));
  });
});
