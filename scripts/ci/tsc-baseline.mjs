// A typecheck held to a committed baseline of errors per file (#4508).
//
//   node scripts/ci/tsc-baseline.mjs <tsconfig> <baseline.json> [--update] [--tsbuildinfo <file>]
//
// Fails when a file has more errors than its baseline entry, or has errors and
// no entry. The codes in IGNORED aren't counted. `--update` writes the current counts, and refuses to raise or add
// one. A renamed file with errors is the one case to move by hand in the JSON.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Checking the whole project with its tests needs more than Node's default heap. */
const HEAP_MB = 8192;

/**
 * Not counted: a function (TS7011) or property (TS7018) whose type widened to
 * `any` from a bare `null`, `undefined` or `[]`. Without strictNullChecks every
 * untyped literal like that in a new test raises one (#4508). `npm run typecheck`
 * still reports them in product source.
 */
export const IGNORED = new Set(['TS7011', 'TS7018']);

/** `file(line,column): error TSnnnn: message`, as `tsc --pretty false` prints it. */
const IN_FILE = /^(.+?)\(\d+,\d+\): error (TS\d+): /;
/** An error with no file: the project itself couldn't be checked. */
const GLOBAL = /^error TS\d+: /;

export function parseDiagnostics(output) {
  const byFile = new Map();
  const global = [];
  for (const line of output.split(/\r?\n/)) {
    if (GLOBAL.test(line)) global.push(line);
    const match = IN_FILE.exec(line);
    if (!match) continue;
    const file = match[1].replace(/\\/g, '/');
    byFile.set(file, [...(byFile.get(file) ?? []), line]);
  }
  return { byFile, global };
}

/** The errors that count, without the files left with none. */
export function counted(byFile) {
  return new Map([...byFile]
    .map(([file, lines]) => [file, lines.filter((line) => !IGNORED.has(IN_FILE.exec(line)[2]))])
    .filter(([, lines]) => lines.length > 0));
}

export function countsOf(byFile) {
  return Object.fromEntries([...byFile].map(([file, lines]) => [file, lines.length]).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Files with more errors than allowed, and files with fewer than the baseline holds. */
export function compare(counts, baseline) {
  const allowed = (file) => (Object.hasOwn(baseline, file) ? baseline[file] : 0);
  const raised = Object.keys(counts).filter((file) => counts[file] > allowed(file))
    .map((file) => ({ file, now: counts[file], was: allowed(file) }));
  const lowered = Object.keys(baseline).filter((file) => (counts[file] ?? 0) < baseline[file])
    .map((file) => ({ file, now: counts[file] ?? 0, was: baseline[file] }));
  return { raised, lowered };
}

/** One entry per line, sorted, so two changes to the baseline merge line by line. */
export function formatBaseline(counts) {
  return `${JSON.stringify(counts, null, 2)}\n`;
}

const sum = (counts) => Object.values(counts).reduce((total, n) => total + n, 0);

const USAGE = 'usage: tsc-baseline.mjs <tsconfig> <baseline.json> [--update] [--tsbuildinfo <file>]';

export function parseCliArgs(argv) {
  const positional = [];
  let update = false;
  let tsBuildInfoFile;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--update') {
      update = true;
    } else if (arg === '--tsbuildinfo') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(USAGE);
      if (tsBuildInfoFile !== undefined) throw new Error(USAGE);
      tsBuildInfoFile = value;
      i += 1;
    } else if (arg.startsWith('--tsbuildinfo=')) {
      const value = arg.slice('--tsbuildinfo='.length);
      if (!value || tsBuildInfoFile !== undefined) throw new Error(USAGE);
      tsBuildInfoFile = value;
    } else if (arg.startsWith('--')) {
      throw new Error(USAGE);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 2) throw new Error(USAGE);
  const [project, baselinePath] = positional;
  return { project, baselinePath, update, tsBuildInfoFile };
}

export function buildTscArgs(project, cwd, { tsBuildInfoFile } = {}) {
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const args = [`--max-old-space-size=${HEAP_MB}`, tsc, '--noEmit', '-p', project, '--pretty', 'false'];
  if (tsBuildInfoFile) {
    args.push('--incremental', '--tsBuildInfoFile', path.resolve(cwd, tsBuildInfoFile));
  }
  return args;
}

export function runTsc(project, cwd, options = {}) {
  if (options.tsBuildInfoFile) {
    mkdirSync(path.dirname(path.resolve(cwd, options.tsBuildInfoFile)), { recursive: true });
  }
  const result = spawnSync(process.execPath, buildTscArgs(project, cwd, options), {
    cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** Returns the process exit code. */
export function checkBaseline({ project, baselinePath, update = false, tsBuildInfoFile, cwd = process.cwd(), tsc = runTsc, log = console.log }) {
  const { status, output } = tsc(project, cwd, { tsBuildInfoFile });
  const { byFile: reported, global } = parseDiagnostics(output);
  // A crashed or killed tsc prints part of its errors or none, which would read as progress.
  const finished = status === 0 || ((status === 1 || status === 2) && reported.size > 0);
  if (!finished || global.length > 0) {
    log(`tsc -p ${project} didn't complete a check (exit ${status}):\n${output.slice(-4000)}`);
    return 1;
  }

  const file = path.resolve(cwd, baselinePath);
  if (!existsSync(file) && !update) {
    log(`${baselinePath} doesn't exist. Create it with --update.`);
    return 1;
  }
  const byFile = counted(reported);
  const counts = countsOf(byFile);
  // The first --update records what is there.
  const baseline = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : counts;
  const { raised, lowered } = compare(counts, baseline);

  if (raised.length > 0) {
    for (const { file: name, now, was } of raised) {
      log(`\n${name}: ${now} type errors, ${was} allowed`);
      // All of them: only counts are kept, so any one of these may be the new one.
      for (const line of byFile.get(name)) log(`  ${line}`);
    }
    log(`\n${raised.length} file(s) have more type errors than ${baselinePath} allows. ${update
      ? 'The baseline only shrinks, so it was not changed.'
      : `Fix the new errors (tsc -p ${project} also lists ${[...IGNORED].join(' and ')}, which aren't counted). If you renamed a file, move its entry by hand.`}`);
    return 1;
  }

  const total = `${sum(counts)} errors in ${Object.keys(counts).length} files`;
  if (update) {
    writeFileSync(file, formatBaseline(counts));
    log(`Wrote ${baselinePath}: ${total}.`);
    return 0;
  }
  log(`No new type errors (${total}, all in the baseline).`);
  if (lowered.length > 0) {
    log(`${lowered.length} file(s) now have fewer errors than the baseline. Lock that in:\n  node scripts/ci/tsc-baseline.mjs ${project} ${baselinePath} --update`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = checkBaseline(parseCliArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
