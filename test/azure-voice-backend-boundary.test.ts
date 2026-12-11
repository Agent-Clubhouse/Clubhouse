/**
 * The Azure Voice Live backend's own boundary, narrower than voice's as a
 * whole (voice-approval-boundary.test.ts):
 *
 * - It imports only the voice contract, the backend interface, the shared
 *   delegation wording (voice-delegation.ts, #5368) and three packages
 *   (crypto for ids, util for redaction, ws for the control socket). The
 *   delegation wording is held to every rule here too, and imports nothing.
 *   No approval, consent, Dispatcher, settings, credentials or shell module.
 * - It reads no environment, runs no process and makes no fetch: the wiring
 *   passes it a config and a credential function.
 * - It names no method that answers a permission, question, grant or held
 *   message, and none of the voice approval gate's names.
 * - No string it holds speaks of approving, granting, permissions or consent.
 * - It never names a price, standby or key-source field: the owner supplies
 *   those, so it can't state a made-up figure.
 * - It has no announce or cancel command, and never sends response.cancel or
 *   output_audio_buffer.clear: it claims neither capability.
 * - It passes the real lint config, voice block included.
 *
 * The file is read by ESLint's own parser (lintFiles), not by this test.
 */
import * as path from 'node:path';
import { ESLint, type Rule } from 'eslint';
import { describe, expect, it } from 'vitest';
import { VOICE_FORBIDDEN_CALLS, VOICE_FORBIDDEN_IMPORT_REGEX } from '../eslint-rules/voice-approval-boundary.mjs';

const root = path.resolve(__dirname, '..');
const FILE = 'src/main/services/voice/azure-voice-live-backend.ts';
/** The shared delegation wording it builds its tool from: strings only, scanned by the same rules. */
const DELEGATION_FILE = 'src/main/services/voice/voice-delegation.ts';
const IMPORTS = ['../../../shared/voice', './backend', './voice-delegation', 'crypto', 'util', 'ws'];
/** Ways to reach the environment, a process, the network outside ws, or anything loaded. */
const FORBIDDEN_IDENTIFIERS = ['process', 'require', 'globalThis', 'global', 'fetch', 'env', 'execFile', 'execFileSync', 'exec', 'spawn', 'spawnSync', 'eval', 'Function'];
const GATE_NAMES = /^(approveByVoice|openVoiceApprovalCall|listVoiceApprovals|onVoiceApprovalsChanged|VoiceApprovalCall)$/;
const forbiddenCall = new RegExp(`^(${VOICE_FORBIDDEN_CALLS.join('|')}|RESPOND_PERMISSION|ANSWER_QUESTION|RESOLVE_PENDING_PERMISSION)$`);
/** Descriptor fields the adapter must leave to its owner. */
const OWNER_FIELDS = ['activePerMin', 'standbyPerMin', 'standbyAfterS', 'pricingSource', 'keySource'];
/** Commands it doesn't claim: as a method name, or as a frame it sends. */
const UNCLAIMED = ['announce', 'cancelSpeech', 'response.cancel', 'output_audio_buffer.clear'];
/** Lower-case grant only: "Grant" is a voice's name. */
const APPROVAL_WORDS = /[Aa]pprov|grant|[Pp]ermission|[Cc]onsent|[Aa]llow/;

const scanRule: Rule.RuleModule = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const report = (node: Rule.Node, message: string) => context.report({ node, message });
    const imported = (node: Rule.Node, source: unknown) => report(node, typeof source === 'string' ? `import:${source}` : 'import:<dynamic>');
    const text = (node: Rule.Node, value: string) => {
      if (APPROVAL_WORDS.test(value)) report(node, `words:${value}`);
      if (OWNER_FIELDS.includes(value)) report(node, `owner:${value}`);
      if (UNCLAIMED.includes(value)) report(node, `unclaimed:${value}`);
      if (forbiddenCall.test(value) || GATE_NAMES.test(value)) report(node, `name:${value}`);
    };
    return {
      ImportDeclaration: (node) => imported(node, node.source.value),
      ExportNamedDeclaration: (node) => { if (node.source) imported(node, node.source.value); },
      ExportAllDeclaration: (node) => imported(node, node.source.value),
      ImportExpression: (node) => imported(node, node.source.type === 'Literal' ? node.source.value : undefined),
      Identifier: (node) => {
        if (FORBIDDEN_IDENTIFIERS.includes(node.name)) report(node, `identifier:${node.name}`);
        if (forbiddenCall.test(node.name) || GATE_NAMES.test(node.name)) report(node, `name:${node.name}`);
        if (OWNER_FIELDS.includes(node.name)) report(node, `owner:${node.name}`);
        if (UNCLAIMED.includes(node.name)) report(node, `unclaimed:${node.name}`);
      },
      Literal: (node) => { if (typeof node.value === 'string') text(node, node.value); },
      TemplateElement: (node) => text(node, node.value.cooked ?? ''),
    };
  },
};

const scan = new ESLint({
  cwd: root,
  overrideConfigFile: path.join(root, 'eslint.config.mjs'),
  overrideConfig: [{
    files: [FILE, DELEGATION_FILE],
    plugins: { 'azure-voice': { rules: { scan: scanRule } } },
    rules: { 'azure-voice/scan': 'warn' },
  }],
});
const real = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs') });

const scanned = new Map<string, Promise<ESLint.LintResult[]>>();

async function found(prefix: string, file = FILE): Promise<string[]> {
  if (!scanned.has(file)) scanned.set(file, scan.lintFiles([path.join(root, file)]));
  const [result] = await scanned.get(file)!;
  expect(result.fatalErrorCount).toBe(0);
  return result.messages
    .filter((m) => m.ruleId === 'azure-voice/scan' && m.message.startsWith(prefix))
    .map((m) => m.message.slice(prefix.length));
}

describe('the Azure Voice Live backend', () => {
  it('imports only the voice contract, the backend interface, the delegation wording, crypto, util and ws', async () => {
    const imports = await found('import:');
    expect([...new Set(imports)].sort()).toEqual([...IMPORTS].sort());
    for (const specifier of imports) expect(specifier).not.toMatch(new RegExp(VOICE_FORBIDDEN_IMPORT_REGEX));
  });

  it('builds its tool from delegation wording that imports nothing and holds nothing the scan forbids', async () => {
    for (const prefix of ['import:', 'identifier:', 'name:', 'words:', 'owner:', 'unclaimed:']) {
      expect(await found(prefix, DELEGATION_FILE)).toEqual([]);
    }
  });

  it('reads no environment, runs nothing and fetches nothing', async () => {
    expect(await found('identifier:')).toEqual([]);
  });

  it('names no answering method and none of the approval gate', async () => {
    expect(await found('name:')).toEqual([]);
  });

  it('holds no words about approving, allowing, granting, permissions or consent', async () => {
    expect(await found('words:')).toEqual([]);
  });

  it('never names a price, standby or key-source field', async () => {
    expect(await found('owner:')).toEqual([]);
  });

  it('has no announce or cancel command and sends neither frame', async () => {
    expect(await found('unclaimed:')).toEqual([]);
  });

  it('sees what it looks for, so a clean scan means something', async () => {
    const source = [
      "import { approveByVoice } from '../voice-approval-gate';",
      "import { readFileSync } from 'fs';",
      'export const a = process.env.AZURE_VOICE_LIVE_API_KEY;',
      "export const b = (rt: { respondPermission(x: string): void }) => rt.respondPermission('x');",
      "export const c = 'Allow it?';",
      "export const h = 'to grant access';",
      'export const i = { activePerMin: 0, keySource: null };',
      "export const j = { announce() {}, cancelSpeech() {}, frame: 'response.cancel' };",
      'export const d = () => fetch(`https://example.com`);',
      'export const e = approveByVoice;',
      "export const f = () => import('./consent-arbiter');",
      'export const g = readFileSync;',
    ].join('\n');
    const [result] = await scan.lintText(source, { filePath: path.join(root, FILE) });
    const messages = result.messages.filter((m) => m.ruleId === 'azure-voice/scan').map((m) => m.message);
    expect(messages).toEqual(expect.arrayContaining([
      'import:../voice-approval-gate', 'import:fs', 'import:./consent-arbiter',
      'identifier:process', 'identifier:env', 'identifier:fetch',
      'name:respondPermission', 'name:approveByVoice', 'words:Allow it?', 'words:to grant access',
      'owner:activePerMin', 'owner:keySource', 'unclaimed:announce', 'unclaimed:cancelSpeech', 'unclaimed:response.cancel',
    ]));
  });

  it('passes the real lint config, voice block included, with no error', async () => {
    for (const result of await real.lintFiles([path.join(root, FILE), path.join(root, DELEGATION_FILE)])) {
      expect(result.fatalErrorCount).toBe(0);
      expect(result.messages.filter((m) => m.severity === 2).map((m) => `${m.line} ${m.ruleId} ${m.message}`)).toEqual([]);
    }
  });
});
