/** #5466: all caller delivery must pass through the shared policy service. */
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const ALLOWLIST: Record<string, number> = {
  'src/main/services/deliver-to-agent.ts': 1, // Shared delivery service.
  'src/main/services/agent-runtime/chat-runtime.ts': 1, // Internal mission startup.
};
function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(file);
    return file.endsWith('.ts') && !file.endsWith('.test.ts')
      && file !== 'src/main/services/agent-runtime/lifecycle-conformance/conformance-suite.ts' ? [file] : [];
  });
}
function directSends(text: string): number {
  // Escaped identifiers and property strings can decode to the watched name.
  if (!/sendMessage|\\/.test(text)) return 0;
  const source = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true);
  let calls = 0;
  function unwrap(expression: ts.Expression): ts.Expression {
    while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
    return expression;
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const key = ts.isElementAccessExpression(callee) ? unwrap(callee.argumentExpression) : undefined;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'sendMessage'
        || key && (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) && key.text === 'sendMessage') calls++;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return calls;
}
describe('shared agent delivery guard (#5466)', () => {
  it('allows exactly the shared service and internal chat mission startup calls', () => {
    const actual: Record<string, number> = {};
    for (const file of sourceFiles('src/main')) {
      const count = directSends(readFileSync(path.join(ROOT, file), 'utf8'));
      if (count) actual[file] = count;
    }
    expect(actual).toEqual(ALLOWLIST);
  });
  it('ignores prose and declarations while recognizing multiline and optional calls', () => {
    expect(directSends(`
      // runtime.sendMessage('comment');
      const prose = "runtime.sendMessage('string')";
      const template = \`runtime.sendMessage('template')\`;
      interface Runtime { sendMessage(text: string): void }
      runtime.sendMessage('a'); runtime\n.sendMessage\n('b'); runtime?.sendMessage('c');
      runtime['sendMessage']('d'); runtime?.['sendMessage']('e');
      runtime[\`sendMessage\`]('f'); (runtime[('sendMessage')])('g');
      // runtime['sendMessage']('comment');
      const elementProse = "runtime?.['sendMessage']('string')";
    `)).toBe(7);
    expect(directSends(String.raw`runtime['se\u006edMessage']('a');`)).toBe(1);
  });
});
