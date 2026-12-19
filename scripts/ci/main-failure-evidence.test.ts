import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';

// Match YAML's normalized newlines when Git checks the workflow out with CRLF.
const workflow = readFileSync(path.resolve(__dirname, '../../.github/workflows/validate.yml'), 'utf8').replace(/\r\n/g, '\n');
const marker = '          # BEGIN bounded JUnit evidence parser';
const end = '          # END bounded JUnit evidence parser';
const start = workflow.indexOf(marker);
if (start < 0 || workflow.indexOf(end, start) < 0) throw new Error('Inline evidence parser missing');
const source = workflow.slice(start, workflow.indexOf(end, start)).split('\n').map(line => line.slice(10)).join('\n');

interface Artifact {
  name: string;
  entries?: Record<string, string>;
  expired?: boolean;
  size?: number;
  unavailable?: boolean;
  utf16?: boolean;
}
const windows = 'Unit + Component Tests (windows-latest, 2/2)';
const ubuntu = 'Unit + Component Tests (ubuntu-latest, 4/4)';
const xml = (cases: string) => `<testsuites><testsuite name="src/main/example.test.ts">${cases}</testsuite></testsuites>`;
const failed = (name: string) => `<testcase classname="${name}"><failure message="PRIVATE MESSAGE">PRIVATE STACK</failure></testcase>`;
// The harness writes these fixed stderr lines; a timeout reports the last one seen.
const phaseLines = ['started', 'ready', 'prepared', 'collected'].map(phase => `fixture-phase:${phase}`);

type Job = string | { name: string; steps: { name: string; conclusion: string }[] };

// Execute the exact workflow code against synthetic in-memory archives only.
// No gh/network invocation, filesystem extraction or issue writes occur.
const workerScript = String.raw`
import sys
def mark(phase):
    print('fixture-phase:' + phase, file=sys.stderr, flush=True)
mark('started')
import io, json, zipfile
def collect(payload):
    ns = {'__name__': 'fixture'}
    exec(payload['source'], ns)
    mark('ready')
    original = {key: ns[key] for key in ('MAX_ARCHIVE', 'MAX_XML', 'MAX_TOTAL_XML', 'MAX_DOWNLOAD', 'MAX_ARTIFACTS', 'MAX_PATHS')}
    ns.update(payload['limits'])
    records, blobs, unavailable = [], {}, set()
    for identifier, artifact in enumerate(payload['artifacts'], 1):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            for name, text in artifact.get('entries', {}).items():
                archive.writestr(name, text.encode('utf-16' if artifact.get('utf16') else 'utf-8'))
        blobs[identifier] = buffer.getvalue()
        records.append({'id': identifier, 'name': artifact['name'], 'expired': artifact.get('expired', False), 'size_in_bytes': artifact.get('size', len(blobs[identifier]))})
        if artifact.get('unavailable'):
            unavailable.add(identifier)
    loads = []
    def load(identifier):
        loads.append(identifier)
        if identifier in unavailable:
            raise ValueError('PRIVATE DOWNLOAD ERROR')
        return blobs[identifier]
    jobs = {'jobs': [dict(job if isinstance(job, dict) else {'name': job}, conclusion='failure') for job in payload['names']], 'total_count': 101 if payload['truncated'] else len(payload['names'])}
    listing = {'artifacts': records, 'total_count': 101 if payload['truncated'] else len(records)}
    mark('prepared')
    output = ns['collect_evidence'](jobs, listing, load)
    mark('collected')
    return {'output': output, 'loads': loads, 'limits': original}
mark('ready')
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    mark('started')
    print(json.dumps(collect(json.loads(line))), flush=True)
`;

interface CollectionResult {
  output: string;
  loads: number[];
  limits: Record<string, number>;
}
interface PendingResponse {
  startup: boolean;
  resolve: (result: CollectionResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
let worker: ChildProcessWithoutNullStreams;
let pending: PendingResponse | undefined;
let workerFailure: Error | undefined;
let stopping: Promise<void> | undefined;
let closed = false;
let lastPhase = 'fixture-phase:no marker';

function waitForClose(timeout: number): Promise<boolean> {
  if (closed) return Promise.resolve(true);
  return new Promise<boolean>(resolve => {
    const onClose = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      worker.removeListener('close', onClose);
      resolve(false);
    }, timeout);
    worker.once('close', onClose);
  });
}

function stopWorker(): Promise<void> {
  if (stopping) return stopping;
  stopping = (async (): Promise<void> => {
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Evidence worker stopped with a pending response'));
      pending = undefined;
    }
    if (!worker || closed) return;
    worker.stdin.end();
    if (await waitForClose(250)) return;
    worker.kill('SIGTERM');
    if (await waitForClose(1_000)) return;
    worker.kill('SIGKILL');
    if (await waitForClose(1_000)) return;
    worker.stdin.destroy();
    worker.stdout.destroy();
    worker.stderr.destroy();
    worker.unref();
    throw new Error('Evidence worker did not close after SIGKILL');
  })();
  return stopping;
}

function failWorker(error: Error): void {
  workerFailure ??= error;
  if (pending) {
    clearTimeout(pending.timer);
    pending.reject(workerFailure);
    pending = undefined;
  }
  // Keep shutdown rejection observed immediately; afterAll also awaits it.
  void stopWorker().catch((shutdownError: unknown): void => {
    console.error('Evidence worker cleanup failed', shutdownError);
  });
}

function waitForResponse(startup: boolean): Promise<CollectionResult> {
  if (workerFailure) return Promise.reject(workerFailure);
  if (pending) return Promise.reject(new Error('Evidence worker already has a pending request'));
  lastPhase = 'fixture-phase:no marker';
  return new Promise<CollectionResult>((resolve, reject) => {
    // Cold Python/Defender startup happens once. Requests get their own bound.
    const timeout = startup ? 30_000 : 15_000;
    const timer = setTimeout(() => {
      console.error(lastPhase);
      failWorker(new Error(`Evidence worker ${startup ? 'startup' : 'request'} timed out after ${timeout}ms`));
    }, timeout);
    pending = { startup, resolve, reject, timer };
  });
}

// Allow cold Windows Python/Defender startup plus bounded failure cleanup.
beforeAll(async () => {
  worker = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-u', '-c', workerScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const ready = waitForResponse(true);
  worker.on('error', () => failWorker(new Error('Evidence worker failed to start')));
  worker.on('exit', (code, signal) => {
    if (!stopping) failWorker(new Error(`Evidence worker exited prematurely (code ${code}, signal ${signal})`));
  });
  worker.on('close', () => { closed = true; });
  worker.stdin.on('error', () => failWorker(new Error('Evidence worker stdin failed')));
  worker.stdout.on('error', () => failWorker(new Error('Evidence worker stdout failed')));
  worker.stderr.on('error', () => failWorker(new Error('Evidence worker stderr failed')));
  let stderr = '';
  let discardStderrLine = false;
  worker.stderr.setEncoding('utf8');
  worker.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    let newline: number;
    while ((newline = stderr.indexOf('\n')) >= 0) {
      const line = stderr.slice(0, newline).replace(/\r$/, '');
      stderr = stderr.slice(newline + 1);
      if (!discardStderrLine && phaseLines.includes(line)) lastPhase = line;
      discardStderrLine = false;
    }
    // Discard oversized lines in full; a suffix must never become a marker.
    if (stderr.length > 128) {
      stderr = '';
      discardStderrLine = true;
    }
  });
  let stdout = '';
  worker.stdout.setEncoding('utf8');
  worker.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    let newline: number;
    while ((newline = stdout.indexOf('\n')) >= 0) {
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      try {
        const response: unknown = JSON.parse(line);
        if (!pending || !response || typeof response !== 'object') {
          throw new Error('Unexpected evidence worker response');
        }
        const result = response as CollectionResult & { ready?: boolean };
        if (pending.startup ? result.ready !== true : (
          typeof result.output !== 'string' || !Array.isArray(result.loads)
          || !result.limits || typeof result.limits !== 'object'
        )) throw new Error('Invalid evidence worker response');
        clearTimeout(pending.timer);
        pending.resolve(result);
        pending = undefined;
      } catch {
        // Do not include arbitrary response text or JSON parser excerpts.
        failWorker(new Error('Evidence worker returned an invalid JSON response'));
        return;
      }
    }
  });
  await ready;
}, 35_000);

// EOF first, then bounded SIGTERM/SIGKILL escalation on either platform.
afterAll(async () => {
  await stopWorker();
}, 5_000);

async function collect(names: Job[], artifacts: Artifact[], limits: Record<string, number> = {}, truncated = false): Promise<CollectionResult> {
  if (workerFailure) throw workerFailure;
  if (stopping) throw new Error('Evidence worker is stopping');
  if (pending) throw new Error('Evidence worker already has a pending request');
  const response = waitForResponse(false);
  // One request is in flight. The write callback observes flush/backpressure
  // errors while the response timer also bounds a stalled pipe.
  try {
    worker.stdin.write(`${JSON.stringify({ source, names, artifacts, limits, truncated })}\n`, (error: Error | null): void => {
      if (error) failWorker(new Error('Evidence worker request write failed'));
    });
  } catch {
    failWorker(new Error('Evidence worker request write failed'));
  }
  return response;
}

it('reads Vitest failure/error paths once without emitting messages, test titles or stacks', async () => {
  const report = xml(failed('src/main/example.test.ts') + '<testcase file="src/main/example.test.ts"><error>PRIVATE ERROR</error></testcase>');
  const result = await collect([windows], [{ name: 'test-results-windows-latest-2', entries: { 'test-results.xml': report, 'ignored.py': 'raise RuntimeError("DO NOT RUN")' } }]);
  expect(result.output.match(/- `src\/main\/example.test.ts`/g)).toHaveLength(1);
  expect(result.output).toContain('Coverage: 1/1');
  expect(result.output).not.toMatch(/PRIVATE|DO NOT RUN/);
  expect(result.loads).toEqual([1]);
  expect(result.limits).toEqual({ MAX_ARCHIVE: 8 * 1024 * 1024, MAX_XML: 16 * 1024 * 1024, MAX_TOTAL_XML: 64 * 1024 * 1024, MAX_DOWNLOAD: 64 * 1024 * 1024, MAX_ARTIFACTS: 8, MAX_PATHS: 20 });
});

it('normalizes relative Windows file paths and maps bare Playwright specs only in E2E artifacts', async () => {
  const result = await collect([windows, 'Chat E2E Tests (windows-2022, 1/3)'], [
    { name: 'test-results-windows-latest-2', entries: { 'test-results.xml': xml(failed('src\\main\\example.test.ts')) } },
    { name: 'chat-e2e-traces-windows-2022-1', entries: { 'junit.xml': xml(failed('chat.spec.ts')) } },
  ]);
  expect(result.output).toContain('- `src/main/example.test.ts`');
  expect(result.output).toContain('- `e2e/chat.spec.ts`');
  expect(result.output).toContain('Coverage: 2/2');
});

it('refuses absolute, traversal, control and Markdown paths without echoing them', async () => {
  const paths = ['/private/secret.test.ts', 'C:\\private\\secret.test.ts', '../secret.test.ts', 'src/../secret.test.ts', 'src/`secret.test.ts', 'https://private/secret.test.ts', 'src/secret&#10;.test.ts'];
  // No suite name fallback: each invalid case must be counted as unavailable.
  const report = `<testsuite>${paths.map(failed).join('')}</testsuite>`;
  const result = await collect([windows], [{ name: 'test-results-windows-latest-2', entries: { 'test-results.xml': report } }]);
  expect(result.output).toContain('7 failed cases had no validated repository-relative test path.');
  expect(result.output).not.toContain('secret');
  expect(result.output).toContain('not a passing result');
});

it.each(['<!DOCTYPE testsuite [<!ENTITY a "PRIVATE ENTITY">]><testsuite>&a;</testsuite>', '<testsuite>PRIVATE MALFORMED', '<not-junit/>'])('marks unsafe or malformed XML unavailable', async report => {
  const result = await collect([windows], [{ name: 'test-results-windows-latest-2', entries: { 'test-results.xml': report } }]);
  expect(result.output).toContain('Coverage: 0/1');
  expect(result.output).not.toMatch(/PRIVATE|ENTITY|MALFORMED/);
});

it('rejects UTF-16 DTDs rather than bypassing the UTF-8 entity check', async () => {
  const result = await collect([windows], [{ name: 'test-results-windows-latest-2', utf16: true, entries: { 'test-results.xml': '<!DOCTYPE testsuite [<!ENTITY a "PRIVATE">]><testsuite>&a;</testsuite>' } }]);
  expect(result.output).toContain('Coverage: 0/1');
  expect(result.output).not.toContain('PRIVATE');
});

it('preserves readable evidence with missing, expired, unmapped and unavailable artifacts', async () => {
  const result = await collect([windows, ubuntu, 'ESLint', 'Heavy Unit Tests (windows-latest, transfer)', 'Heavy Unit Tests (windows-latest, producer)'], [
    { name: 'test-results-windows-latest-2', entries: { 'test-results.xml': xml(failed('src/main/example.test.ts')) } },
    { name: 'test-results-ubuntu-latest-4', expired: true },
    { name: 'test-results-windows-latest-heavy-producer', unavailable: true },
  ]);
  expect(result.output).toContain('Coverage: 1/5');
  expect(result.output).toContain('4 unavailable, missing, unmapped or limited');
  expect(result.output).not.toContain('PRIVATE');
  expect(result.loads).toEqual([1, 3]);
});

it('never extracts traversal entries and bounds archive, XML and duplicate report inputs', async () => {
  const good = xml(failed('src/main/example.test.ts'));
  const ignored = await collect([windows], [{ name: 'test-results-windows-latest-2', entries: { '../test-results.xml': good } }]);
  expect(ignored.output).toContain('Coverage: 0/1');
  const oversized = await collect([windows], [{ name: 'test-results-windows-latest-2', size: 8 * 1024 * 1024 + 1 }]);
  expect(oversized.loads).toEqual([]);
  const xmlLimit = await collect([windows], [{ name: 'test-results-windows-latest-2', entries: { 'test-results.xml': good } }], { MAX_XML: 16 });
  expect(xmlLimit.output).toContain('Coverage: 0/1');
  const duplicate = await collect([windows], [
    { name: 'test-results-windows-latest-2' }, { name: 'test-results-windows-latest-2' },
  ]);
  expect(duplicate.loads).toEqual([]);
});

it('charges malformed XML against the total uncompressed budget before a later artifact', async () => {
  const malformed = '<testsuite>broken';
  const result = await collect([windows, ubuntu], [
    { name: 'test-results-windows-latest-2', entries: { 'test-results.xml': malformed } },
    { name: 'test-results-ubuntu-latest-4', entries: { 'test-results.xml': xml(failed('src/main/example.test.ts')) } },
  ], { MAX_TOTAL_XML: Buffer.byteLength(malformed) });
  expect(result.loads).toEqual([1, 2]);
  expect(result.output).toContain('Coverage: 0/2');
});

it('bounds artifact requests and emitted paths, with explicit truncated coverage', async () => {
  const names = ['ubuntu-latest', 'windows-2022'].flatMap(os =>
    Array.from({ length: 3 }, (_, i) => `E2E Tests (${os}, ${i + 1}/3)`))
    .concat(Array.from({ length: 3 }, (_, i) => `Annex E2E Tests (ubuntu-latest, ${i + 1}/6)`));
  const artifacts = names.map((name, index) => ({
    name: `${index < 6 ? 'playwright' : 'annex'}-traces-${index >= 3 && index < 6 ? 'windows-2022' : 'ubuntu-latest'}-${index % 3 + 1}`,
    entries: { 'junit.xml': xml(Array.from({ length: 24 }, (_, i) => failed(`e2e/file${i}.spec.ts`)).join('')) },
  }));
  const result = await collect(names, artifacts, {}, true);
  expect(result.loads).toHaveLength(8);
  expect(result.output.match(/^- `/gm)).toHaveLength(20);
  expect(result.output).toContain('Coverage: 8/9');
  expect(result.output).toContain('Only the first 20 validated paths');
  expect(result.output).toContain('coverage is incomplete');
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(12000);
});

const chunkArtifact = 'test-results-ubuntu-latest-chunk-guards';
const guardStep = 'Claude SDK, telemetry and voice chunk guards (Linux)';
const guard = 'scripts/check-claude-sdk-chunk.test.ts';
const chunkJob = (conclusion: string, name = 'Main bundle chunk guards (ubuntu-latest)'): Job => ({ name, steps: [{ name: guardStep, conclusion }] });
const guardReport = (cases: string) => ({ name: chunkArtifact, entries: { 'test-results.xml': xml(cases) } });
const skippedGuard = `<testcase classname="${guard}"><skipped/></testcase>`;

it.each([
  ['failure', guard],
  ['timed_out', 'scripts/check-telemetry-chunk-size.test.ts'],
  ['failure', 'scripts/check-voice-chunk.test.ts'],
])('attributes a chunk guard step %s (%s) to the Linux chunk job, not the shard that skipped it', async (conclusion, failedGuard) => {
  const result = await collect([chunkJob(conclusion), ubuntu], [
    guardReport(failed(failedGuard)),
    { name: 'test-results-ubuntu-latest-4', entries: { 'test-results.xml': xml(skippedGuard) } },
  ]);
  expect(result.output.match(/^- `.*`$/gm)).toEqual([`- \`${failedGuard}\``]);
  expect(result.output).toContain('Coverage: 2/2');
});

it.each([
  ['the guards passed (a Copilot-only failure)', chunkJob('success')],
  ['the guards were skipped', chunkJob('skipped')],
  ['the job was cancelled in the guard step', chunkJob('cancelled')],
  ['there is no step metadata', 'Main bundle chunk guards (ubuntu-latest)'],
  ['it is the Windows leg', chunkJob('failure', 'Main bundle chunk guards (windows-2022)')],
])('reads no guard JUnit for a failed chunk job when %s', async (_when, job) => {
  const result = await collect([job], [guardReport(failed(guard))]);
  expect(result.loads).toEqual([]);
  expect(result.output).toContain('Coverage: 0/1');
  expect(result.output).not.toContain(guard);
});

it('keeps the existing missing and empty report results for a failed guard step', async () => {
  expect((await collect([chunkJob('failure')], [])).output).toContain('Coverage: 0/1');
  const empty = await collect([chunkJob('failure')], [guardReport('')]);
  expect(empty.output).toContain('Coverage: 1/1');
  expect(empty.output).toContain('not a passing result');
  // The parser matches the step by the name the workflow gives it.
  expect(workflow).toContain(`- id: chunk-guards\n        name: ${guardStep}\n`);
});

it('keeps failure-only reporting, existing permissions and issue updates with an evidence fallback', () => {
  const job = workflow.slice(workflow.indexOf('  report-main-failure:'));
  expect(job).toContain("contains(needs.*.result, 'failure')");
  expect(job).toContain('permissions:\n      issues: write\n      actions: read');
  expect(job).not.toContain('actions/checkout');
  expect(job).toContain("if ! python3 - <<'PY_EVIDENCE'");
  expect(job).toContain('Failing test file evidence unavailable; job/run reporting is retained.');
  expect(job).toContain('[ -s "$RUNNER_TEMP/validate-failed-tests.md" ]');
  expect(job).toContain('-le 12000');
  expect(job).toContain('body=$(printf \'%s\\n\\n%s\\n\' "$body" "$evidence")');
  expect(job).toContain('gh issue comment "$n" --body "$body"');
  expect(job).toContain('gh issue create --title "Validate is failing on main"');
  expect(job).not.toMatch(/gh (run rerun|issue close)|workflow_dispatch|npm (ci|test)/);
});
