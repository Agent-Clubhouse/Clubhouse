import { removeTestTempDir } from '../../temp-dir';
import { execFile } from 'child_process';
import { AsyncLocalStorage } from 'async_hooks';
import { generateKeyPairSync } from 'crypto';
import * as nativeFs from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { promisify } from 'util';
import { expect, vi, type TestContext } from 'vitest';
import type { GrantChangeMode } from '../../../src/shared/agent-grant-changes';
import { parseHandoffManifest, summarizeHandoffManifest } from '../../../src/shared/handoff-manifest';
import { parseHandoff, type Handoff, type HandoffManifestSummary } from '../../../src/shared/handoffs';
import type { McpToolResult } from '../../../src/main/services/clubhouse-mcp/types';
import type { DurableAgentConfig } from '../../../src/shared/types';

const exec = promisify(execFile);
const caller = 'producer-sender';
const receiver = 'producer-receiver';
const contents = 'frozen producer bytes\n';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function resultValue(result: McpToolResult): unknown {
  const content = result.content[0];
  if (!content || content.type !== 'text' || typeof content.text !== 'string') throw new Error('Expected a text tool result.');
  return JSON.parse(content.text);
}

async function initializeRepository(repository: string): Promise<void> {
  await exec('git', ['init', '--quiet', '--initial-branch=fixture'], { cwd: repository });
  await fs.writeFile(path.join(repository, 'fixture.txt'), 'original\n');
  await exec('git', ['add', 'fixture.txt'], { cwd: repository });
  await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture'], { cwd: repository });
  await fs.writeFile(path.join(repository, 'fixture.txt'), contents);
}

/**
 * The repository is made once per file and copied into each real fixture: three
 * git processes per test pushed the real-fixture cases past their budget on
 * hosted Windows (#4086). The copy has the same commit and the same dirty file.
 */
let seededRepository: Promise<string> | undefined;
function seedRepository(): Promise<string> {
  seededRepository ??= (async () => {
    const template = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-producer-seed-')), 'repository');
    await fs.mkdir(template);
    await initializeRepository(template);
    return template;
  })();
  return seededRepository;
}
const CREDENTIAL_FILES = ['annex-identity.json', 'annex-tls-cert.json'] as const;

/**
 * Generate one ephemeral Annex identity and self-signed TLS certificate per
 * worker under an owned temporary directory, then copy only those two
 * credential files into each real fixture's private userData so desktop(userData)
 * loads and validates them through the normal product path without repeating
 * RSA-2048 key generation on every test (#4529).
 */
let seededCredentials: Promise<string> | undefined;
const credentialSeedRoots = new Set<string>();
function seedCredentials(): Promise<string> {
  if (!seededCredentials) {
    const pending = (async () => {
      let root: string | undefined;
      try {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-producer-creds-'));
        credentialSeedRoots.add(root);
        const { desktop } = await import('../reverse-desktop-fixture');
        const seeded = await desktop(root);
        if (!seeded.info.fingerprint || !seeded.cert.certPem || !seeded.cert.keyPem) {
          throw new Error('Seeded desktop fixture did not produce usable identity and TLS credentials.');
        }
        for (const name of CREDENTIAL_FILES) {
          const stat = await fs.lstat(path.join(root, name));
          if (!stat.isFile() || stat.size <= 0) throw new Error(`Missing seeded credential file: ${name}`);
        }
        return root;
      } catch (error) {
        if (seededCredentials === pending) seededCredentials = undefined;
        if (root) {
          try {
            await removeTestTempDir(root);
            credentialSeedRoots.delete(root);
          } catch {
            // Leave root tracked in credentialSeedRoots for afterAll retry; rethrow original error.
          }
        }
        throw error;
      }
    })();
    seededCredentials = pending;
  }
  return seededCredentials;
}

async function copySeedCredentials(userData: string): Promise<void> {
  const seedDir = await seedCredentials();
  for (const name of CREDENTIAL_FILES) {
    const destination = path.join(userData, name);
    await fs.copyFile(path.join(seedDir, name), destination, nativeFs.constants.COPYFILE_EXCL);
    try {
      await fs.chmod(destination, 0o600);
    } catch {
      // Windows does not enforce POSIX permission bits.
    }
  }
}


export async function cleanupProducerAdmissionSeeds(): Promise<void> {
  const [repoOutcome] = await Promise.allSettled([seededRepository, seededCredentials]);
  seededRepository = undefined;
  seededCredentials = undefined;
  firstActualOwner = undefined;
  firstPreparationOwner = undefined;
  const roots = [
    ...(repoOutcome.status === 'fulfilled' && repoOutcome.value ? [path.dirname(repoOutcome.value)] : []),
    ...credentialSeedRoots,
  ];
  credentialSeedRoots.clear();
  await Promise.all(roots.map((root) => removeTestTempDir(root)));
}


async function setup(dir: string, owner: FixtureOwner) {
  const userData = path.join(dir, 'user-data');
  const repository = path.join(dir, 'repository');
  await fs.mkdir(userData);
  await fs.cp(await seedRepository(), repository, { recursive: true });
  await copySeedCredentials(userData);
  const { desktop } = await import('../reverse-desktop-fixture');
  const machine = await desktop(userData);
  const projects = await import('../../../src/main/services/project-store');
  const project = await projects.add(repository);
  const registry = await import('../../../src/main/services/agent-registry');
  const gate = await import('../../../src/main/services/clubhouse-mcp/mcp-call-gate');
  const binding = await import('../../../src/main/services/clubhouse-mcp/binding-manager');
  const grants = await import('../../../src/main/services/agent-grants-store');
  const tools = await import('../../../src/main/services/clubhouse-mcp/tool-registry');
  const registration = { projectPath: repository, cwd: repository, orchestrator: 'claude-code' as const, runtime: 'headless' as const };
  for (const agent of [caller, receiver]) {
    registry.agentRegistry.register(agent, { ...registration });
    gate.setMcpCallerQuick(agent, repository);
  }
  binding.bindingManager.bind(caller, { targetKind: 'agent', targetId: receiver, label: 'Receiver' });
  const setGrant = (mode: GrantChangeMode) => grants.updateAgentGrantChanges(caller, () => ({
    changes: [
      { action: 'handoff.offer', target: { kind: 'connected' }, mode },
      { action: 'handoff.accept', target: { kind: 'connected' }, mode: 'allow' },
    ],
  }));
  await setGrant('allow');
  (await import('../../../src/main/services/clubhouse-mcp/tools/handoff-tools')).registerHandoffTools();
  const hostApi = await import('../../../src/main/services/handoff-host');
  owner.stop = () => hostApi.stopHandoffs();
  const requests = await import('../../../src/main/services/grant-requests');
  owner.reset = () => requests._resetGrantRequestsForTesting();
  const host = hostApi.handoffHost();
  await host.ready;
  const preparation = await import('../../../src/main/services/handoff-preparations');
  const source = await import('../../../src/main/services/handoff-preflight-host');
  return { userData, repository, project, registry, gate, grants, tools, hostApi, host, preparation, source, requests,
    setGrant: (mode: GrantChangeMode) => ownGrantIO(owner, () => setGrant(mode)), machine, binding };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
type FailureStage = 'setup' | 'work' | 'release' | 'teardown' | 'body';
type Failure = Readonly<{ stage: FailureStage; error: unknown }>;
type Completion = Readonly<{ failures: readonly Failure[] }>;
type CoreCompletion = Completion & Readonly<{ teardown: readonly Completion[]; error?: unknown }>;
type RetirementOrigin = 'manual' | 'hook' | 'other';
type ReleaseOrigin = 'body' | 'hook' | 'core' | 'other';
type PhaseSlot = 'bodyEntry' | 'rejection' | 'sourceEntry' | 'coreEntry' | 'hookEntry' | 'releaseEntry'
  | 'releaseReturn' | 'preparation' | 'core' | 'body' | 'complete' | 'hook';
type Phase = 'body-entry' | 'rejection-fulfilled' | 'rejection-rejected' | 'source-entered'
  | `core-created-${RetirementOrigin}` | 'hook-request-fenced'
  | `hold-release-${ReleaseOrigin}-enter` | `hold-release-${ReleaseOrigin}-${'returned' | 'threw'}`
  | `${'preparation' | 'core' | 'body' | 'hook'}-${'fulfilled' | 'rejected'}` | 'owner-complete';
type PhaseRow = Readonly<{ owner: number; elapsedMs: number; phase: Phase }>;
type PhaseObserver = {
  claimed: Set<PhaseSlot>;
  rows: Partial<Record<PhaseSlot, PhaseRow>>;
  baseline?: number;
  last?: number;
  unavailable: boolean;
  noticeAttempted: boolean;
  clock: () => number;
  build: (elapsedMs: number, phase: Phase) => PhaseRow;
  serialize: (row: PhaseRow) => string;
  publish: (line: string) => void;
};
// One console channel: <=12 rows, each <=256 ASCII bytes plus this fixed prefix/newline.
// On any known observer fault, stop rich publication and attempt this one prebuilt notice.
// Console return is only an emission attempt; there is no raw mirror, retry, drain or ACK.
const phasePrefix = 'Producer fixture phase: ';
const phaseUnavailable = 'Producer fixture phase observer unavailable (owner 1; missing phases unobserved)';
let firstActualOwner: FixtureOwner | undefined;

function phaseUnavailableOnce(observer: PhaseObserver): void {
  observer.unavailable = true;
  if (observer.noticeAttempted) return;
  observer.noticeAttempted = true;
  try { observer.publish(phaseUnavailable); } catch { /* Optional status attempt, never an ACK. */ }
}

function attachPhaseObserver(owner: FixtureOwner): void {
  let observer: PhaseObserver | undefined;
  try {
    observer = {
      claimed: new Set(), rows: {}, unavailable: false, noticeAttempted: false,
      clock: () => performance.now(),
      build: (elapsedMs, phase) => Object.freeze({ owner: 1, elapsedMs, phase }),
      serialize: (row) => JSON.stringify(row),
      publish: (line) => { console.error(line); },
    };
    owner.phases = observer;
    const baseline = observer.clock();
    if (!Number.isFinite(baseline) || baseline < 0) throw new Error('Unavailable monotonic baseline.');
    observer.baseline = baseline;
    observer.last = baseline;
  } catch {
    if (observer) phaseUnavailableOnce(observer);
    else {
      // Initialization itself may be unavailable before state can be attached.
      try { console.error(phaseUnavailable); } catch { /* One optional fixed status attempt. */ }
    }
  }
}

function markPhase(owner: FixtureOwner, slot: PhaseSlot, phase: Phase): void {
  fixtureDiagnostic(() => {
    const observer = owner.phases;
    if (!observer || observer.unavailable) return;
    try {
      if (observer.claimed.has(slot)) return;
      // Reserve BEFORE any optional clock/build/publisher can synchronously reenter.
      observer.claimed.add(slot);
      const now = observer.clock();
      if (observer.baseline === undefined || observer.last === undefined || !Number.isFinite(now)
        || now < observer.last || now < observer.baseline) throw new Error('Unavailable monotonic reading.');
      observer.last = now;
      const row = Object.freeze(observer.build(now - observer.baseline, phase));
      observer.rows[slot] = row;
      const serialized = observer.serialize(row);
      if (typeof serialized !== 'string' || serialized.length > 256 || /[^\x20-\x7e]/.test(serialized)) {
        throw new Error('Unavailable bounded phase serialization.');
      }
      const line = phasePrefix + serialized;
      observer.publish(line);
    } catch { phaseUnavailableOnce(observer); }
  });
}

function observePhaseSettlement(owner: FixtureOwner, pending: Promise<unknown>, slot: 'rejection' | 'preparation' | 'core' | 'body' | 'hook'): void {
  fixtureDiagnostic(() => {
    if (!owner.phases) return;
    // Observe the original raw promise, never replace it with this detached branch.
    void pending.then(
      () => { markPhase(owner, slot, `${slot}-fulfilled`); },
      () => { markPhase(owner, slot, `${slot}-rejected`); },
    );
  });
}
type FixtureOwner = {
  preparationStages?: PreparationObserver;
  phases?: PhaseObserver;
  directory?: string;
  fixture?: Fixture;
  stop?: () => Promise<void>;
  reset?: () => void;
  retiring: boolean;
  disposed: boolean;
  complete: boolean;
  hookRequested: boolean;
  operations: Promise<unknown>[];
  releases: Array<(origin?: ReleaseOrigin) => void>;
  holds: Array<(origin?: ReleaseOrigin) => void>;
  released: Set<() => void>;
  releaseFailures: Failure[];
  toolWork: Array<{ tool: string; started: number; state: 'pending' | 'completed' | 'failed' }>;
  setup?: Promise<Completion>;
  body?: Promise<Completion>;
  core?: Promise<CoreCompletion>;
  hook?: Promise<Completion>;
  final?: Completion;
  teardown: Array<() => void | Promise<void>>;
  expected: readonly Error[];
  acknowledged: Set<Failure>;
};
const bodyOwner = new AsyncLocalStorage<FixtureOwner>();
const hookOwners = new WeakMap<object, FixtureOwner>();
let activeOwner: FixtureOwner | undefined;

function newOwner(): FixtureOwner {
  return {
    retiring: false, disposed: false, complete: false, hookRequested: false, operations: [], releases: [],
    holds: [], released: new Set(), releaseFailures: [], toolWork: [], teardown: [],
    expected: [], acknowledged: new Set(),
  };
}

function ownGrantIO<T>(owner: FixtureOwner, start: () => Promise<T>, fixture?: Fixture): Promise<T> {
  if (owner.retiring || owner.disposed || owner.complete) throw new Error('Producer fixture grant IO cannot be admitted.');
  if (fixture && owner.fixture !== fixture) throw new Error('Producer grant IO requires its original fixture owner.');
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const claim = new Promise<unknown>((complete, failed) => { resolve = complete; reject = failed; });
  // Observe rejection immediately, but store the ORIGINAL rejecting claim for all-settlement.
  void claim.then(undefined, (): undefined => undefined);
  try { owner.operations.push(claim); } catch (error) { reject(error); throw error; }
  try {
    const actual = start();
    void actual.then(resolve, reject);
    return actual;
  } catch (error) {
    reject(error);
    throw error;
  }
}

// Post-setup fixture reads are separate admitted work, not the raw body itself.
// Keep the original rejecting claim so the sole core drains the actual settlement.
function ownFixtureRead<T>(owner: FixtureOwner, start: () => Promise<T>, fixture?: Fixture): Promise<T> {
  if (owner.retiring || owner.disposed || owner.complete) throw new Error('Producer fixture read cannot be admitted.');
  if (fixture && owner.fixture !== fixture) throw new Error('Producer read requires its original fixture owner.');
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const claim = new Promise<unknown>((complete, failed) => { resolve = complete; reject = failed; });
  void claim.then(undefined, (): undefined => undefined);
  try { owner.operations.push(claim); } catch (error) { reject(error); throw error; }
  try {
    const actual = start();
    void actual.then(resolve, reject);
    return actual;
  } catch (error) {
    reject(error);
    throw error;
  }
}

type PreparationStage = 'outer' | 'transfer' | 'snapshot' | 'bundle';
type PreparationSlot = `${PreparationStage}-${'entered' | 'settled'}` | 'mcp';
type PreparationReady = boolean | 'unknown';
type PreparationToolError = boolean | 'absent';
const preparationCodes = ['not_a_repository', 'no_commits', 'invalid_repository', 'unsupported_repository', 'uncommitted_branch',
  'git_failed', 'unsafe_entry', 'source_changed', 'bounds_exceeded', 'secret_blocked', 'hash_mismatch', 'filesystem_failed', 'invalid_staging'] as const;
type PreparationCode = (typeof preparationCodes)[number] | 'none' | 'unknown';
type PreparationRow = Readonly<{ owner: 1; stage: PreparationStage | 'mcp'; event: 'entered' | 'fulfilled' | 'rejected' | 'threw';
  elapsedMs: number; error?: PreparationCode; ready?: PreparationReady; isError?: PreparationToolError }>;
type PreparationObserver = {
  baseline?: number; last?: number; selected: boolean; unavailable: boolean; noticeAttempted: boolean;
  context: AsyncLocalStorage<PreparationObserver | undefined>;
  started: Set<PreparationStage>; claimed: Set<PreparationSlot>; rows: Partial<Record<PreparationSlot, PreparationRow>>;
  clock: () => number; build: (row: PreparationRow) => PreparationRow;
  serialize: (row: PreparationRow) => string; publish: (line: string) => void;
};
// Nine reserved rich attempts <=256 ASCII bytes INCLUDING prefix/newline, plus one <=128-byte notice.
// Added <=2432 bytes/10 calls; with the unchanged old observer <=5885 bytes/23 calls. No ACK/retry/drain.
const preparationPrefix = 'Producer fixture preparation: ';
const preparationUnavailable = 'Producer fixture preparation unavailable (owner 1; missing stages/outcome unobserved)';
let firstPreparationOwner: FixtureOwner | undefined;

function preparationUnavailableOnce(observer: PreparationObserver): void {
  observer.unavailable = true;
  if (observer.noticeAttempted) return;
  observer.noticeAttempted = true;
  try { observer.publish(preparationUnavailable); } catch { /* One optional emission attempt, never delivery ACK. */ }
}

function newPreparationObserver(baseline: number | undefined): PreparationObserver {
  return { baseline, last: baseline, selected: false, unavailable: false, noticeAttempted: false,
    context: new AsyncLocalStorage(), started: new Set(), claimed: new Set(), rows: {}, clock: () => performance.now(),
    build: (row) => Object.freeze(row), serialize: (row) => JSON.stringify(row), publish: (line) => { console.error(line); } };
}

function preparationCode(value: unknown): PreparationCode {
  const code = value && typeof value === 'object' ? (value as { code?: unknown }).code : undefined;
  return preparationCodes.some((known) => known === code) ? code as (typeof preparationCodes)[number] : 'unknown';
}

function preparationReady(value: unknown): PreparationReady {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unknown';
  const ready = (value as { ready?: unknown }).ready;
  return typeof ready === 'boolean' ? ready : 'unknown';
}

function preparationMcp(value: unknown): { ready: PreparationReady; isError: PreparationToolError; error: PreparationCode } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ready: 'unknown', isError: 'absent', error: 'unknown' };
  const result = value as { isError?: unknown; content?: unknown };
  let isError: PreparationToolError = 'absent';
  if (Object.prototype.hasOwnProperty.call(result, 'isError')) {
    if (typeof result.isError !== 'boolean') throw new Error('Unavailable tool error metadata.');
    isError = result.isError;
  }
  const unknown = { ready: 'unknown' as const, isError, error: 'unknown' as const };
  if (!Array.isArray(result.content) || result.content.length !== 1) return unknown;
  const first = result.content[0] as { type?: unknown; text?: unknown } | undefined;
  if (first?.type !== 'text' || typeof first.text !== 'string' || first.text.length > 16 * 1024
    || Buffer.byteLength(first.text, 'utf8') > 16 * 1024) return unknown;
  let parsed: unknown;
  try { parsed = JSON.parse(first.text); } catch { return unknown; }
  const ready = preparationReady(parsed);
  const reason = parsed && typeof parsed === 'object' ? (parsed as { reason?: unknown }).reason : undefined;
  return { ready, isError, error: ready === true ? 'none' : preparationCode({ code: reason }) };
}

function markPreparation(observer: PreparationObserver, slot: PreparationSlot, build: (elapsedMs: number) => PreparationRow): void {
  try {
    if (observer.unavailable) return;
    if (observer.claimed.has(slot)) { preparationUnavailableOnce(observer); return; }
    observer.claimed.add(slot); // BEFORE optional clock/build/storage/serialization/publication reentry.
    const now = observer.clock(), baseline = observer.baseline;
    if (observer.unavailable) return;
    if (baseline === undefined || observer.last === undefined || !Number.isFinite(baseline) || baseline < 0
      || !Number.isFinite(now) || now < observer.last || now < baseline) throw new Error('Unavailable preparation clock.');
    observer.last = now;
    const input = Object.freeze(build(now - baseline)), row = observer.build(input);
    if (observer.unavailable) return;
    const keys = Object.keys(input) as Array<keyof PreparationRow>;
    if (!Object.isFrozen(row) || Object.keys(row).length !== keys.length || keys.some((key) => row[key] !== input[key])) {
      throw new Error('Unavailable preparation row.');
    }
    observer.rows[slot] = row;
    if (observer.unavailable) return;
    const encoded = observer.serialize(row);
    if (observer.unavailable) return;
    if (typeof encoded !== 'string' || /[^\x20-\x7e]/.test(encoded) || preparationPrefix.length + encoded.length + 1 > 256) {
      throw new Error('Unavailable bounded preparation serialization.');
    }
    const line = preparationPrefix + encoded;
    observer.publish(line);
  } catch { preparationUnavailableOnce(observer); }
}

function observePreparationStage<A extends unknown[], T>(observer: PreparationObserver, stage: PreparationStage,
  original: (...args: A) => Promise<T>, receiver: unknown, args: A): Promise<T> {
  let selected = false;
  try {
    selected = observer.context.getStore() === observer && !observer.unavailable;
    if (selected) {
      if (observer.started.has(stage)) { preparationUnavailableOnce(observer); selected = false; }
      else {
        observer.started.add(stage);
        markPreparation(observer, `${stage}-entered`, (elapsedMs) => ({ owner: 1, stage, event: 'entered', elapsedMs }));
      }
    }
  } catch { preparationUnavailableOnce(observer); }
  let actual: Promise<T>;
  try { actual = Reflect.apply(original, receiver, args); }
  catch (error) {
    if (selected) markPreparation(observer, `${stage}-settled`, (elapsedMs) => ({ owner: 1, stage, event: 'threw', elapsedMs, error: preparationCode(error) }));
    throw error;
  }
  if (selected) {
    try {
      void actual.then(
        (value) => { markPreparation(observer, `${stage}-settled`, (elapsedMs) => ({ owner: 1, stage, event: 'fulfilled', elapsedMs,
          error: 'none', ...(stage === 'outer' && { ready: preparationReady(value) }) })); },
        (error: unknown) => { markPreparation(observer, `${stage}-settled`, (elapsedMs) => ({ owner: 1, stage, event: 'rejected', elapsedMs, error: preparationCode(error) })); },
      );
    } catch { preparationUnavailableOnce(observer); }
  }
  return actual;
}

function preparationInvocation<T>(observer: PreparationObserver | undefined, selected: boolean, invoke: () => T): T {
  if (!observer) return invoke();
  let invoked = false, failed = false, originalError: unknown, result!: T;
  try {
    // Mask unrelated calls, including publisher reentry; nested stages of the admitted call retain its context.
    return observer.context.run(selected ? observer : undefined, () => {
      invoked = true;
      try { result = invoke(); return result; } catch (error) { failed = true; originalError = error; throw error; }
    });
  } catch {
    if (failed) throw originalError;
    observer.unavailable = true; // Notice is deferred until the actual caller promise is in the sole work ledger.
    return invoked ? result : invoke();
  }
}

function observePreparationMcp(observer: PreparationObserver, actual: Promise<McpToolResult>): void {
  try {
    void actual.then(
      (value) => { markPreparation(observer, 'mcp', (elapsedMs) => {
        const outcome = preparationMcp(value);
        if (observer.selected && outcome.ready === true && (['outer', 'transfer', 'snapshot', 'bundle'] as const).some((stage) =>
          !observer.rows[`${stage}-entered`] || !observer.rows[`${stage}-settled`])) throw new Error('Unavailable successful-path stage coverage.');
        return { owner: 1, stage: 'mcp', event: 'fulfilled', elapsedMs, ...outcome };
      }); },
      (error: unknown) => { markPreparation(observer, 'mcp', (elapsedMs) => ({ owner: 1, stage: 'mcp', event: 'rejected', elapsedMs,
        ready: 'unknown', isError: 'absent', error: preparationCode(error) })); },
    );
  } catch { preparationUnavailableOnce(observer); }
}

async function installPreparationObserver(owner: FixtureOwner): Promise<void> {
  if (owner !== firstPreparationOwner) return;
  let observer: PreparationObserver | undefined;
  try {
    observer = newPreparationObserver(owner.phases?.baseline);
    owner.preparationStages = observer;
    if (observer.baseline === undefined || !Number.isFinite(observer.baseline) || observer.baseline < 0) throw new Error('Unavailable preparation baseline.');
    const preparation = await import('../../../src/main/services/handoff-preparations');
    const transfer = await import('../../../src/main/services/handoff-transfer-preparation');
    const snapshot = await import('../../../src/main/services/handoff-snapshot');
    const bundle = await import('../../../src/main/services/handoff-git-bundle');
    const outerOriginal = preparation.prepareCallerHandoff, transferOriginal = transfer.prepareHandoffTransfer;
    const snapshotOriginal = snapshot.prepareHandoffSnapshot, bundleOriginal = bundle.prepareHandoffBundle;
    const captured = observer;
    vi.spyOn(preparation, 'prepareCallerHandoff').mockImplementation(function (this: unknown, ...args) {
      return observePreparationStage(captured, 'outer', outerOriginal, this, args);
    });
    vi.spyOn(transfer, 'prepareHandoffTransfer').mockImplementation(function (this: unknown, ...args) {
      return observePreparationStage(captured, 'transfer', transferOriginal, this, args);
    });
    vi.spyOn(snapshot, 'prepareHandoffSnapshot').mockImplementation(function (this: unknown, ...args) {
      return observePreparationStage(captured, 'snapshot', snapshotOriginal, this, args);
    });
    vi.spyOn(bundle, 'prepareHandoffBundle').mockImplementation(function (this: unknown, ...args) {
      return observePreparationStage(captured, 'bundle', bundleOriginal, this, args);
    });
  } catch {
    if (observer) preparationUnavailableOnce(observer);
    else { try { console.error(preparationUnavailable); } catch { /* Optional initialization status, never ACK. */ } }
  }
}

function fixtureOwner(): FixtureOwner {
  const owner = bodyOwner.getStore() ?? activeOwner;
  if (!owner) throw new Error('Producer fixture is not initialized.');
  return owner;
}

function fixtureDirectory(owner = fixtureOwner()): string {
  const directory = owner.directory;
  if (!directory) throw new Error('Producer fixture directory is not initialized.');
  return directory;
}

function allocateDirectory(owner: FixtureOwner, directory: string): void {
  if (owner.directory !== undefined) throw new Error('Producer fixture owner already has its original directory.');
  Object.defineProperty(owner, 'directory', { value: directory, enumerable: true });
}

function registerExpected(owner: FixtureOwner, errors: readonly Error[]): void {
  if (owner.retiring || owner.expected.length || !errors.length) throw new Error('Expected fixture errors must be registered before retirement.');
  owner.expected = Object.freeze([...errors]);
}

function admitOwner(): FixtureOwner {
  if (activeOwner && !activeOwner.complete) throw new Error('Previous producer fixture owner is unfinished; shared setup refused.');
  const owner = newOwner();
  activeOwner = owner;
  return owner;
}

function selectFirstRealOwner(owner: FixtureOwner): void {
  if (firstActualOwner) return;
  // Reserve BOTH selectors before the optional baseline clock/publication can reenter.
  firstActualOwner = owner;
  firstPreparationOwner = owner;
  attachPhaseObserver(owner);
}

function observe(owner: FixtureOwner, stage: 'setup' | 'body', callback: () => Promise<void>): Promise<void> {
  const pending = Promise.resolve().then(() => bodyOwner.run(owner, () => {
    if (stage === 'body') markPhase(owner, 'bodyEntry', 'body-entry');
    return callback();
  }));
  owner[stage] = pending.then(
    () => Object.freeze({ failures: Object.freeze([]) }),
    (error: unknown) => Object.freeze({ failures: Object.freeze([Object.freeze({ stage, error })]) }),
  );
  if (stage === 'body') observePhaseSettlement(owner, pending, 'body');
  return pending;
}

function runFixtureBody(callback: () => Promise<void>): Promise<void> {
  const owner = fixtureOwner();
  if (owner.retiring || owner.body) throw new Error('Producer fixture body cannot be admitted.');
  return observe(owner, 'body', callback);
}

function installFixture(owner: FixtureOwner, fixture: Fixture): void {
  if (owner.fixture) throw new Error('Producer fixture owner already has its original fixture.');
  Object.defineProperty(owner, 'fixture', { value: fixture, enumerable: true });
  if (owner.retiring) throw new Error('Producer fixture setup retired before caller wrapper installation.');
  const callTool = fixture.tools.callTool;
  vi.spyOn(fixture.tools, 'callTool').mockImplementation((...args) => {
    if (args[0] !== caller) return preparationInvocation(owner.preparationStages, false, () => callTool(...args));
    if (owner.retiring) throw new Error('Producer fixture is retiring; no new test calls may start.');
    let trace: (typeof owner.toolWork)[number] | undefined;
    fixtureDiagnostic(() => {
      trace = { tool: args[1].slice(0, 80), started: Date.now(), state: 'pending' };
      owner.toolWork.splice(0, Math.max(0, owner.toolWork.length - 7));
      owner.toolWork.push(trace);
    });
    const stages = owner.preparationStages;
    const selected = !!stages && !stages.selected && args[1] === 'prepare_handoff';
    if (selected) stages.selected = true; // No optional port is called before actual caller admission/registration.
    const pending = preparationInvocation(stages, selected, () => callTool(...args)).then((result) => {
      fixtureDiagnostic(() => { if (trace) trace.state = 'completed'; });
      return result;
    }, (error) => {
      fixtureDiagnostic(() => { if (trace) trace.state = 'failed'; });
      throw error;
    });
    owner.operations.push(pending);
    if (stages?.unavailable && !stages.noticeAttempted) preparationUnavailableOnce(stages);
    if (stages && selected) observePreparationMcp(stages, pending);
    return pending;
  });
}

function fixtureDiagnostic(observe: () => void): void {
  try { observe(); } catch {
    // Optional metadata must not mask actual caller outcomes or strand owned work.
  }
}

async function setupReal(context: TestContext): Promise<void> {
  const owner = admitOwner();
  hookOwners.set(context, owner);
  owner.teardown = [
    async () => { await owner.stop?.(); },
    () => { owner.reset?.(); },
    () => { vi.restoreAllMocks(); },
    () => { vi.useRealTimers(); },
    async () => { (await import('../../../src/main/services/agent-config')).clearAgentConfigCache(); },
    () => { owner.disposed = true; },
    async () => { if (owner.directory) await removeTestTempDir(owner.directory); },
  ];
  selectFirstRealOwner(owner);
  await observe(owner, 'setup', async () => {
    allocateDirectory(owner, await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-producer-admission-')));
    installFixture(owner, await setup(fixtureDirectory(owner), owner));
    await installPreparationObserver(owner);
  });
}

async function setupLight(context: TestContext): Promise<void> {
  const owner = admitOwner();
  hookOwners.set(context, owner);
  owner.teardown = [
    () => { vi.restoreAllMocks(); },
    () => { vi.useRealTimers(); },
    () => { owner.disposed = true; },
    async () => { if (owner.directory) await removeTestTempDir(owner.directory); },
  ];
  await observe(owner, 'setup', async () => {
    allocateDirectory(owner, await fs.mkdtemp(path.join(os.tmpdir(), 'producer-model-')));
  });
}

function releaseOwned(owner: FixtureOwner, callbacks: Array<(origin?: ReleaseOrigin) => void>, origin: ReleaseOrigin): void {
  for (const release of callbacks.splice(0)) {
    if (owner.released.has(release)) continue;
    owner.released.add(release);
    const before = owner.releaseFailures.length;
    try { release(origin); } catch (error) {
      if (!owner.releaseFailures.slice(before).some((failure) => failure.error === error)) {
        owner.releaseFailures.push(Object.freeze({ stage: 'release', error }));
      }
    }
  }
}

function heldRelease(owner: FixtureOwner, release: () => void, preparationPhase = false): (origin?: ReleaseOrigin) => void {
  let released = false;
  const finish = (origin: ReleaseOrigin = 'body') => {
    if (released) return;
    released = true;
    if (preparationPhase) markPhase(owner, 'releaseEntry', `hold-release-${origin}-enter`);
    try { release(); } catch (error) {
      owner.releaseFailures.push(Object.freeze({ stage: 'release', error }));
      if (preparationPhase) markPhase(owner, 'releaseReturn', `hold-release-${origin}-threw`);
      throw error;
    }
    if (preparationPhase) markPhase(owner, 'releaseReturn', `hold-release-${origin}-returned`);
  };
  owner.holds.push(finish);
  // This invocation comes from late registration, not a fresh hook call.
  if (owner.hookRequested) releaseOwned(owner, owner.holds, 'other');
  return finish;
}

function failureError(failures: readonly Failure[]): unknown {
  if (failures.length === 1) return failures[0].error;
  if (failures.length > 1) return Object.assign(new Error('Producer fixture work or teardown failed.'), { errors: Object.freeze(failures.map((failure) => failure.error)) });
  return undefined;
}

async function retireCore(owner: FixtureOwner): Promise<CoreCompletion> {
  fixtureDiagnostic(() => {
    if (process.platform === 'win32') {
      const recent = owner.toolWork.slice(-8);
      if (recent.some((work) => work.state === 'pending')) {
        const now = Date.now();
        console.error('Producer fixture teardown work:', recent.map((work) => ({
          tool: work.tool.slice(0, 80), state: work.state, ageMs: now - work.started,
        })));
      }
    }
  });
  releaseOwned(owner, owner.releases, 'core');
  const failures: Failure[] = [...(await owner.setup)?.failures ?? []];
  const drained = new Set<Promise<unknown>>();
  while (owner.operations.length) {
    const batch = owner.operations.splice(0).filter((pending) => {
      if (drained.has(pending)) return false;
      drained.add(pending);
      return true;
    });
    for (const outcome of await Promise.allSettled(batch)) {
      if (outcome.status === 'rejected') failures.push(Object.freeze({ stage: 'work', error: outcome.reason }));
    }
    releaseOwned(owner, owner.releases, 'core');
  }
  const teardown: Completion[] = [];
  for (const finish of owner.teardown) {
    const step: Failure[] = [];
    try { await finish(); } catch (error) { step.push(Object.freeze({ stage: 'teardown', error })); }
    teardown.push(Object.freeze({ failures: Object.freeze(step) }));
    failures.push(...step);
  }
  failures.push(...owner.releaseFailures);
  return Object.freeze({ failures: Object.freeze(failures), teardown: Object.freeze(teardown), error: failureError(failures) });
}

function coreCompletion(owner: FixtureOwner, origin: RetirementOrigin = 'other'): Promise<CoreCompletion> {
  if (!owner.core) {
    owner.retiring = true;
    let resolve!: (record: CoreCompletion) => void;
    let reject!: (error: unknown) => void;
    owner.core = new Promise<CoreCompletion>((complete, failed) => { resolve = complete; reject = failed; });
    observePhaseSettlement(owner, owner.core, 'core');
    markPhase(owner, 'coreEntry', `core-created-${origin}`);
    retireCore(owner).then(resolve, reject);
  }
  return owner.core;
}

async function cleanupFixture(owner = fixtureOwner()): Promise<void> {
  const record = await coreCompletion(owner, 'manual');
  if (record.failures.length) throw record.error;
}

async function acknowledgeExpected(owner: FixtureOwner, error: unknown): Promise<void> {
  const record = await coreCompletion(owner);
  expect(owner.expected.length).toBeGreaterThan(0);
  expect(record.failures).toHaveLength(owner.expected.length);
  expect(error).toBe(record.error);
  if (record.failures.length > 1) {
    if (!(error instanceof Error) || !('errors' in error) || !Array.isArray(error.errors)) {
      throw new Error('Expected the complete original aggregate fixture error references.');
    }
    const originals: unknown[] = error.errors;
    expect(originals).toHaveLength(owner.expected.length);
    originals.forEach((original, index) => { expect(original).toBe(owner.expected[index]); });
  }
  record.failures.forEach((failure, index) => {
    expect(failure.stage).toBe('work');
    expect(failure.error).toBe(owner.expected[index]);
  });
  for (const failure of record.failures) owner.acknowledged.add(failure);
}

function hookCompletion(owner: FixtureOwner): Promise<Completion> {
  if (!owner.hook) {
    let resolve!: (record: Completion) => void;
    let reject!: (error: unknown) => void;
    owner.hook = new Promise<Completion>((complete, failed) => { resolve = complete; reject = failed; });
    owner.hookRequested = true;
    const retiring = coreCompletion(owner, 'hook');
    observePhaseSettlement(owner, owner.hook, 'hook');
    markPhase(owner, 'hookEntry', 'hook-request-fenced');
    releaseOwned(owner, owner.holds, 'hook');
    (async () => {
      const core = await retiring;
      const body = await owner.body;
      const all = [...core.failures, ...owner.releaseFailures.filter((failure) => !core.failures.includes(failure)), ...body?.failures ?? []];
      owner.final = Object.freeze({ failures: Object.freeze(all) });
      owner.complete = true;
      if (activeOwner === owner) activeOwner = undefined;
      markPhase(owner, 'complete', 'owner-complete');
      return Object.freeze({ failures: Object.freeze(all.filter((failure) => !owner.acknowledged.has(failure))) });
    })().then(resolve, reject);
  }
  return owner.hook;
}
async function cleanupContext(context: TestContext): Promise<void> {
  const owner = hookOwners.get(context);
  if (!owner) return;
  const record = await hookCompletion(owner);
  if (record.failures.length) throw failureError(record.failures);
}

function current(): Fixture {
  const owner = fixtureOwner();
  if (owner.disposed || !owner.fixture) throw new Error('Producer fixture is not initialized.');
  return owner.fixture;
}

async function prepare(fx: Fixture, exclude?: string[]): Promise<HandoffManifestSummary> {
  const result = await fx.tools.callTool(caller, 'prepare_handoff', { mode: 'worktree', ...(exclude && { exclude }) });
  expect(result.isError).not.toBe(true);
  const value = resultValue(result);
  expect(value).toMatchObject({ ready: true });
  if (!value || typeof value !== 'object' || !('summary' in value) || !('manifest' in value)) throw new Error('Expected a prepared manifest and summary.');
  const summary = summarizeHandoffManifest(parseHandoffManifest(value.manifest));
  expect(value.summary).toEqual(summary);
  return summary;
}

const offerArgs = (manifest: HandoffManifestSummary) => ({
  to: receiver, task: 'Continue fixture', brief: 'Synthetic unit fixture only', mode: 'worktree', manifest,
});

async function offer(fx: Fixture, summary: HandoffManifestSummary): Promise<Handoff> {
  const result = await fx.tools.callTool(caller, 'offer_handoff', offerArgs(summary));
  expect(result.isError).not.toBe(true);
  return parseHandoff(resultValue(result));
}

function catalog(fx: Fixture): Promise<string> {
  const owner = fixtureOwner();
  return ownFixtureRead(owner, () => nativeFs.promises.readFile(path.join(fx.userData, 'handoff-preparations.json'), 'utf8'), fx);
}

// The captured prepared-record lookup reads a real manifest before the dependent
// snapshot byte read. One original-owner claim covers that whole admitted chain.
function verifyCapturedPreparedSource(fx: Fixture, record: Handoff, project: Fixture['project'], second: string): Promise<void> {
  const owner = fixtureOwner();
  return ownFixtureRead(owner, async () => {
    const prepared = await fx.preparation.preparedSourceForRecord(record);
    expect(prepared.source.project).toEqual(project);
    expect(prepared.source.worktreeRoot).toBe(second);
    expect(await fs.readFile(path.join(prepared.snapshot.root, 'files', 'fixture.txt'), 'utf8')).toBe(contents);
  }, fx);
}

function verifySource(fx: Fixture, record: Handoff, summary: HandoffManifestSummary): Promise<void> {
  const owner = fixtureOwner();
  return ownFixtureRead(owner, async () => {
    expect(record.manifest).toEqual(summary);
    expect(fx.host.store.get(record.id)).toEqual(record);
    const prepared = await fx.preparation.preparedSourceForRecord(record);
    expect(prepared.source.project).toEqual(fx.project);
    expect(prepared.source.worktreeRoot).toBe(fx.repository);
    expect(await nativeFs.promises.readFile(path.join(prepared.snapshot.root, 'files', 'fixture.txt'), 'utf8')).toBe(contents);
  }, fx);
}

async function queuedOffer(fx: Fixture, seed: Handoff, summary: HandoffManifestSummary, args = offerArgs(summary)) {
  const entered = deferred(), queued = deferred(), release = deferred();
  fixtureOwner().releases.push(release.resolve);
  const transact: Fixture['host']['store']['transact'] = fx.host.store.transact.bind(fx.host.store);
  vi.spyOn(fx.host.store, 'transact').mockImplementation((id, change) => {
    if (id !== seed.id) queued.resolve();
    return transact(id, change);
  });
  const actualOffer: Fixture['host']['coordinator']['service']['offer'] = fx.host.coordinator.service.offer.bind(fx.host.coordinator.service);
  // Coordinator pruning precedes this entry. The blocker is an actual older history transaction.
  vi.spyOn(fx.host.coordinator.service, 'offer').mockImplementation((input, sender, beforeCommit, admission) => {
    const blocker = transact(seed.id, async (record) => {
      if (!record) throw new Error('Missing genuine seed history.');
      entered.resolve();
      await release.promise;
      return record;
    });
    fixtureOwner().operations.push(blocker);
    return actualOffer(input, sender, beforeCommit, admission);
  });
  const pending = fx.tools.callTool(caller, 'offer_handoff', args);
  fixtureOwner().operations.push(pending);
  await Promise.race([
    Promise.all([entered.promise, queued.promise]),
    pending.then((result) => { throw new Error(`Offer settled before its actual history-queue hold: ${JSON.stringify(result)}`); }),
  ]);
  return { pending, release: release.resolve };
}

async function heldPostPositiveSource(fx: Fixture, args: Record<string, unknown>, beforeVerification = false) {
  const permissions = await import('../../../src/main/services/clubhouse-mcp/handoff-permissions');
  const approve = permissions.handoffAgreementCallApproved, source = fx.source.callerHandoffSource;
  const entered = deferred(), release = deferred();
  fixtureOwner().releases.push(release.resolve);
  let positive = false, held = false, returned = false, positiveCalls = 0;
  vi.spyOn(permissions, 'handoffAgreementCallApproved').mockImplementation(async (...input) => {
    const allowed = await approve(...input);
    if (input[1] === 'handoff.offer') {
      positive = allowed;
      if (allowed) {
        positiveCalls++;
        if (beforeVerification) { entered.resolve(); await release.promise; }
      }
    }
    return allowed;
  });
  vi.spyOn(fx.source, 'callerHandoffSource').mockImplementation(async (...input) => {
    const selected = await source(...input);
    if (positive && !held && !beforeVerification && input[0] === caller) {
      held = true;
      entered.resolve();
      await release.promise;
      returned = true;
    }
    return selected;
  });
  const pending = fx.tools.callTool(caller, 'offer_handoff', args);
  fixtureOwner().operations.push(pending);
  await Promise.race([entered.promise, pending.then(() => { throw new Error('Offer settled before postpositive source verification.'); })]);
  expect(positiveCalls).toBe(1);
  return { pending, release: release.resolve, returned: () => returned };
}


export function getActiveOwner(): FixtureOwner | undefined {
  return activeOwner;
}

export function setActiveOwner(owner: FixtureOwner | undefined): void {
  activeOwner = owner;
}

function windowsCleanup(): Promise<void> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (!platform?.configurable) throw new Error('Cannot isolate the synchronous Windows diagnostic branch.');
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    return cleanupFixture();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
}

async function heldFixturePreparation(fx: Fixture) {
  const entered = deferred(), release = deferred();
  const owner = fixtureOwner();
  const finish = heldRelease(owner, release.resolve, true);
  const source = fx.source.callerHandoffSource;
  vi.spyOn(fx.source, 'callerHandoffSource').mockImplementation(async (...args) => {
    const selected = await source(...args);
    markPhase(owner, 'sourceEntry', 'source-entered');
    entered.resolve();
    await release.promise;
    return selected;
  });
  const pending = fx.tools.callTool(caller, 'prepare_handoff', { mode: 'worktree' });
  observePhaseSettlement(owner, pending, 'preparation');
  await Promise.race([
    entered.promise,
    pending.then(() => { throw new Error('Preparation settled before its actual source hold.'); }),
  ]);
  return { pending, release: finish };
}

async function heldSelection(fx: Fixture, args: Record<string, unknown>, afterSelection = false) {
  const entered = deferred(), release = deferred();
  fixtureOwner().releases.push(release.resolve);
  const select = fx.preparation.selectPreparedHandoff;
  let selected: Awaited<ReturnType<typeof select>> | undefined;
  vi.spyOn(fx.preparation, 'selectPreparedHandoff').mockImplementation(async (...input) => {
    if (afterSelection) selected = await select(...input);
    entered.resolve();
    await release.promise;
    return selected ?? select(...input);
  });
  const pending = fx.tools.callTool(caller, 'offer_handoff', args);
  fixtureOwner().operations.push(pending);
  await entered.promise;
  return { pending, release: release.resolve, selected: () => selected };
}

function heldRename(fx: Fixture, filename: string, eligible = () => true) {
  const entered = deferred(), release = deferred();
  fixtureOwner().releases.push(release.resolve);
  const rename: typeof nativeFs.promises.rename = nativeFs.promises.rename.bind(nativeFs.promises);
  vi.spyOn(nativeFs.promises, 'rename').mockImplementation(async (from, to) => {
    if (to === path.join(fx.userData, filename) && eligible()) {
      entered.resolve();
      await release.promise;
    }
    return rename(from, to);
  });
  return { entered: entered.promise, release: release.resolve };
}

function remote(fx: Fixture) {
  return ownGrantIO(fixtureOwner(), async () => {
    const { publicKey } = generateKeyPairSync('ed25519');
    const publicKeyBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const fingerprint = fx.machine.identity.computeFingerprint(publicKeyBase64);
    fx.machine.peers.addPeer({
      fingerprint, publicKey: publicKeyBase64, alias: 'Remote fixture', icon: 'computer', color: 'indigo',
      role: 'member', kind: 'desktop', pairedAt: '2026-01-01T00:00:00.000Z', lastSeen: '',
      // Pinned, as a paired computer is: an unpinned row needs pairing and admits nothing.
      tlsCertificateFingerprint: fx.machine.tls.certificateFingerprint(fx.machine.cert.certPem), tlsCertificatePem: fx.machine.cert.certPem,
    });
    await fx.grants.updateAgentGrantChanges(caller, () => ({
      changes: [
        { action: 'handoff.offer', target: { kind: 'connected' }, mode: 'allow' },
        { action: 'handoff.offer', target: { kind: 'remote_dispatcher' }, mode: 'allow' },
      ],
    }));
    vi.spyOn(fx.machine.client, 'isMachineConnected').mockImplementation((machine) => machine === fingerprint);
    return fingerprint;
  }, fx);
}

async function configuredSource(fx: Fixture) {
  const config = await import('../../../src/main/services/agent-config');
  const row: DurableAgentConfig = { id: caller, name: 'Original source', color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z', worktreePath: fx.repository };
  const directory = path.join(fx.repository, '.clubhouse');
  await fs.mkdir(directory, { recursive: true });
  const write = async () => {
    await fs.writeFile(path.join(directory, 'agents.json'), JSON.stringify([row]));
    config.clearAgentConfigCache(fx.repository);
  };
  await write();
  fx.gate.forgetMcpCaller(caller);
  fx.gate.setMcpCaller(caller, fx.repository, row);
  return { row, write };
}

async function heldStandalonePreparation(fx: Fixture, mode: 'branch' | 'worktree') {
  const entered = deferred(), release = deferred(), selected = deferred();
  fixtureOwner().releases.push(release.resolve);
  const originalSource = fx.source.callerHandoffSource, select = fx.preparation.selectPreparedHandoff;
  let first = true;
  vi.spyOn(fx.source, 'callerHandoffSource').mockImplementation(async (...args) => {
    const source = await originalSource(...args);
    if (first) {
      first = false; entered.resolve();
      await release.promise;
    }
    return source;
  });
  vi.spyOn(fx.preparation, 'selectPreparedHandoff').mockImplementation((...args) => {
    const pending = select(...args);
    selected.resolve();
    return pending;
  });
  const pending = fx.tools.callTool(caller, 'prepare_handoff', { mode });
  fixtureOwner().operations.push(pending);
  await entered.promise;
  return { pending, release: release.resolve, selected: selected.promise };
}

async function sentinelOwner(owner = newOwner()) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'producer-owner-control-'));
  allocateDirectory(owner, directory);
  owner.teardown = [
    () => { owner.disposed = true; },
    async () => { await removeTestTempDir(directory); },
  ];
  return owner;
}

function preparationControl() {
  const observer = newPreparationObserver(performance.now()), lines: string[] = [];
  observer.publish = (line) => { lines.push(line); };
  return { observer, lines };
}

function phaseControl(owner: FixtureOwner) {
  attachPhaseObserver(owner);
  const observer = owner.phases;
  if (!observer) throw new Error('Expected isolated diagnostic observer.');
  const lines: string[] = [];
  observer.publish = (line) => { lines.push(line); };
  return { observer, lines };
}

export {
  acknowledgeExpected,
  admitOwner,
  allocateDirectory,
  attachPhaseObserver,
  bodyOwner,
  caller,
  catalog,
  cleanupContext,
  cleanupFixture,
  configuredSource,
  contents,
  coreCompletion,
  current,
  deferred,
  exec,
  fixtureDirectory,
  fixtureOwner,
  flushMicrotasks,
  heldFixturePreparation,
  heldPostPositiveSource,
  heldRelease,
  heldRename,
  heldSelection,
  heldStandalonePreparation,
  hookCompletion,
  initializeRepository,
  installFixture,
  markPhase,
  markPreparation,
  newOwner,
  newPreparationObserver,
  observe,
  observePhaseSettlement,
  observePreparationMcp,
  observePreparationStage,
  offer,
  offerArgs,
  ownFixtureRead,
  ownGrantIO,
  phaseControl,
  phasePrefix,
  phaseUnavailable,
  prepare,
  preparationControl,
  preparationInvocation,
  preparationMcp,
  preparationPrefix,
  preparationUnavailable,
  preparationUnavailableOnce,
  queuedOffer,
  receiver,
  registerExpected,
  remote,
  resultValue,
  runFixtureBody,
  sentinelOwner,
  setupLight,
  setupReal,
  verifyCapturedPreparedSource,
  verifySource,
  windowsCleanup,
};
export type {
  Completion,
  CoreCompletion,
  Fixture,
  FixtureOwner,
  PhaseObserver,
  PhaseRow,
  PreparationObserver,
  PreparationRow,
  PreparationStage,
};
