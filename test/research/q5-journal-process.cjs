// Real process exits in synthetic private storage. Forced truncation is explicit,
// not a hardware/power-loss simulation. Frozen71 original is retained separately.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const [home, fault, profile] = process.argv.slice(2);
const faults = ['beforeAppend', 'partial-tail', 'afterAppendBeforeSync', 'afterSync', 'beforeFinalBookkeeping', 'afterPages', 'beforeManifest', 'afterManifest', 'recovery-before-second'];
if (!home || !path.isAbsolute(home) || !faults.includes(fault) || !['legacy', 'sparse'].includes(profile)) throw new Error('Explicit synthetic home, known cut and profile required');
require.extensions['.ts'] = (module, filename) => {
  const source = fs.readFileSync(filename, 'utf8');
  module._compile(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, filename);
};
const { NoticeJournalOwner } = require(path.resolve('src/main/services/group-project-notice-ledger/journal.ts'));
const recipient = { groupId: 'synthetic-group', host: null, agentId: 'synthetic-agent', generation: 'synthetic-generation' };
let enabled = fault === 'recovery-before-second'; let appends = 0;
function exit(point) { fs.writeSync(1, JSON.stringify({ profile, fault, point, exit: 77 }) + '\n'); process.exit(77); }
(async () => {
  const journal = await (profile === 'legacy' ? NoticeJournalOwner.openLegacy : NoticeJournalOwner.openSparse)({
    directory: home, recipient, installationId: '11111111-2222-3333-4444-555555555555', testFailure: async (point) => {
      if (!enabled) return;
      if (fault === 'recovery-before-second') { if (point === 'beforeAppend' && ++appends === 2) exit(point); return; }
      if (fault === 'partial-tail' && point === 'afterAppendBeforeSync') {
        const names = fs.readdirSync(home).filter((n) => /^journal-\d+\.log$/.test(n)).sort();
        const location = path.join(home, names[names.length - 1]);
        fs.truncateSync(location, fs.statSync(location).size - 10); exit(point);
      }
      if (point === fault) exit(point);
    },
  });
  if (fault === 'recovery-before-second') throw new Error('Second recovery cut was not reached');
  await journal.append({ kind: 'initialize', recipient, baseline: 0 });
  await journal.append({ kind: 'scan', through: 1, eligible: [{ seq: 1, postId: 'synthetic-1' }] });
  if (['afterPages', 'beforeManifest', 'afterManifest'].includes(fault)) {
    await journal.append({ kind: 'intent', attemptId: 'attempt-1', posts: [{ seq: 1, postId: 'synthetic-1' }], startedAt: 1 });
    await journal.append({ kind: 'settle', attemptId: 'attempt-1', outcome: 'uncertain' });
    enabled = true; await journal.checkpoint();
  } else {
    enabled = true;
    await journal.append({ kind: 'intent', attemptId: 'attempt-1', posts: [{ seq: 1, postId: 'synthetic-1' }], startedAt: 1 });
  }
  throw new Error('Requested process cut was not reached');
})().catch((error) => { console.error(error); process.exitCode = 1; });
