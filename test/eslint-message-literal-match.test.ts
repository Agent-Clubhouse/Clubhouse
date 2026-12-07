import { existsSync, readFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import {
  createMessageLiteralMatchRule,
  loadMessageLiteralMatchBaseline,
  parseMessageLiteralMatchBaseline,
} from '../eslint-rules/no-message-literal-match.mjs';
import { removeTestTempDir } from './temp-dir';

const fixtureRoot = path.resolve('/message-match-ratchet-fixture');
const repoRoot = path.resolve(__dirname, '..');
const ruleId = 'clubhouse-errors/no-message-literal-match';
const tsParser = tseslint.parser as unknown as Linter.Parser;

/** One match per line, starting on line 1. */
const planted = (count: number) => [
  ...Array.from({ length: count }, (_, i) => `export const m${i} = (e: Error) => e.message === 'planted';`),
  'export const done = true;',
].join('\n');

function lintWithRule(
  code: string,
  baseline: Record<string, number> = {},
  filename = 'src/main/planted.ts',
): Linter.LintMessage[] {
  const linter = new Linter({ cwd: fixtureRoot });
  const messages = linter.verify(
    code,
    [{
      files: ['src/**/*.ts'],
      languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module' },
      plugins: {
        'clubhouse-errors': {
          rules: { 'no-message-literal-match': createMessageLiteralMatchRule({ root: fixtureRoot }) },
        },
      },
      rules: { [ruleId]: ['error', { baseline }] },
    }],
    { filename: path.join(fixtureRoot, filename) },
  );
  expect(messages.filter(message => message.fatal)).toEqual([]);
  return messages;
}

describe('clubhouse-errors/no-message-literal-match rule', () => {
  it.each([
    // Each equality operator, with the literal on either side.
    "err.message === 'Agent not found';",
    "err.message !== 'Agent not found';",
    "err.message == 'Agent not found';",
    "err.message != 'Agent not found';",
    "'Agent not found' === err.message;",
    "'Agent not found' !== err.message;",
    // Code strings count as much as sentences.
    "err.message === 'instructions_changed';",
    "err.message === 'changed';",
    // Optional access, casts and assertions do not hide the member.
    "err?.message === 'x';",
    "(err as Error).message === 'x';",
    "err!.message === 'x';",
    "(<Error>err).message === 'x';",
    "result.error.message === 'x';",
    "err.message === ('x' as const);",
    // Template literals with static text.
    'err.message === `Agent not found`;',
    'err.message === `Invalid ${kind} path.`;',
    'err.message === `${PREFIX}_not_supported`;',
    '`Invalid ${kind}` !== err.message;',
    // The two text methods.
    "err.message.startsWith('Path traversal');",
    "err.message.includes('not_supported');",
    "err?.message.startsWith('x');",
    "err.message?.includes('x');",
    "(err as Error).message.includes('x');",
    "err.message.startsWith('x', 0);",
    'err.message.startsWith(`Invalid ${kind}`);',
  ])('rejects: %s', code => {
    expect(lintWithRule(code)).toEqual([
      expect.objectContaining({ ruleId, severity: 2, messageId: 'disallowed' }),
    ]);
  });

  it.each([
    // No literal text on the other side.
    'err.message === other.message;',
    'err.message === err.code;',
    'err.message === KNOWN_MESSAGE;',
    'err.message !== undefined;',
    'err.message === null;',
    "err.message === '';",
    "err.message !== '  ';",
    'err.message === `${a}`;',
    'err.message === `${a} ${b}`;',
    'err.message.startsWith(PREFIX);',
    'err.message.includes();',
    // Not a direct .message member.
    "err.code === 'ENOENT';",
    "message === 'x';",
    "err.messages === 'x';",
    "err['message'] === 'x';",
    "typeof err.message === 'string';",
    "err.message.length === 0;",
    "err.message.trim() === 'x';",
    "(err.message ?? '') === 'x';",
    "String(err).includes('x');",
    // Other operators and writes.
    "err.message < 'x';",
    "err.message + 'x';",
    "err.message = 'x';",
    "send({ message: 'x' });",
    // Documented gaps, left to follow-up work.
    "err.message.endsWith('x');",
    "const text = err.message; text === 'x';",
    '/not found/.test(err.message);',
    "['x'].includes(err.message);",
    'KNOWN.has(err.message);',
    "switch (err.message) { case 'x': break; }",
  ])('allows: %s', code => {
    expect(lintWithRule(code)).toEqual([]);
  });

  it('enforces exact per-file counts: growth, new files and stale allowances fail', () => {
    const baseline = { 'src/main/existing.ts': 2 };
    const lint = (count: number, file = 'src/main/existing.ts') => lintWithRule(planted(count), baseline, file);
    const failure = (messageId: string, line?: number) => (
      expect.objectContaining({ ruleId, severity: 2, messageId, ...(line ? { line } : {}) })
    );

    expect(lint(2)).toEqual([]);
    expect(lint(3)).toEqual([failure('exceeded', 3)]);
    expect(lint(4)).toEqual([failure('exceeded', 3), failure('exceeded', 4)]);
    expect(lint(1, 'src/main/new-file.ts')).toEqual([failure('disallowed', 1)]);
    expect(lint(1)).toEqual([failure('stale')]);
    expect(lint(0)).toEqual([failure('stale')]);
  });

  it.each([
    ['[]', /JSON object/],
    ['{"version":2,"files":{}}', /version/],
    ['{"version":1,"files":[]}', /"files" object/],
    ['{"version":1,"files":{"src/renderer/a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/main/../renderer/a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src\\\\main\\\\a.ts":1}}', /Invalid.*path/],
    ['{"version":1,"files":{"src/main/a.ts":0}}', /Invalid.*count/],
    ['{"version":1,"files":{"src/main/a.ts":1.5}}', /Invalid.*count/],
    ['{"version":1,"files":{"src/main/a.ts":"1"}}', /Invalid.*count/],
  ] as const)('rejects malformed baseline JSON: %s', (raw, pattern) => {
    expect(() => parseMessageLiteralMatchBaseline(raw)).toThrow(pattern);
  });
});

describe('checked-in message match baseline', () => {
  it('lists existing files in order, within the ratchet ceiling', () => {
    const baselinePath = path.join(repoRoot, 'eslint-rules/message-literal-match-baseline.json');
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf8')) as { issue: string; sourceCommit: string };
    const baseline = loadMessageLiteralMatchBaseline(baselinePath);
    const keys = Object.keys(baseline);

    expect(parsed.issue).toBe('#4524');
    expect(parsed.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(keys).toEqual([...keys].sort());
    for (const file of keys) {
      expect(existsSync(path.join(repoRoot, file)), `Remove the retired file from the baseline: ${file}`).toBe(true);
    }
    // Lower these ceilings whenever the baseline shrinks; they must never rise.
    expect(keys.length).toBeLessThanOrEqual(29);
    expect(Object.values(baseline).reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(55);
  });
});

describe('message match guard through the actual flat config', () => {
  const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: path.join(repoRoot, 'eslint.config.mjs') });
  const baseline = loadMessageLiteralMatchBaseline();
  const configFor = (file: string) => eslint.calculateConfigForFile(path.join(repoRoot, file));

  async function lintActual(code: string, file: string): Promise<Linter.LintMessage[]> {
    const [result] = await eslint.lintText(code, { filePath: path.join(repoRoot, file) });
    expect(result.fatalErrorCount).toBe(0);
    return result.messages.filter(message => message.ruleId === ruleId);
  }

  it('is an error across src/main production files and nowhere else', async () => {
    for (const file of ['src/main/__probe.ts', 'src/main/services/__probe.ts', 'src/main/telemetry/__probe.ts']) {
      expect((await configFor(file)).rules?.[ruleId], file).toEqual([2, { baseline }]);
      expect(await lintActual(planted(1), file), file).toEqual([
        expect.objectContaining({ severity: 2, messageId: 'disallowed', line: 1 }),
      ]);
    }
    for (const file of [
      'src/main/__probe.test.ts',
      'src/main/__probe.spec.ts',
      'src/main/__probe.qa.ts',
      'src/main/__fixtures__/probe.ts',
      'src/main/__tests__/probe.ts',
      'src/renderer/__probe.ts',
      'src/shared/__probe.ts',
      'test/__probe.ts',
    ]) {
      expect((await configFor(file)).rules?.[ruleId], file).toBeUndefined();
    }
  });

  it('leaves the existing selectors and neighbouring rules in place', async () => {
    const config = await configFor('src/main/services/plugin-storage.ts');
    // Severity plus the two className selectors every src file has.
    expect(config.rules?.['no-restricted-syntax']).toHaveLength(3);
    expect(config.rules?.['no-restricted-imports']?.[0]).toBe(2);
    expect(config.rules?.['clubhouse-telemetry/catch-must-report']?.[0]).toBe(1);
    expect(config.rules?.['clubhouse-state/state-write-catch']?.[0]).toBe(1);
  });

  // `npm run lint` holds every entry to its count; this samples whatever entries
  // remain as the baseline shrinks: the first, the last and the largest.
  it('applies the checked-in count to baselined files', async () => {
    const entries = Object.entries(baseline);
    const largest = [...entries].sort((a, b) => b[1] - a[1])[0];
    const sample = new Map([entries[0], entries[entries.length - 1], largest].filter(entry => entry !== undefined));
    for (const [file, allowed] of sample) {
      const [result] = await eslint.lintFiles([path.join(repoRoot, file)]);
      expect(result.fatalErrorCount, file).toBe(0);
      expect(result.messages.filter(message => message.ruleId === ruleId), file).toEqual([]);
      expect(await lintActual(planted(allowed), file), file).toEqual([]);
      expect(await lintActual(planted(allowed + 1), file), file).toEqual([
        expect.objectContaining({ severity: 2, messageId: 'exceeded' }),
      ]);
      expect(await lintActual(planted(allowed - 1), file), file).toEqual([
        expect.objectContaining({ severity: 2, messageId: 'stale' }),
      ]);
    }
  }, 60_000);
});

describe('ESLint content cache invalidation', () => {
  it('does not reuse a warm result after a count changes', async () => {
    const owned = await fs.mkdtemp(path.join(os.tmpdir(), 'message-match-cache-'));
    try {
      const root = await fs.realpath(owned);
      const probe = path.join(root, 'src/main/probe.ts');
      await fs.mkdir(path.dirname(probe), { recursive: true });
      await fs.writeFile(probe, planted(1), 'utf8');

      const run = async (baseline: Record<string, number>): Promise<string[]> => {
        const eslint = new ESLint({
          cwd: root,
          cache: true,
          cacheStrategy: 'content',
          cacheLocation: path.join(root, '.eslintcache'),
          overrideConfigFile: true,
          overrideConfig: [{
            files: ['src/**/*.ts'],
            languageOptions: { parser: tsParser },
            plugins: {
              'clubhouse-errors': { rules: { 'no-message-literal-match': createMessageLiteralMatchRule({ root }) } },
            },
            rules: { [ruleId]: ['error', { baseline }] },
          }],
        });
        const [result] = await eslint.lintFiles([probe]);
        expect(result.fatalErrorCount).toBe(0);
        return result.messages.map(message => message.messageId ?? message.message);
      };

      expect(await run({ 'src/main/probe.ts': 1 })).toEqual([]);
      expect(await run({})).toEqual(['disallowed']);
      expect(await run({ 'src/main/probe.ts': 1 })).toEqual([]);
      expect(await run({ 'src/main/probe.ts': 2 })).toEqual(['stale']);
    } finally {
      await removeTestTempDir(owned);
    }
  });
});
