/**
 * Experimental voice can't reach anything that answers an approval, with ONE
 * reviewed exception: voice approvals on a live call. The consent arbiter
 * (voice/consent-arbiter.ts), fed only by the person's microphone transcript,
 * may import voice-approval-gate.ts, which allows exactly the bound CLI tool
 * permission once. No other voice file may import or name the gate.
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
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ESLint, type Rule } from 'eslint';
import { describe, expect, it } from 'vitest';
import {
  VOICE_CONSENT_ARBITER, VOICE_CONSENT_GATE_SPECIFIER, VOICE_FORBIDDEN_CALLS, VOICE_FORBIDDEN_IMPORT_REGEX,
} from '../eslint-rules/voice-approval-boundary.mjs';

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
  // Group calls (#5189): the flag name, limits and the renderer's snapshot shapes. Constants and types only.
  'src/shared/voice-group',
  // The phone broker's wire contract (types, limits and fixed refusals).
  'src/shared/voice-broker',
  // Group calls' remote legs (#5189): the paired-call caller's result and event types. Types only.
  'src/shared/voice-remote',
  // The host call log's interface: the broker hands it turns and asks for the one cleanup. Types only.
  'src/shared/voice-call-log',
  // Voice left Experimental for v1.0 (on unless saved false): one pure function over the saved flags.
  'src/shared/graduated-flags',
  'src/main/services/log-service',
  'src/main/services/experimental-settings',
  'src/main/util/shell',
  'src/main/util/azure-cli-token',
  'src/main/telemetry/diag-redaction',
  // The JSON file store under userData, for the day's voice usage counts and the disclosure answer (caps.ts, disclosure.ts).
  'src/main/services/settings-store',
  // The Dispatcher, reached only through dispatcher-port.ts (checked below).
  // Message delivery and stopping errors only; neither answers a pending approval.
  'src/main/services/deliver-to-agent',
  'src/main/services/agent-runtime/agent-stopping',
  'src/main/services/agent-runtime',
  'src/main/services/agent-runtime/chat-event-bus',
  'src/main/services/dispatcher/dispatcher-channel',
  'src/main/services/dispatcher/dispatcher-service',
  'src/main/services/agent-runtime/checkpoint-tracker',
  'src/main/services/person-waiting',
  // Read-only lines and card ids for what waits on the person (#5206, #5207).
  'src/main/services/person-asks',
  // callLogPage only: the memory page a call's log is kept on, named in the transcript header.
  'src/main/services/dispatcher/dispatcher-memory-calls',
]);
const PORT_ONLY = new Set([
  'src/main/services/dispatcher/dispatcher-channel',
  'src/main/services/dispatcher/dispatcher-memory-calls',
  'src/main/services/agent-runtime/checkpoint-tracker',
  'src/main/services/person-waiting',
  'src/main/services/person-asks',
  // Message delivery and stopping errors only; neither answers a pending approval.
  'src/main/services/deliver-to-agent',
  'src/main/services/agent-runtime/agent-stopping',
  'src/main/services/agent-runtime',
  'src/main/services/agent-runtime/chat-event-bus',
  'src/main/services/dispatcher/dispatcher-service',
]);
/** The one way voice can allow anything, and the one file that may take it. */
const CONSENT_GATE = 'src/main/services/voice-approval-gate';
/** Names only the arbiter may use: the gate's answer and its call handle. */
const GATE_NAMES = /^(approveByVoice|openVoiceApprovalCall|listVoiceApprovals|onVoiceApprovalsChanged|VoiceApprovalCall)$/;
const ALLOWED_PACKAGES = new Set(['fs', 'os', 'path', 'util', 'crypto', 'ws']);

/** Modules with a narrower boundary than voice as a whole. */
const MODULE_BOUNDARIES: Record<string, { imports: string[]; forbiddenNames: string[] }> = {
  // Starting background has no session/events/consent access, and the arbiter
  // cannot import the block: it continues to read microphone events alone.
  [`${VOICE_DIR}/voice-call-context.ts`]: {
    imports: ['crypto', './dispatcher-port', './voice-call-log'],
    forbiddenNames: ['ConsentArbiter', 'onEvent', 'addVoiceNote'],
  },
  // A paired call's spoken notices: words from the port, and no ears or answers.
  [`${VOICE_DIR}/tap-notices.ts`]: {
    imports: ['./backend', './dispatcher-port'],
    forbiddenNames: ['sendVoiceMessage', 'addVoiceNote', 'onEvent', 'classifyConsent'],
  },
  [VOICE_CONSENT_ARBITER]: {
    imports: ['../log-service', './backend', '../voice-approval-gate'],
    forbiddenNames: ['writeVoiceCallContext', 'requestVoiceCallContext', 'voiceContextBlock'],
  },
  [`${VOICE_DIR}/voice-end-call.ts`]: {
    // '../log-service': constant outcome/reason metadata only, never transcript words.
    // './voice-delegation': re-exports END_CALL_INSTRUCTION, text only (#5375); it imports nothing
    // (scanned in azure-voice-backend-boundary.test.ts).
    imports: ['../log-service', './backend', './voice-delegation'],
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

/** Reports only the imports that load a module at run time: `import type` and type-only specifiers are left out. */
const runtimeImportsRule: Rule.RuleModule = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const report = (node: Rule.Node, source: unknown) => {
      context.report({ node, message: typeof source === 'string' ? `runtime:${source}` : 'runtime:<dynamic>' });
    };
    const typeOnly = (node: { importKind?: string; exportKind?: string; specifiers?: Array<{ importKind?: string; exportKind?: string }> }) =>
      node.importKind === 'type' || node.exportKind === 'type'
      || (!!node.specifiers && node.specifiers.length > 0 && node.specifiers.every((sp) => sp.importKind === 'type' || sp.exportKind === 'type'));
    return {
      ImportDeclaration: (node) => { if (!typeOnly(node as never)) report(node, node.source.value); },
      ExportNamedDeclaration: (node) => { if (node.source && !typeOnly(node as never)) report(node, node.source.value); },
      ExportAllDeclaration: (node) => { if (!typeOnly(node as never)) report(node, node.source.value); },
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
        if (GATE_NAMES.test(node.name)) context.report({ node, message: `gate:${node.name}` });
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
  // The gate: what voice approvals can do. Anything more is a new way to allow something.
  'src/main/services/voice-approval-gate.ts': [
    'VoiceApprovalItem', 'VoiceApprovalBinding', 'VoiceApprovalEvidence', 'VoiceApprovalOutcome',
    'VoiceApprovalKind', 'VoiceApprovalShape', 'voiceApprovalKind', 'voiceIneligibility', 'voiceApprovalFingerprint', 'voiceApprovalQuestion', 'VoiceApprovalCall', 'openVoiceApprovalCall',
    'listVoiceApprovals', 'voiceCanApprove', 'onVoiceApprovalsChanged', 'voiceApprovalCode', 'approveByVoice', 'VoiceTapNotice', 'listVoiceTapNotices',
    '_resetVoiceApprovalCallsForTesting',
  ],
  // The arbiter: no export answers anything; its class has no public approve.
  [VOICE_CONSENT_ARBITER]: [
    'LEAVE_LINE', 'ALLOWED_LINE', 'TAP_LINE', 'REMIND_LINE', 'OUTPUT_QUIET_MS', 'LISTEN_WINDOW_MS', 'INPUT_SETTLE_MS', 'CONFIRM_GRACE_MS',
    'SPOKEN_CHARS_PER_SECOND', 'ConsentVerdict', 'PURE_NO_MAX_WORDS', 'isPureNo',
    'AFFIRMATIVE_PHRASES', 'NEGATION_OR_HEDGE', 'classifyConsent', 'ConsentGate', 'ConsentArbiterOptions', 'ConsentArbiter',
  ],
  [`${VOICE_DIR}/dispatcher-port.ts`]: ['DispatcherRole', 'PersonAsk', 'PersonWaiting', 'PersonWaitingItem', 'PersonWaitingSnapshot', 'VoiceChannelUpdate', 'VoiceSendOutcome', 'VoiceCallRef', 'VoiceDispatcherPort', 'createDispatcherPort'],
  'src/main/services/person-asks.ts': ['CLAUDE_EDIT_TOOLS', 'PersonAsk', 'SPOKEN_DETAIL_MAX', 'agentLabel', 'agentRoots', 'listPersonAsks', 'onPersonAsksChanged', 'spokenDetail'],
  'src/main/services/person-waiting.ts': ['PersonWaitingCount', 'PersonWaitingItem', 'PersonWaitingOptions', 'PersonWaitingSnapshot', 'personWaitingCount'],
  // Start, renegotiate, hang up and the ends: no export answers anything.
  [BROKER]: [
    'AnnexVoiceBroker', 'AnnexVoiceBrokerDeps', 'VOICE_BROKER_LIMITS', 'VoiceBrokerLimits',
    'brokerBridgeOptions', 'brokerInstructions', 'createAnnexVoiceBroker', 'isBrokerOfferSdp',
  ],
};

/** Every member of the broker's API, the whole surface the Annex server wires. */
const BROKER_MEMBERS = [
  // groupDelegation (#5189 ruling 6): the hosting computer's yes/no on one of this group leg's own delegations.
  // It only gates whether that delegation goes on to this computer's Dispatcher; it answers no approval and no
  // Needs-you item.
  // groupRelay (#5640 phase 3): the hosting computer hands this group leg the other Dispatcher's finished words as
  // fenced background. It answers nothing and can't approve anything.
  // groupCue (#5640 D2 hand-off, voice-group-v1 §21): the hosting computer gives this group leg the fixed
  // offer-the-floor cue as fenced session instructions. It answers nothing and can't approve anything.
  // groupHosts, groupPrepareAdd, groupAdd, groupSnapshot, groupControl (voice-group-v1 §6): the owner phone's own
  // group call (list hosts, ask to add one, add it, read it, and mute/address/end its legs). None answers an
  // approval, a permission or a Needs-you item.
  'availability', 'dispose', 'groupAdd', 'groupControl', 'groupCue', 'groupDelegation', 'groupHosts', 'groupPrepareAdd', 'groupRelay', 'groupSnapshot', 'hangUp', 'heartbeat', 'liveSessionIds', 'onDeviceRevoked', 'onSuspend', 'recheck', 'renegotiate', 'start', 'summary', 'transcript',
];

/** Every member the port interface declares. The port object's keys are pinned in dispatcher-bridge.test.ts. */
const PORT_MEMBERS = ['addVoiceNote', 'available', 'chatAgentId', 'displayName', 'listAsks', 'onAsksChanged', 'onDispatcherEvent', 'personality', 'registerVoiceCallSink', 'sendCallContextRequest', 'sendVoiceMessage', 'turnCarries', 'turnIsNews', 'waitingItems', 'waitingOnPerson'];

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
    plugins: { 'voice-graph': { rules: { imports: importsRule, names: namesRule, runtime: runtimeImportsRule } } },
    rules: { 'voice-graph/imports': 'warn', 'voice-graph/names': 'warn', 'voice-graph/runtime': 'warn' },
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
    expect(result!.messages.filter((m) => m.ruleId === 'voice-graph/names'
      && !(file === VOICE_CONSENT_ARBITER && m.message.startsWith('gate:'))), file).toEqual([]);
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
        const target = resolveImport(result.file, specifier);
        if (target === CONSENT_GATE) {
          // The one reviewed exception, from the arbiter only, by its one spelling.
          if (result.file !== VOICE_CONSENT_ARBITER || specifier !== VOICE_CONSENT_GATE_SPECIFIER) problems.push(`${where}: only the consent arbiter may import the gate`);
          continue;
        }
        if (forbiddenImport.test(specifier)) problems.push(`${where}: forbidden pattern`);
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

  it('the phone broker never loads the consent arbiter or the approval gate, directly or through any voice module', async () => {
    const edges = new Map<string, string[]>();
    for (const result of await voiceSources()) {
      edges.set(result.file.replace(/\.ts$/, ''), result.messages
        .filter((m) => m.ruleId === 'voice-graph/runtime')
        .map((m) => resolveImport(result.file, m.message.slice('runtime:'.length)).replace(/\.ts$/, '')));
    }
    const start = BROKER.replace(/\.ts$/, '');
    const seen = new Set<string>([start]);
    const queue = [start];
    while (queue.length) {
      for (const next of edges.get(queue.shift()!) ?? []) {
        if (!seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    expect(seen.has(`${VOICE_DIR}/voice-busy`)).toBe(true);
    expect(seen.has(`${VOICE_DIR}/voice-instructions`)).toBe(true);
    expect([...seen].filter((m) => /consent-arbiter|voice-approval-gate|voice-session-service/.test(m))).toEqual([]);
    expect([...seen].filter((m) => m.endsWith('<dynamic>'))).toEqual([]);
    // The desktop call does load the arbiter, so the walk would see it there.
    const desktop = edges.get(`${VOICE_DIR}/voice-session-service`) ?? [];
    expect(desktop).toContain(`${VOICE_DIR}/consent-arbiter`);
  });

  it.each(['dispatcher-bridge.ts', 'voice-session-service.ts'])('sees a non-literal dynamic import in %s, so the seam check would fail on one', async (file) => {
    const source = "const which = ['gpt', 'live', 'backend'].join('-');\nexport const load = () => import(`./${which}`);\nexport const load2 = () => import('./live-' + which);\n";
    const [result] = await graph.lintText(source, { filePath: path.join(root, VOICE_DIR, file) });
    const imports = result.messages.filter((m) => m.ruleId === 'voice-graph/imports').map((m) => m.message);
    expect(imports).toEqual(['import:<dynamic>', 'import:<dynamic>']);
  });

  it('names no method that answers a permission, question, grant or held message', async () => {
    const found = (await voiceSources()).flatMap((r) => r.messages
      .filter((m) => m.ruleId === 'voice-graph/names' && m.message.startsWith('name:'))
      .map((m) => `${r.file}:${m.line} ${m.message}`));
    expect(found).toEqual([]);
  });

  it('only the consent arbiter imports the gate, and only it names the gate', async () => {
    const sources = await voiceSources();
    const importers = sources.filter((r) => r.messages.some((m) => m.ruleId === 'voice-graph/imports'
      && resolveImport(r.file, m.message.slice('import:'.length)) === CONSENT_GATE)).map((r) => r.file);
    expect(importers).toEqual([VOICE_CONSENT_ARBITER]);
    const naming = [...new Set(sources.filter((r) => r.messages.some((m) => m.ruleId === 'voice-graph/names' && m.message.startsWith('gate:'))).map((r) => r.file))];
    expect(naming).toEqual([VOICE_CONSENT_ARBITER]);
  });

  it('passes the real lint config with no boundary error', async () => {
    const results = await real.lintFiles([path.join(root, VOICE_DIR), path.join(root, BROKER)]);
    const errors = results.flatMap((r) => r.messages.filter((m) => m.severity === 2).map((m) => `${path.relative(root, r.filePath)}:${m.line} ${m.ruleId} ${m.message}`));
    expect(errors).toEqual([]);
  });
});

describe('the one gate exception, stated', () => {
  it('is exactly: voice/consent-arbiter.ts imports ../voice-approval-gate', () => {
    expect(VOICE_CONSENT_ARBITER).toBe(`${VOICE_DIR}/consent-arbiter.ts`);
    expect(VOICE_CONSENT_GATE_SPECIFIER).toBe('../voice-approval-gate');
    expect(resolveImport(VOICE_CONSENT_ARBITER, VOICE_CONSENT_GATE_SPECIFIER)).toBe(CONSENT_GATE);
  });

  it("only the gate answers a permission as 'voice'", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '__tests__') walk(rel); continue; }
        if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) files.push(rel);
      }
    };
    walk('src');
    // A respondPermission call (not its declaration) whose arguments carry the 'voice' literal, or answeredBy set to 'voice'.
    const call = /\.respondPermission\([^;]*['"`]voice['"`]/;
    const assigned = /answeredBy\s*[=:]\s*['"`]voice/;
    const found = files.filter((f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n').some((line) => call.test(line) || assigned.test(line)));
    expect(found).toEqual(['src/main/services/voice-approval-gate.ts']);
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
    "import { ConsentArbiter } from './voice/consent-arbiter';\nexport const c = ConsentArbiter;",
    "import type { ConsentArbiter } from './voice/consent-arbiter';\nexport type C = ConsentArbiter;",
  ])('holds the phone broker to the same block: rejects %s', async (code) => {
    const messages = await lint(code, BROKER);
    expect(messages.length).toBeGreaterThan(0);
  });

  it('gives a paired device\'s call bridge no consent arbiter', async () => {
    const { brokerBridgeOptions } = await import('../src/main/services/annex-voice-broker');
    const options = brokerBridgeOptions({ info: { supportsAnnounce: true, supportsCancelSpeech: true } } as never);
    expect(Object.keys(options).sort()).toEqual(['neutralHostLabel', 'supportsAnnounce', 'supportsCancelSpeech']);
    expect(options).not.toHaveProperty('consent');
  });

  it('rejects the gate from the phone broker', async () => {
    const messages = await lint("import { approveByVoice } from './voice-approval-gate';\nexport const a = approveByVoice;", BROKER);
    expect(messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
  });

  it('lets the consent arbiter import the gate, and nothing else on the list', async () => {
    expect(await lint("import { approveByVoice } from '../voice-approval-gate';\nexport const a = approveByVoice;", VOICE_CONSENT_ARBITER)).toEqual([]);
    for (const code of [
      "import { answerGrantRequest } from '../grant-request-answers';",
      "import { x } from '../agent-runtime/permission-store';",
      "import { x } from '../voice-approval-gate-two';",
      "import { x } from '../../services/voice-approval-gate';",
    ]) {
      const messages = await lint(`${code}\nexport const y = 1;`, VOICE_CONSENT_ARBITER);
      expect(messages.some((m) => m.ruleId === 'no-restricted-imports'), code).toBe(true);
    }
    const named = await lint('export function f(rt: { respondPermission(a: string): void }) { rt.respondPermission("a"); }', VOICE_CONSENT_ARBITER);
    expect(named.some((m) => m.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it.each(['dispatcher-bridge.ts', 'voice-session-service.ts', 'dispatcher-port.ts', '__boundary_probe.ts'])('rejects the gate from %s', async (file) => {
    const messages = await lint("import { approveByVoice } from '../voice-approval-gate';\nexport const a = approveByVoice;", `${VOICE_DIR}/${file}`);
    expect(messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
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
