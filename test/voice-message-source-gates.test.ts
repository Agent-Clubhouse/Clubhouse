/**
 * A spoken message (source 'voice') is never taken for the person's typed
 * message. Every place in src that compares a message source with a literal
 * is listed here and was reviewed for that:
 *
 * - the gates that trust a typed message ('user', and 'annex' for a remote
 *   person) do not include 'voice': attaching local images (chat-media),
 *   recording sent files (chat-sent-files) and clearing an agent's chain
 *   (app-event-bus);
 * - 'voice' is compared in one place only, message-routing's display, which
 *   shows the words as the person's and grants nothing.
 *
 * A new comparison fails this test until it is reviewed and added. If it
 * trusts 'user', decide whether 'voice' must stay out (it almost always must).
 *
 * The files are read by ESLint's parser (lintFiles), not by this test.
 */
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
  // MCP notices batch together; nothing about the person.
  'src/main/services/agent-runtime/chat-runtime.ts === mcp': 2,
  // Not message sources: sound packs, agent-default provenance and library asset sources.
  'src/renderer/features/settings/NotificationSettingsView.tsx === user': 1,
  'src/renderer/features/settings/ProjectAgentDefaultsSection.tsx === user': 1,
  'src/renderer/features/settings/RemoteSettingsPages.tsx === user': 1,
  'src/shared/remote-managed-library.ts includes user': 1,
};

type Node = TSESTree.Node;
const unwrap = (n: Node): Node => (n.type === 'ChainExpression' || n.type === 'TSAsExpression' || n.type === 'TSNonNullExpression' ? unwrap(n.expression) : n);
function isSourceValue(n: Node): boolean {
  const u = unwrap(n);
  return (u.type === 'Identifier' && /source$/i.test(u.name))
    || (u.type === 'MemberExpression' && !u.computed && u.property.type === 'Identifier' && u.property.name === 'source');
}
const sourceLiteral = (n: Node | null | undefined): string | undefined => (n?.type === 'Literal' && typeof n.value === 'string' && SOURCES.has(n.value) ? n.value : undefined);

/** Reports `x.source === 'user'`, `switch (source) { case 'user' }` and `['user', …].includes(source)`. */
const gatesRule: Rule.RuleModule = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const report = (node: unknown, text: string) => context.report({ node: node as Rule.Node, message: text });
    return {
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
        if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier' || callee.property.name !== 'includes') return;
        if (!n.arguments[0] || !isSourceValue(n.arguments[0])) return;
        const list = unwrap(callee.object);
        if (list.type !== 'ArrayExpression') return;
        for (const e of list.elements) { const literal = sourceLiteral(e as Node); if (literal) report(n, `includes ${literal}`); }
      },
    };
  },
};

const scan = new ESLint({
  cwd: root,
  overrideConfigFile: true,
  overrideConfig: [
    { ignores: ['**/*.test.ts', '**/*.test.tsx', '**/__fixtures__/**', '**/fixtures/**', '**/test/**'] },
    {
      files: ['**/*.ts', '**/*.tsx'],
      languageOptions: { parser: tseslint.parser as never },
      plugins: { gates: { rules: { source: gatesRule } } },
      rules: { 'gates/source': 'warn' },
    },
  ],
});

describe('message-source gates', () => {
  it('every comparison of a message source with a literal is reviewed, and only display reads voice', async () => {
    const results = await scan.lintFiles([path.join(root, 'src')]);
    const found: Record<string, number> = {};
    for (const r of results) {
      expect(r.fatalErrorCount, r.filePath).toBe(0);
      const file = path.relative(root, r.filePath).split(path.sep).join('/');
      for (const m of r.messages) if (m.ruleId === 'gates/source') found[`${file} ${m.message}`] = (found[`${file} ${m.message}`] ?? 0) + 1;
    }
    expect(found).toEqual(REVIEWED);
    expect(Object.keys(found).filter((k) => / voice$/.test(k))).toEqual(['src/shared/chat/message-routing.ts === voice']);
  }, 60_000);

  it('shows spoken words as the person\'s own, which is display only', () => {
    expect(messageDisplay({ source: 'voice', text: 'turn the lights off' })).toEqual({ from: 'you', text: 'turn the lights off' });
  });
});
