// Node 24: node --experimental-vm-modules scripts/profile-main-imports.mjs
// Pass an optional file regex to list matching modules and inbound imports.
// No dependencies. Compile the local static ES import graph without
// linking or running app code. Excludes npm, require(), and import() (even if
// called during startup). This measures source exposure, not Electron RSS.
import { readFileSync, statSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join } from 'node:path/posix';
import { SourceTextModule } from 'node:vm';

const modules = new Map();
function visit(file) {
  if (modules.has(file)) return;
  const raw = readFileSync(file, 'utf8');
  const js = file.endsWith('.ts') ? stripTypeScriptTypes(raw, { mode: 'transform' }) : raw;
  const compiled = new SourceTextModule(js, { identifier: file });
  const edges = [];
  modules.set(file, { edges, bytes: Buffer.byteLength(js), cache: compiled.createCachedData().length });
  for (const id of compiled.dependencySpecifiers) {
    if (!id.startsWith('.')) continue;
    const base = join(dirname(file), id);
    const target = ['.ts', '.js', '/index.ts', '/index.js', ''].map(suffix => base + suffix)
      .find(name => statSync(name, { throwIfNoEntry: false })?.isFile());
    if (!target) throw new Error(file + ' cannot resolve ' + id);
    if (!/\.([jt]s)$/.test(target)) continue;
    edges.push(target);
    visit(target);
  }
}
visit('src/main/index.ts');
const areas = {
  all: /./,
  voice: /\/voice[/-]|\/annex-voice/,
  voiceServices: /\/main\/services\/voice\//,
  scribe: /\/scribe[/-]/,
  group: /\/group-project[/-]/,
  client: /\/annex-client[./-]/,
  mcp: /\/clubhouse-mcp\/tools\//,
  chat: /\/chat\//,
};
for (const [label, pattern] of Object.entries(areas)) {
  const files = [...modules.keys()].filter(file => pattern.test(file));
  const sum = key => files.reduce((n, file) => n + modules.get(file)[key], 0);
  console.log(label, files.length, 'modules', sum('bytes'), 'JS bytes', sum('cache'), 'V8 cache bytes');
}
if (process.argv[2] === '--check-voice') {
  for (const file of modules.keys()) {
    if (/\/(voice-backends|voice-control-settings|voice-session-service|annex-voice-host|annex-voice-remote|group-call-service|azure-voice-live-backend|live-session)\.ts$/.test(file)) {
      throw new Error('Eager voice implementation: ' + file);
    }
  }
} else if (process.argv[2]) {
  const filter = new RegExp(process.argv[2]);
  for (const [file, { edges, bytes }] of modules) {
    if (filter.test(file)) console.log(file, bytes);
    for (const dep of edges) if (filter.test(dep) && !filter.test(file)) console.log(file, '->', dep);
  }
}
