/**
 * Experimental voice can't reach anything that answers an approval.
 *
 * - The import graph of src/main/services/voice: every module it imports is on
 *   a reviewed list, none matches the forbidden pattern, and only
 *   dispatcher-port.ts touches the chat runtime or the Dispatcher.
 * - No voice file names a method that answers a permission, a question, a
 *   grant or a held message.
 * - The ESLint block for the voice folder, through the real flat config,
 *   turns each of those into an error.
 *
 * The files are read by ESLint's own parser (lintFiles), not by this test.
 */
import * as path from 'node:path';
import { ESLint, type Rule } from 'eslint';
import { describe, expect, it } from 'vitest';
import { VOICE_FORBIDDEN_CALLS, VOICE_FORBIDDEN_IMPORT_REGEX } from '../eslint-rules/voice-approval-boundary.mjs';

const root = path.resolve(__dirname, '..');
const VOICE_DIR = 'src/main/services/voice';
/** The phone voice broker drives voice from Annex; it is held to every rule the voice folder is. */
const BROKER = 'src/main/services/annex-voice-broker.ts';
const forbiddenImport = new RegExp(VOICE_FORBIDDEN_IMPORT_REGEX);
const forbiddenName = new RegExp(`^(${VOICE_FORBIDDEN_CALLS.join('|')}|RESPOND_PERMISSION|ANSWER_QUESTION|RESOLVE_PENDING_PERMISSION)$`);

/** Modules outside the voice folder that voice code may import. Adding one is a reviewed change. */
const ALLOWED_APP_IMPORTS = new Set([
  'src/shared/chat',
  'src/shared/voice',
  // The phone broker's wire contract (types, limits and fixed refusals).
  'src/shared/voice-broker',
  // The host call log's interface: the broker hands it turns and asks for the one cleanup. Types only.
  'src/shared/voice-call-log',
  'src/main/services/log-service',
  'src/main/services/experimental-settings',
  'src/main/util/shell',
  'src/main/telemetry/diag-redaction',
  // The JSON file store under userData, for the day's voice usage counts and the disclosure answer (caps.ts, disclosure.ts).
  'src/main/services/settings-store',
  // The Dispatcher, reached only through dispatcher-port.ts (checked below).
  'src/main/services/agent-runtime',
  'src/main/services/agent-runtime/chat-event-bus',
  'src/main/services/dispatcher/dispatcher-service',
  'src/main/services/agent-runtime/checkpoint-tracker',
  'src/main/services/person-waiting',
  // callLogPage only: the memory page a call's log is kept on, named in the transcript header.
  'src/main/services/dispatcher/dispatcher-memory-calls',
]);
const PORT_ONLY = new Set([
  'src/main/services/dispatcher/dispatcher-memory-calls',
  'src/main/services/agent-runtime/checkpoint-tracker',
  'src/main/services/person-waiting',
  'src/main/services/agent-runtime',
  'src/main/services/agent-runtime/chat-event-bus',
  'src/main/services/dispatcher/dispatcher-service',
]);
const ALLOWED_PACKAGES = new Set(['fs', 'os', 'path', 'util', 'crypto', 'ws']);

/** Modules with a narrower boundary than voice as a whole. */
const MODULE_BOUNDARIES: Record<string, { imports: string[]; forbiddenNames: string[] }> = {
  [`${VOICE_DIR}/voice-end-call.ts`]: {
    imports: ['./backend'],
    forbiddenNames: ['sendVoiceMessage', 'addVoiceNote', 'getAgentRuntime'],
  },
};

/** Reports every module specifier: import, import type, export … from, import(), require(). */
const importsRule: Rule.RuleModule = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const report = (node: Rule.Node, source: unknown) => {
      context.report({ node, message: typeof source === 'string' ? `import:${source}` : 'import:<dynamic>' });
    };
    return {
      ImportDeclaration: (node) => report(node, node.source.value),
      ExportNamedDeclaration: (node) => { if (node.source) report(node, node.source.value); },
      ExportAllDeclaration: (node) => report(node, node.source.value),
      ImportExpression: (node) => report(node, node.source.type === 'Literal' ? node.source.value : undefined),
      CallExpression: (node) => {
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
          const arg = node.arguments[0];
          report(node, arg?.type === 'Literal' ? arg.value : undefined);
        }
      },
    };
  },
};

/** Reports every identifier or string that names an answering method. */
const namesRule: Rule.RuleModule = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const file = path.relative(root, context.filename).split(path.sep).join('/');
    const forbidden = (name: string) => forbiddenName.test(name) || !!MODULE_BOUNDARIES[file]?.forbiddenNames.includes(name);
    return {
      Identifier: (node) => {
        if (forbidden(node.name)) context.report({ node, message: `name:${node.name}` });
        if (node.name === 'require') context.report({ node, message: 'name:require' });
      },
      Literal: (node) => { if (typeof node.value === 'string' && forbidden(node.value)) context.report({ node, message: `name:${node.value}` }); },
      TemplateElement: (node) => { if (forbidden(node.value.cooked ?? '')) context.report({ node, message: `name:${node.value.cooked}` }); },
    };
  },
};

/** Reports what a module exports: each name, and any re-export from another module. */
const exportsRule: Rule.RuleModule = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const report = (node: Rule.Node, text: string) => context.report({ node, message: text });
    return {
      ExportNamedDeclaration: (node) => {
        if (node.source) report(node, `reexport:${String(node.source.value)}`);
        const decl = node.declaration;
        if (decl && 'id' in decl && decl.id && decl.id.type === 'Identifier') report(node, `export:${decl.id.name}`);
        if (decl?.type === 'VariableDeclaration') for (const d of decl.declarations) if (d.id.type === 'Identifier') report(node, `export:${d.id.name}`);
        for (const spec of node.specifiers) report(node, `export:${spec.exported.type === 'Identifier' ? spec.exported.name : String(spec.exported.value)}`);
      },
      ExportAllDeclaration: (node) => report(node, `reexport:${String(node.source.value)}`),
      ExportDefaultDeclaration: (node) => report(node, 'export:default'),
    };
  },
};

/** What the port and the waiting count may export. Anything more is a new way into the Dispatcher. */
const ALLOWED_EXPORTS: Record<string, string[]> = {
  [`${VOICE_DIR}/dispatcher-port.ts`]: ['DispatcherRole', 'PersonWaiting', 'VoiceSendOutcome', 'VoiceCallRef', 'VoiceDispatcherPort', 'createDispatcherPort'],
  'src/main/services/person-waiting.ts': ['PersonWaitingCount', 'personWaitingCount'],
  // Start, renegotiate, hang up and the ends: no export answers anything.
  [BROKER]: [
    'AnnexVoiceBroker', 'AnnexVoiceBrokerDeps', 'VOICE_BROKER_LIMITS', 'VoiceBrokerLimits',
    'brokerInstructions', 'createAnnexVoiceBroker', 'isBrokerOfferSdp',
  ],
};

/** Every member of the broker's API, the whole surface the Annex server wires. */
const BROKER_MEMBERS = [
  'availability', 'dispose', 'hangUp', 'heartbeat', 'liveSessionIds', 'onDeviceRevoked', 'onSuspend', 'recheck', 'renegotiate', 'start', 'summary', 'transcript',
];

/** Every member the port interface declares. The port object's keys are pinned in dispatcher-bridge.test.ts. */
const PORT_MEMBERS = ['addVoiceNote', 'available', 'displayName', 'onDispatcherEvent', 'personality', 'sendVoiceMessage', 'turnCarries', 'turnIsNews', 'waitingOnPerson'];

const portMembersRule: Rule.RuleModule = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    return {
      'TSInterfaceDeclaration[id.name=/^(VoiceDispatcherPort|AnnexVoiceBroker)$/] > TSInterfaceBody > *': (node: Rule.Node) => {
        const member = node as unknown as { type: string; key?: { type: string; name?: string }; computed?: boolean };
        const name = member.key?.type === 'Identifier' && !member.computed ? member.key.name : `<${member.type}>`;
        context.report({ node, message: `member:${name}` });
      },
    };
  },
};

const exportsScan = new ESLint({
  cwd: root,
  overrideConfigFile: path.join(root, 'eslint.config.mjs'),
  overrideConfig: [{
    files: Object.keys(ALLOWED_EXPORTS),
    plugins: { 'voice-exports': { rules: { exports: exportsRule, members: portMembersRule } } },
    rules: { 'voice-exports/exports': 'warn', 'voice-exports/members': 'warn' },
  }],
});

const graph = new ESLint({
  cwd: root,
  overrideConfigFile: path.join(root, 'eslint.config.mjs'),
  overrideConfig: [{
    files: [`${VOICE_DIR}/**/*.ts`, BROKER],
    plugins: { 'voice-graph': { rules: { imports: importsRule, names: namesRule } } },
    rules: { 'voice-graph/imports': 'warn', 'voice-graph/names': 'warn' },
  }],
});
const real = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs') });

async function voiceSources() {
  const results = await graph.lintFiles([path.join(root, VOICE_DIR), path.join(root, BROKER)]);
  return results
    .map((r) => ({ ...r, file: path.relative(root, r.filePath).split(path.sep).join('/') }))
    .filter((r) => !/\.test\.ts$/.test(r.file));
}

function resolveImport(file: string, specifier: string): string {
  if (!specifier.startsWith('.')) return specifier;
  return path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
}

describe('voice import graph', () => {
  it('finds the voice sources', async () => {
    const files = (await voiceSources()).map((r) => r.file);
    expect(files).toEqual(expect.arrayContaining([
      `${VOICE_DIR}/dispatcher-bridge.ts`, `${VOICE_DIR}/dispatcher-port.ts`, `${VOICE_DIR}/live-session.ts`, `${VOICE_DIR}/voice-credentials.ts`, BROKER,
      ...Object.keys(MODULE_BOUNDARIES),
    ]));
  });

  it.each(Object.entries(MODULE_BOUNDARIES))('keeps %s on only its reviewed imports, with no forbidden methods', async (file, boundary) => {
    const result = (await voiceSources()).find((r) => r.file === file);
    expect(result, file).toBeDefined();
    expect(result!.fatalErrorCount, file).toBe(0);
    const imports = result!.messages.filter((m) => m.ruleId === 'voice-graph/imports').map((m) => m.message.slice('import:'.length));
    expect(imports.sort(), file).toEqual([...boundary.imports].sort());
    expect(result!.messages.filter((m) => m.ruleId === 'voice-graph/names'), file).toEqual([]);
  });

  it.each(
    Object.entries(MODULE_BOUNDARIES).flatMap(([file, boundary]) => boundary.forbiddenNames.map((name) => [file, name] as const)),
  )('detects %s naming %s', async (file, name) => {
    const [result] = await graph.lintText(`export const forbidden = port.${name};`, { filePath: path.join(root, file) });
    expect(result.fatalErrorCount).toBe(0);
    expect(result.messages.filter((m) => m.ruleId === 'voice-graph/names').map((m) => m.message)).toContain(`name:${name}`);
  });

  it('imports only reviewed modules, none on an approval path, and only the port reaches the Dispatcher', async () => {
    const problems: string[] = [];
    for (const result of await voiceSources()) {
      expect(result.fatalErrorCount, result.file).toBe(0);
      for (const message of result.messages.filter((m) => m.ruleId === 'voice-graph/imports')) {
        const specifier = message.message.slice('import:'.length);
        const where = `${result.file}:${message.line} ${specifier}`;
        if (specifier === '<dynamic>') { problems.push(`${where}: computed import`); continue; }
        if (forbiddenImport.test(specifier)) problems.push(`${where}: forbidden pattern`);
        const target = resolveImport(result.file, specifier);
        if (!specifier.startsWith('.')) {
          if (!ALLOWED_PACKAGES.has(specifier.replace(/^node:/, ''))) problems.push(`${where}: package not on the list`);
          continue;
        }
        if (forbiddenImport.test(target)) problems.push(`${where}: forbidden pattern`);
        if (target.startsWith(`${VOICE_DIR}/`)) continue;
        if (!ALLOWED_APP_IMPORTS.has(target)) problems.push(`${where}: not on the reviewed list`);
        if (PORT_ONLY.has(target) && result.file !== `${VOICE_DIR}/dispatcher-port.ts`) problems.push(`${where}: only dispatcher-port.ts may reach the Dispatcher`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('keeps the bridge and the session service on the VoiceBackend interface: neither imports a backend', async () => {
    // A backend's own modules, by name: live-* (GPT-Live's protocol, session and redaction) and *-backend
    // (an adapter). backend.ts is the interface and voice-backends.ts the one place a backend is picked.
    const isBackendModule = (target: string): boolean => {
      if (!target.startsWith(`${VOICE_DIR}/`)) return false;
      const name = target.slice(VOICE_DIR.length + 1).replace(/\.ts$/, '');
      if (name === 'backend' || name === 'voice-backends') return false;
      return name.startsWith('live-') || name.endsWith('-backend');
    };
    expect(['live-session', 'live-protocol', 'live-redaction', 'live-anything-new', 'gpt-live-backend', 'other-family-backend']
      .every((m) => isBackendModule(`${VOICE_DIR}/${m}`))).toBe(true);
    expect(['backend', 'voice-backends', 'dispatcher-port', 'usage'].some((m) => isBackendModule(`${VOICE_DIR}/${m}`))).toBe(false);
    const seam = new Map<string, string[]>([
      [`${VOICE_DIR}/dispatcher-bridge.ts`, []],
      [`${VOICE_DIR}/voice-session-service.ts`, []],
      [BROKER, []],
    ]);
    for (const result of await voiceSources()) {
      const imports = seam.get(result.file);
      if (!imports) continue;
      for (const message of result.messages.filter((m) => m.ruleId === 'voice-graph/imports')) {
        imports.push(resolveImport(result.file, message.message.slice('import:'.length)));
      }
    }
    for (const [file, imports] of seam) {
      expect(imports.length, file).toBeGreaterThan(0);
      expect(imports.filter(isBackendModule), file).toEqual([]);
      // A computed specifier could name any backend module at run time.
      expect(imports.filter((target) => target === '<dynamic>'), `${file}: non-literal dynamic import`).toEqual([]);
    }
    expect(seam.get(`${VOICE_DIR}/dispatcher-bridge.ts`)).toContain(`${VOICE_DIR}/backend`);
    expect(seam.get(`${VOICE_DIR}/voice-session-service.ts`)).toEqual(expect.arrayContaining([`${VOICE_DIR}/backend`, `${VOICE_DIR}/voice-backends`]));
    expect(seam.get(BROKER)).toEqual(expect.arrayContaining([`${VOICE_DIR}/backend`, `${VOICE_DIR}/voice-backends`, `${VOICE_DIR}/dispatcher-port`]));
  });

  it.each(['dispatcher-bridge.ts', 'voice-session-service.ts'])('sees a non-literal dynamic import in %s, so the seam check would fail on one', async (file) => {
    const source = "const which = ['gpt', 'live', 'backend'].join('-');\nexport const load = () => import(`./${which}`);\nexport const load2 = () => import('./live-' + which);\n";
    const [result] = await graph.lintText(source, { filePath: path.join(root, VOICE_DIR, file) });
    const imports = result.messages.filter((m) => m.ruleId === 'voice-graph/imports').map((m) => m.message);
    expect(imports).toEqual(['import:<dynamic>', 'import:<dynamic>']);
  });

  it('names no method that answers a permission, question, grant or held message', async () => {
    const found = (await voiceSources()).flatMap((r) => r.messages
      .filter((m) => m.ruleId === 'voice-graph/names')
      .map((m) => `${r.file}:${m.line} ${m.message}`));
    expect(found).toEqual([]);
  });

  it('passes the real lint config with no boundary error', async () => {
    const results = await real.lintFiles([path.join(root, VOICE_DIR), path.join(root, BROKER)]);
    const errors = results.flatMap((r) => r.messages.filter((m) => m.severity === 2).map((m) => `${path.relative(root, r.filePath)}:${m.line} ${m.ruleId} ${m.message}`));
    expect(errors).toEqual([]);
  });
});

describe('the port and the waiting count export only what voice needs', () => {
  it.each(Object.entries(ALLOWED_EXPORTS))('%s', async (file, allowed) => {
    const [result] = await exportsScan.lintFiles([path.join(root, file)]);
    expect(result.fatalErrorCount).toBe(0);
    const found = result.messages.filter((m) => m.ruleId === 'voice-exports/exports').map((m) => m.message).sort();
    expect(found).toEqual(allowed.map((name) => `export:${name}`).sort());
  });

  it('the port interface declares only the reviewed members', async () => {
    const [result] = await exportsScan.lintFiles([path.join(root, `${VOICE_DIR}/dispatcher-port.ts`)]);
    const members = result.messages.filter((m) => m.ruleId === 'voice-exports/members').map((m) => m.message.slice('member:'.length)).sort();
    expect(members).toEqual(PORT_MEMBERS);
  });

  it('the phone broker exposes only start, renegotiate, hang-up, after-call reads, a heartbeat and ending calls: none answers anything', async () => {
    const [result] = await exportsScan.lintFiles([path.join(root, BROKER)]);
    expect(result.fatalErrorCount).toBe(0);
    const members = result.messages.filter((m) => m.ruleId === 'voice-exports/members').map((m) => m.message.slice('member:'.length)).sort();
    expect(members).toEqual(BROKER_MEMBERS);
    expect(members.filter((m) => forbiddenName.test(m) || /answer|approv|grant|permission|respond|resolve/i.test(m))).toEqual([]);
  });
});

describe('the voice ESLint block, through the real flat config', () => {
  const probe = `${VOICE_DIR}/__boundary_probe.ts`;
  async function lint(code: string, file = probe) {
    const [result] = await real.lintText(code, { filePath: path.join(root, file) });
    expect(result.fatalErrorCount).toBe(0);
    return result.messages.filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  }

  it.each([
    "import { answerGrantRequest } from '../grant-request-answers';",
    "import { answerRemoteGrantRequest } from '../annex-client';",
    "import { x } from '../mobile-grant-requests';",
    "import { x } from '../clubhouse-mcp/ask-first';",
    "import { x } from '../dispatcher-lead-approvals';",
    "import { x } from '../agent-runtime/permission-store';",
    "import { x } from '../../ipc/chat-handlers';",
    "import { x } from '../../ipc/agent-handlers';",
    "import { ipcMain } from 'electron';",
    "export { x } from '../held-message-store';",
    "import { x } from '../mobile-control';",
    "import { x } from '../../../shared/annex-app-parity';",
  ])('rejects %s', async (code) => {
    const messages = await lint(`${code}\nexport const y = 1;`);
    expect(messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
  });

  it.each([
    'export function f(rt: { respondPermission(a: string): void }) { rt.respondPermission("a"); }',
    'export function f(rt: Record<string, () => void>) { rt["answerQuestion"](); }',
    'export function f({ answerQuestion }: { answerQuestion(): void }) { answerQuestion(); }',
    'declare const answerGrantRequest: () => void; export const f = () => answerGrantRequest();',
    'declare const IPC: { CHAT: Record<string, string> }; export const c = IPC.CHAT.RESPOND_PERMISSION;',
    'export function f(s: { setLevel(l: string): void }) { s.setLevel("auto"); }',
    'export function f(rt: Record<string, () => void>) { rt[`respondPermission`](); }',
    "export const load = () => require('../grant-request-answers');",
    'declare const m: { require: (s: string) => unknown }; export const load = () => m.require("x");',
    'export function f(rt: Record<string, () => void>, name: string) { rt[name](); }',
    'export function f(rt: Record<string, () => void>, a: string) { rt[`${a}Question`](); }',
    'export function f(rt: Record<string, () => void>) { rt["answer" + "Question"](); }',
    'export const f = () => globalThis.process;',
    'export const f = () => global.process;',
  ])('rejects %s', async (code) => {
    const messages = await lint(code);
    expect(messages.some((m) => m.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it.each([
    "import { answerGrantRequest } from './grant-request-answers';\nexport const f = () => answerGrantRequest;",
    "import { x } from './annex-server';\nexport const y = x;",
    "import { x } from './clubhouse-mcp/ask-first';\nexport const y = x;",
    'export function f(rt: { respondPermission(a: string): void }) { rt.respondPermission("a"); }',
    'export function f(rt: Record<string, () => void>, name: string) { rt[name](); }',
  ])('holds the phone broker to the same block: rejects %s', async (code) => {
    const messages = await lint(code, BROKER);
    expect(messages.length).toBeGreaterThan(0);
  });

  it('allows the voice port and ordinary code', async () => {
    const messages = await lint("import { getAgentRuntime } from '../agent-runtime';\nexport const send = (id: string) => getAgentRuntime(id);");
    expect(messages).toEqual([]);
  });

  it('does not apply outside the voice folder', async () => {
    const messages = await lint("import { answerGrantRequest } from '../grant-request-answers';\nexport const f = () => answerGrantRequest;", 'src/main/services/__boundary_probe.ts');
    expect(messages.filter((m) => /Voice/.test(m.message))).toEqual([]);
  });
});
