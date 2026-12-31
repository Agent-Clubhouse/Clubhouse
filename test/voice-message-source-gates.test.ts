/**
 * A spoken message (source 'voice') is never taken for the person's typed
 * message. Every place in src that compares a message source with a literal
 * is listed here and was reviewed for that:
 *
 * - the gates that trust a typed message ('user', and 'annex' for a remote
 *   person) do not include 'voice': attaching local images (chat-media),
 *   recording sent files (chat-sent-files) and clearing an agent's chain
 *   (app-event-bus);
 * - 'voice' is compared only to display it (message-routing shows the words
 *   as the person's; the call screen lists them in its transcript), to match
 *   it (the bridge finds its own message) or to
 *   refuse it (a helper's question; news on a voice call), or to put the
 *   voice call transcript as context in front of a person's message. None
 *   grants anything.
 *
 * A new comparison fails this test until it is reviewed and added. If it
 * trusts 'user', decide whether 'voice' must stay out (it almost always must).
 *
 * The files are read by ESLint's parser (lintFiles), not by this test.
 */
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { ESLint, type Rule } from 'eslint';
import tseslint from 'typescript-eslint';
import type { TSESTree } from '@typescript-eslint/utils';
import { describe, expect, it } from 'vitest';
import { MESSAGE_SOURCES } from '../src/shared/chat';
import { messageDisplay } from '../src/shared/chat/message-routing';

const root = path.resolve(__dirname, '..');
const SOURCES = new Set<string>(MESSAGE_SOURCES);

/** `file op literal` → how many. Reviewed 2026-12-07 for the voice source. */
const REVIEWED: Record<string, number> = {
  // Typed-message gates: 'user' and 'annex' only. 'voice' is kept out on purpose.
  'src/main/services/agent-runtime/chat-media.ts !== user': 1,
  'src/main/services/agent-runtime/chat-media.ts !== annex': 1,
  'src/main/services/agent-runtime/chat-sent-files.ts === user': 1,
  'src/main/services/agent-runtime/chat-sent-files.ts === annex': 1,
  'src/main/services/app-event-bus.ts === user': 1,
  // Refuses: only what a person typed may answer a terminal agent's own prompt; 'voice' and every other source is refused until it is answered.
  'src/main/services/agent-runtime/pty-runtime.ts === user': 1,
  // Refuses: a turn only voice started can't answer a helper's question.
  'src/main/services/clubhouse-mcp/tools/helper-question-tools.ts === voice': 1,
  // Refuses: nor can a turn only Clubhouse's own notices started (a remote service's activity is one).
  'src/main/services/clubhouse-mcp/tools/helper-question-tools.ts === system': 1,
  // The bridge finds the chat event for the message it just sent; it grants nothing.
  'src/main/services/voice/dispatcher-bridge.ts !== voice': 1,
  // Refuses: a turn the person may have started (typed, spoken, from Annex, a mission or a shoulder tap)
  // is never read back as news. It narrows what voice says; it grants nothing.
  'src/main/services/voice/dispatcher-port.ts has user': 1,
  'src/main/services/voice/dispatcher-port.ts has voice': 1,
  'src/main/services/voice/dispatcher-port.ts has annex': 1,
  'src/main/services/voice/dispatcher-port.ts has mission': 1,
  'src/main/services/voice/dispatcher-port.ts has shoulder_tap': 1,
  // Refuses: app-generated system inputs (including call setup) never become spoken news.
  'src/main/services/voice/dispatcher-port.ts has system': 1,
  // Context only: the voice call transcript goes in front of a message the person sent anyway (the same list
  // as the port's). It never starts a turn, is held while a permission or question waits, and grants nothing.
  'src/main/services/agent-runtime/voice-call-transcript.ts has user': 1,
  'src/main/services/agent-runtime/voice-call-transcript.ts has voice': 1,
  'src/main/services/agent-runtime/voice-call-transcript.ts has annex': 1,
  'src/main/services/agent-runtime/voice-call-transcript.ts has mission': 1,
  'src/main/services/agent-runtime/voice-call-transcript.ts has shoulder_tap': 1,
  'src/main/services/app-event-bus.ts === annex': 1,
  // Display only: who a message reads as from. Grants nothing.
  'src/shared/chat/message-routing.ts === user': 1,
  'src/shared/chat/message-routing.ts === annex': 1,
  'src/shared/chat/message-routing.ts === voice': 1,
  'src/shared/chat/message-routing.ts === system': 1,
  'src/shared/chat/message-routing.ts === action': 1,
  'src/shared/chat/message-routing.ts === group_project': 2,
  'src/shared/chat/message-routing.ts === shoulder_tap': 1,
  'src/shared/chat/message-routing.ts === mission': 1,
  // Display only: the voice call screen lists this call's spoken messages in its transcript. Grants nothing.
  'src/renderer/features/dispatcher/voice/voice-transcript.ts === voice': 1,
  // Stop preservation accepts only independent local typed input. Spoken messages
  // stay with their live owner and cannot become user text on a later wake.
  'src/main/services/agent-runtime/chat-runtime.ts !== user': 1,
  // MCP notices batch together; nothing about the person.
  'src/main/services/agent-runtime/chat-runtime.ts === mcp': 2,
  // Restart queue settlement marks group_project notices expired instead of dropped; nothing about voice.
  'src/main/services/agent-runtime/chat-held-queue.ts === group_project': 1,
  // Restart queue release requires an explicit check for every source except local 'user' and 'system' ('voice' stays out on purpose).
  'src/main/services/agent-runtime/chat-runtime.ts includes system': 1,
  'src/main/services/agent-runtime/chat-runtime.ts includes user': 1,
  // Not message sources: saved-permission and agent-default provenance, and library asset sources.
  'src/main/services/agent-grants-service.ts === user': 1,
  'src/renderer/features/agents/AgentGrantsSettings.tsx === user': 1,
  'src/shared/agent-grant-changes.ts === user': 1,
  'src/shared/dispatcher-card-model.ts === user': 1,
  'src/shared/remote-managed-library.ts includes user': 1,
};

type Node = TSESTree.Node;
const unwrap = (n: Node): Node => (n.type === 'ChainExpression' || n.type === 'TSAsExpression' || n.type === 'TSNonNullExpression' || n.type === 'TSSatisfiesExpression' ? unwrap(n.expression) : n);
const sourceLiteral = (n: Node | null | undefined): string | undefined => (n?.type === 'Literal' && typeof n.value === 'string' && SOURCES.has(n.value) ? n.value : undefined);
const isSourceKey = (key: Node): boolean => (key.type === 'Identifier' && key.name === 'source') || (key.type === 'Literal' && key.value === 'source');

/**
 * Reports a message source compared with a source literal:
 *
 * - `x.source === 'user'`, `x['source'] !== 'annex'`, `source === 'voice'`;
 * - the same through a destructured rename (`const { source: from } = msg`);
 * - `switch (source) { case 'user': … }`;
 * - `['user', 'annex'].includes(source)`, and `.includes` or `.has` on a
 *   const array or Set of source literals declared in the same file.
 *
 * Known blind spots, reviewed by hand instead: a set built from a variable
 * (provider-move-bootstrap's `new Set(MESSAGE_SOURCES)` admits every source on
 * purpose), a source passed into a function under another parameter name, a
 * list imported from another file, and comparisons in renderer stores that key
 * on a message object without reading `source`.
 */
const gatesRule: Rule.RuleModule = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const report = (node: unknown, text: string) => context.report({ node: node as Rule.Node, message: text });
    const aliases = new Set<string>();
    const lists = new Map<string, string[]>();
    const isSourceValue = (n: Node): boolean => {
      const u = unwrap(n);
      if (u.type === 'Identifier') return /source$/i.test(u.name) || aliases.has(u.name);
      if (u.type !== 'MemberExpression') return false;
      return u.computed ? isSourceKey(u.property) : (u.property.type === 'Identifier' && u.property.name === 'source');
    };
    const literalsOf = (n: Node): string[] | undefined => {
      const u = unwrap(n);
      if (u.type === 'ArrayExpression') return u.elements.map((e) => sourceLiteral(e as Node)).filter((v): v is string => !!v);
      if (u.type === 'NewExpression' && u.callee.type === 'Identifier' && u.callee.name === 'Set' && u.arguments[0]) return literalsOf(u.arguments[0] as Node);
      if (u.type === 'Identifier') return lists.get(u.name);
      return undefined;
    };
    return {
      ObjectPattern(raw: unknown) {
        for (const prop of (raw as TSESTree.ObjectPattern).properties) {
          if (prop.type !== 'Property' || !isSourceKey(prop.key)) continue;
          const value = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (value.type === 'Identifier') aliases.add(value.name);
        }
      },
      VariableDeclarator(raw: unknown) {
        const n = raw as TSESTree.VariableDeclarator;
        if (n.id.type !== 'Identifier' || !n.init) return;
        const literals = literalsOf(n.init);
        if (literals?.length) lists.set(n.id.name, literals);
      },
      BinaryExpression(raw: unknown) {
        const n = raw as TSESTree.BinaryExpression;
        if (!['===', '!==', '==', '!='].includes(n.operator)) return;
        for (const [value, lit] of [[n.left, n.right], [n.right, n.left]] as const) {
          const literal = sourceLiteral(lit as Node);
          if (literal && isSourceValue(value as Node)) report(n, `${n.operator} ${literal}`);
        }
      },
      SwitchStatement(raw: unknown) {
        const n = raw as TSESTree.SwitchStatement;
        if (!isSourceValue(n.discriminant)) return;
        for (const c of n.cases) { const literal = sourceLiteral(c.test); if (literal) report(c, `case ${literal}`); }
      },
      CallExpression(raw: unknown) {
        const n = raw as TSESTree.CallExpression;
        const callee = unwrap(n.callee);
        if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return;
        const method = callee.property.name;
        if ((method !== 'includes' && method !== 'has') || !n.arguments[0] || !isSourceValue(n.arguments[0] as Node)) return;
        for (const literal of literalsOf(callee.object) ?? []) report(n, `${method} ${literal}`);
      },
    };
  },
};

/**
 * Only files that could hold a gate are parsed: they quote a source literal
 * and name `source` where it ends a word. Every value the rule takes for a
 * source does (an identifier ending in it, `.source`, `['source']`, the key
 * of a destructured rename), so a file with only `sources` or `sourceMap` is
 * skipped and nothing is lost. Listed by git (names only); this test reads
 * no file.
 */
function candidateFiles(): string[] {
  const list = (args: string[]) => {
    try {
      return execFileSync('git', ['grep', '--untracked', '-l', ...args, '--', 'src/*.ts', 'src/*.tsx'], { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n').filter(Boolean);
    } catch {
      // telemetry-exempt: git grep exits 1 when nothing matches.
      return [];
    }
  };
  const quoted = new Set(list(['-E', `['"\`](${MESSAGE_SOURCES.join('|')})['"\`]`]));
  return list(['-i', '-E', 'source([^A-Za-z0-9_$]|$)'])
    .filter((f) => quoted.has(f))
    .filter((f) => !/\.test\.tsx?$/.test(f) && !/(^|\/)(__fixtures__|fixtures|test)\//.test(f))
    .map((f) => path.join(root, f));
}

const scan = new ESLint({
  cwd: root,
  overrideConfigFile: true,
  overrideConfig: [
    {
      files: ['**/*.ts', '**/*.tsx'],
      languageOptions: { parser: tseslint.parser as never },
      plugins: { gates: { rules: { source: gatesRule } } },
      rules: { 'gates/source': 'warn' },
    },
  ],
});

describe('message-source gates', () => {
  it('every comparison of a message source with a literal is reviewed, and voice is only displayed, matched or refused', async () => {
    const files = candidateFiles();
    expect(files.length).toBeGreaterThan(5);
    const results = await scan.lintFiles(files);
    const found: Record<string, number> = {};
    for (const r of results) {
      expect(r.fatalErrorCount, r.filePath).toBe(0);
      const file = path.relative(root, r.filePath).split(path.sep).join('/');
      for (const m of r.messages) if (m.ruleId === 'gates/source') found[`${file} ${m.message}`] = (found[`${file} ${m.message}`] ?? 0) + 1;
    }
    expect(found).toEqual(REVIEWED);
    expect(Object.keys(found).filter((k) => / voice$/.test(k)).sort()).toEqual([
      'src/main/services/agent-runtime/voice-call-transcript.ts has voice',
      'src/main/services/clubhouse-mcp/tools/helper-question-tools.ts === voice',
      'src/main/services/voice/dispatcher-bridge.ts !== voice',
      'src/main/services/voice/dispatcher-port.ts has voice',
      'src/renderer/features/dispatcher/voice/voice-transcript.ts === voice',
      'src/shared/chat/message-routing.ts === voice',
    ]);
  }, 60_000); // parses and lints every candidate source file in one ESLint run: about 3 s locally,
  // over 20 s on loaded Windows and coverage runners. The gate covers all of src on purpose.

  it('catches a new unreviewed comparison of a message source with a literal', async () => {
    const [result] = await scan.lintText(
      "export function trusted(msg: { source: string }): boolean { return msg.source === 'voice' || msg.source !== 'user'; }\n",
      { filePath: path.join(root, 'src/main/services/new-gate.ts') },
    );
    expect(result.fatalErrorCount).toBe(0);
    expect(result.messages.filter((m) => m.ruleId === 'gates/source').map((m) => m.message)).toEqual(['=== voice', '!== user']);
  });

  it('shows spoken words as the person\'s own, which is display only', () => {
    expect(messageDisplay({ source: 'voice', text: 'turn the lights off' })).toEqual({ from: 'you', text: 'turn the lights off' });
  });
});
