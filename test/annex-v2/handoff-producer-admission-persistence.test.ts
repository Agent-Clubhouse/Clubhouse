import * as nativeFs from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHandoff } from '../../src/shared/handoffs';
import {
  caller,
  catalog,
  cleanupContext,
  cleanupProducerAdmissionSeeds,
  current,
  deferred,
  exec,
  fixtureDirectory,
  fixtureOwner,
  heldRename,
  heldSelection,
  heldStandalonePreparation,
  initializeRepository,
  offer,
  offerArgs,
  prepare,
  queuedOffer,
  receiver,
  remote,
  resultValue,
  runFixtureBody,
  setupReal,
  verifyCapturedPreparedSource,
  type Fixture,
} from './__test-utils__/handoff-producer-admission-harness';

afterAll(cleanupProducerAdmissionSeeds);

describe('isolated real MCP producer domain admission', () => {
  // Real integration bodies have a category budget; protocol and hook clocks stay unchanged.
  describe('real fixture', { timeout: 15_000 }, () => {
    beforeEach(setupReal);
    afterEach(cleanupContext);

    describe('original producer continuity and admitted persistence', () => {
      // These three bodies each run two real preparations. One preparation is
      // ~133 production git spawns (~6.7s on hosted Windows), so two exceed the
      // 15s category budget there. Only these bodies get the larger budget;
      // single-preparation cases, protocol and hook clocks stay put.
      const twoPreparationBudget = 30_000;
      it('does not substitute a new same-summary preparation for the captured catalog entry', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx);
        const held = await heldSelection(fx, offerArgs(summary), true);
        const selected = held.selected();
        if (!selected) throw new Error('Missing actual captured preparation.');
        expect(await prepare(fx)).toEqual(summary);
        const replacement = JSON.parse(await catalog(fx));
        expect(replacement.entries[0].id).not.toBe(selected.id);
        held.release();
        expect((await held.pending).isError).toBe(true);
        expect(fx.host.store.list()).toEqual([]);
        expect(JSON.parse(await catalog(fx))).toEqual(replacement);
      }), twoPreparationBudget);

      it('prepares its own requested mode after an independently running preparation', async () => runFixtureBody(async () => {
        const fx = current();
        await exec('git', ['add', 'fixture.txt'], { cwd: fx.repository });
        await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Clean branch fixture'], { cwd: fx.repository });
        const held = await heldStandalonePreparation(fx, 'branch');
        const pending = fx.tools.callTool(caller, 'offer_handoff', { to: receiver, task: 'Fixture', brief: 'Synthetic fixture', mode: 'worktree' });
        fixtureOwner().operations.push(pending);
        await held.selected;
        held.release();
        const prepared = resultValue(await held.pending);
        console.info('Independent preparation mode witness', JSON.stringify(prepared));
        expect(prepared).toMatchObject({ ready: true });
        const result = await pending;
        expect(result.isError).not.toBe(true);
        const record = parseHandoff(resultValue(result));
        expect(record.mode).toBe('worktree');
        if (!prepared || typeof prepared !== 'object' || !('summary' in prepared)) throw new Error('Missing independent preparation summary.');
        expect(record.manifest).not.toEqual(prepared.summary);
        expect(fx.host.store.get(record.id)).toEqual(record);
        expect(JSON.parse(await catalog(fx))).toMatchObject({ entries: [{ mode: 'worktree', boundTo: [record.id] }] });
      }), twoPreparationBudget);

      it('prepares its original captured source after an independently running preparation on another source', async () => runFixtureBody(async () => {
        const fx = current(), second = path.join(fixtureDirectory(), 'second-repository');
        await fs.mkdir(second);
        await initializeRepository(second);
        const project = await (await import('../../src/main/services/project-store')).add(second);
        const held = await heldStandalonePreparation(fx, 'worktree');
        for (const agent of [caller, receiver]) {
          const original = fx.registry.agentRegistry.get(agent);
          if (!original) throw new Error('Missing original fixture registration.');
          fx.registry.agentRegistry.register(agent, { ...original, projectPath: second, cwd: second });
          fx.gate.setMcpCallerQuick(agent, second);
        }
        const pending = fx.tools.callTool(caller, 'offer_handoff', { to: receiver, task: 'Fixture', brief: 'Synthetic fixture', mode: 'worktree' });
        fixtureOwner().operations.push(pending);
        await held.selected;
        expect(fx.preparation.selectPreparedHandoff).toHaveBeenCalledWith(caller, 'worktree', undefined,
          expect.objectContaining({ project: expect.objectContaining({ id: project.id }), worktreeRoot: second }), expect.any(Function));
        held.release();
        expect(resultValue(await held.pending)).toMatchObject({ ready: true });
        const result = await pending;
        expect(result.isError).not.toBe(true);
        const record = parseHandoff(resultValue(result));
        await verifyCapturedPreparedSource(fx, record, project, second);
        expect(JSON.parse(await catalog(fx))).toMatchObject({ entries: [{ project: project.id, mode: 'worktree', boundTo: [record.id] }] });
      }), twoPreparationBudget);

      it('owns its await of separately admitted preparation without cancelling that independent read on stop', async () => runFixtureBody(async () => {
        const fx = current(), held = await heldStandalonePreparation(fx, 'worktree');
        const pending = fx.tools.callTool(caller, 'offer_handoff', { to: receiver, task: 'Fixture', brief: 'Synthetic fixture', mode: 'worktree' });
        fixtureOwner().operations.push(pending);
        await held.selected;
        let stopped = false;
        const stopping = fx.hostApi.stopHandoffs().then(() => { stopped = true; });
        fixtureOwner().operations.push(stopping);
        await Promise.resolve();
        expect(stopped).toBe(false);
        expect(fx.host.producers.size).toBe(1);
        expect(() => fx.hostApi.handoffHost()).toThrow();
        held.release();
        expect(resultValue(await held.pending)).toMatchObject({ ready: true });
        expect((await pending).isError).toBe(true);
        await stopping;
        expect(fx.host.producers.size).toBe(0);
        expect(fx.host.store.list()).toEqual([]);
        expect(JSON.parse(await catalog(fx))).toMatchObject({ entries: [{ project: fx.project.id, mode: 'worktree', boundTo: [] }] });
      }));

      it('owns the original host before implicit preparation and refuses stop-time replacement', async () => runFixtureBody(async () => {
        const fx = current();
        const held = await heldSelection(fx, { to: receiver, task: 'Fixture', brief: 'Synthetic fixture', mode: 'worktree' });
        let stopped = false;
        const stopping = fx.hostApi.stopHandoffs().then(() => { stopped = true; });
        fixtureOwner().operations.push(stopping);
        await Promise.resolve();
        expect(stopped).toBe(false);
        expect(() => fx.hostApi.handoffHost()).toThrow();
        held.release();
        expect((await held.pending).isError).toBe(true);
        await stopping;
        expect(fx.host.store.list()).toEqual([]);
        await expect(fs.access(path.join(fx.userData, 'handoff-preparations.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        const replacement = fx.hostApi.handoffHost();
        expect(replacement).not.toBe(fx.host);
        await replacement.ready;
      }));

      it.each(['handoff-commands.json', 'handoff-preparations.json', 'handoffs.json'])('finishes admitted %s save truthfully while stop waits actual work', async (filename) => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx);
        const peer = filename === 'handoff-commands.json' ? await remote(fx) : undefined;
        const post = vi.spyOn(fx.machine.client, 'postToMachine');
        let marking = false;
        const mark = fx.host.commands.markUndelivered.bind(fx.host.commands);
        vi.spyOn(fx.host.commands, 'markUndelivered').mockImplementation((id) => {
          marking = true;
          return mark(id).finally(() => { marking = false; });
        });
        const held = heldRename(fx, filename, () => filename !== 'handoff-commands.json' || marking);
        const pending = fx.tools.callTool(caller, 'offer_handoff', { ...offerArgs(summary), ...(peer && { to: `machine:${peer}` }) });
        fixtureOwner().operations.push(pending);
        await held.entered;
        let stopped = false;
        const stopping = fx.hostApi.stopHandoffs().then(() => { stopped = true; });
        fixtureOwner().operations.push(stopping);
        await Promise.resolve();
        expect(stopped).toBe(false);
        expect(fx.host.store.list()).toEqual([]);
        expect(() => fx.hostApi.handoffHost()).toThrow();
        held.release();
        const result = await pending;
        expect(result.isError).not.toBe(true);
        const record = parseHandoff(resultValue(result));
        expect(fx.host.store.get(record.id)).toEqual(record);
        expect(JSON.parse(await fs.readFile(path.join(fx.userData, 'handoffs.json'), 'utf8')).records).toEqual([record]);
        expect(JSON.parse(await catalog(fx))).toMatchObject({ entries: [{ boundTo: [record.id] }] });
        if (peer) expect(fx.host.commands.isUndelivered(record.id)).toBe(true);
        expect(post).not.toHaveBeenCalled();
        await stopping;
      }));

      it('holds a dispatched POST beyond its deadline until the actual promise releases', async () => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx), peer = await remote(fx);
        const entered = deferred();
        let finish!: (value: Awaited<ReturnType<typeof fx.machine.client.postToMachine>>) => void;
        const response = new Promise<Awaited<ReturnType<typeof fx.machine.client.postToMachine>>>((resolve) => { finish = resolve; });
        const post = vi.spyOn(fx.machine.client, 'postToMachine').mockImplementation(async () => { entered.resolve(); return response; });
        vi.useFakeTimers();
        const pending = fx.tools.callTool(caller, 'offer_handoff', { ...offerArgs(summary), to: `machine:${peer}` });
        fixtureOwner().operations.push(pending);
        await entered.promise;
        const record = fx.host.store.list()[0];
        const producer = fx.host.producers.values().next().value;
        if (!producer) throw new Error('Missing dispatched original producer.');
        let producerSettled = false;
        fixtureOwner().operations.push(producer.settled.then(() => { producerSettled = true; }));
        fixtureOwner().releases.push(() => finish({ status: 200, body: record }));
        let stopped = false;
        const stopping = fx.hostApi.stopHandoffs().then(() => { stopped = true; });
        fixtureOwner().operations.push(stopping);
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await pending).isError).not.toBe(true);
        expect(stopped).toBe(false);
        expect(producerSettled).toBe(false);
        expect(fx.host.producers.size).toBe(1);
        expect(() => fx.hostApi.handoffHost()).toThrow();
        finish({ status: 200, body: record });
        await stopping;
        expect(post).toHaveBeenCalledTimes(1);
        expect(fx.host.store.get(record.id)).toEqual(record);
        expect(fx.host.producers.size).toBe(0);
        expect(producerSettled).toBe(true);
      }));

      it.each(['catalog-prewrite', 'history-prewrite', 'history-after-rename'] as const)('retains exact partial ids and distinguishes %s failure without retry or rollback fiction', async (failure) => runFixtureBody(async () => {
        const fx = current(), summary = await prepare(fx);
        const peer = failure === 'catalog-prewrite' ? await remote(fx) : undefined;
        const post = vi.spyOn(fx.machine.client, 'postToMachine');
        const filename = failure === 'catalog-prewrite' ? 'handoff-preparations.json' : 'handoffs.json';
        const rename: typeof nativeFs.promises.rename = nativeFs.promises.rename.bind(nativeFs.promises);
        const error = new Error(`Synthetic ${failure} failure`);
        let faults = 0, id: string | undefined;
        const transact: Fixture['host']['store']['transact'] = fx.host.store.transact.bind(fx.host.store);
        vi.spyOn(fx.host.store, 'transact').mockImplementation((nextId, change) => { id = nextId; return transact(nextId, change); });
        vi.spyOn(nativeFs.promises, 'rename').mockImplementation(async (from, to) => {
          if (to !== path.join(fx.userData, filename)) return rename(from, to);
          faults++;
          if (failure === 'history-after-rename') await rename(from, to);
          throw error;
        });
        const result = await fx.tools.callTool(caller, 'offer_handoff', { ...offerArgs(summary), ...(peer && { to: `machine:${peer}` }) });
        expect(result.isError).toBe(true);
        expect(faults).toBe(1);
        expect(fx.host.store.list()).toEqual([]);
        if (peer) {
          expect(fx.host.commands.isUndelivered(id!)).toBe(true);
          expect(JSON.parse(await fs.readFile(path.join(fx.userData, 'handoff-commands.json'), 'utf8')).undelivered).toEqual([id]);
        }
        expect(post).not.toHaveBeenCalled();
        expect(JSON.parse(await catalog(fx))).toMatchObject({ entries: [{ boundTo: failure === 'catalog-prewrite' ? [] : [id] }] });
        if (failure === 'history-after-rename') {
          const records = JSON.parse(await fs.readFile(path.join(fx.userData, 'handoffs.json'), 'utf8')).records;
          expect(records).toHaveLength(1);
          expect(records[0].id).toBe(id);
          console.info('Admitted ambiguous IO witness', JSON.stringify({ failure, id, memory: [], disk: records, error: error.message }));
        } else await expect(fs.access(path.join(fx.userData, 'handoffs.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        await fx.hostApi.stopHandoffs();
      }));
    });

    it('refuses original sender grant retirement before queued offer admission without adding history or binding', async () => runFixtureBody(async () => {
      const fx = current(), summary = await prepare(fx);
      const seed = await offer(fx, summary);
      const originalCaller = fx.registry.agentRegistry.get(caller);
      const originalSource = await fx.source.callerHandoffSource(caller);
      const before = await catalog(fx);
      const queued = await queuedOffer(fx, seed, summary);
      await fx.setGrant('off');
      expect(fx.registry.agentRegistry.get(caller)).toBe(originalCaller);
      expect(fx.gate.mcpCallAccess(caller, fx.repository)).toBe('open');
      expect(await fx.source.callerHandoffSource(caller)).toEqual(originalSource);
      const { checkToolGrant } = await import('../../src/main/services/clubhouse-mcp/grant-check');
      const { HANDOFF_OFFER_GRANT } = await import('../../src/main/services/clubhouse-mcp/handoff-permissions');
      const target = await fx.hostApi.resolveHandoffGrantTarget(caller, offerArgs(summary));
      expect(checkToolGrant(caller, HANDOFF_OFFER_GRANT, offerArgs(summary), undefined,
        new Map([[HANDOFF_OFFER_GRANT, [target]]]))).toMatchObject({ ok: false, reason: 'no_grant' });
      expect(fx.host.store.list()).toEqual([seed]);
      expect(await catalog(fx)).toBe(before);
      queued.release();
      const result = await queued.pending;
      const after = await catalog(fx);
      console.info('Original sender admission witness', JSON.stringify({
        generalGate: 'open', sourceUnchanged: true, handoffOfferGrant: 'no_grant',
        resultIsError: result.isError === true, beforeHistory: [seed.id], afterHistory: fx.host.store.list().map((record) => record.id),
        beforeCatalog: JSON.parse(before), afterCatalog: JSON.parse(after),
      }));
      expect.soft(result.isError).toBe(true);
      expect.soft(fx.host.store.list()).toEqual([seed]);
      expect.soft(after).toBe(before);
    }));

    it.each(['ask', 'off'] as const)('keeps explicit prepared source but refuses %s offer before handler admission', async (mode) => runFixtureBody(async () => {
      const fx = current(), summary = await prepare(fx);
      const before = await catalog(fx);
      await fx.setGrant(mode);
      const result = await fx.tools.callTool(caller, 'offer_handoff', offerArgs(summary));
      expect(result.isError).toBe(true);
      expect(fx.host.store.list()).toEqual([]);
      expect(await catalog(fx)).toBe(before);
      const requests = fx.requests.listGrantRequests();
      expect(requests).toHaveLength(mode === 'ask' ? 1 : 0);
      if (mode === 'ask') {
        const request = requests[0];
        expect(request).toMatchObject({ agentId: caller, toolName: 'offer_handoff' });
        if (!request.argumentsText) throw new Error('Missing exact Ask-first arguments.');
        expect(JSON.parse(request.argumentsText)).toEqual(offerArgs(summary));
      }
      expect(fx.gate.mcpCallAccess(caller, fx.repository)).toBe('open');
    }));
  });
});
