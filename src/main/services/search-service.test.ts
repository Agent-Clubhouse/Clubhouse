import { removeTestTempDir } from '../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { searchFiles, _resetForTesting } from './search-service';

describe('search-service', () => {
  let tmpDir: string;

  beforeEach(async () => {
    _resetForTesting();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-test-'));

    // Create test files
    await fs.writeFile(path.join(tmpDir, 'hello.ts'), [
      'const greeting = "hello world";',
      'function sayHello() {',
      '  console.log(greeting);',
      '}',
      'sayHello();',
    ].join('\n'));

    await fs.writeFile(path.join(tmpDir, 'readme.md'), [
      '# Hello Project',
      '',
      'This is a hello world project.',
      'It says hello to the world.',
    ].join('\n'));

    await fs.mkdir(path.join(tmpDir, 'src'));
    await fs.writeFile(path.join(tmpDir, 'src', 'utils.ts'), [
      'export function upperCase(s: string): string {',
      '  return s.toUpperCase();',
      '}',
      '',
      'export function lowerCase(s: string): string {',
      '  return s.toLowerCase();',
      '}',
    ].join('\n'));

    // Create a file in a subdir that should be ignored
    await fs.mkdir(path.join(tmpDir, 'node_modules'));
    await fs.writeFile(path.join(tmpDir, 'node_modules', 'pkg.js'), 'hello');
  });

  afterEach(async () => {
    await removeTestTempDir(tmpDir);
  });

  it('finds matches across multiple files', async () => {
    const result = await searchFiles(tmpDir, 'hello');
    expect(result.totalMatches).toBeGreaterThan(0);
    expect(result.results.length).toBeGreaterThan(0);

    // Should find matches in hello.ts and readme.md
    const filePaths = result.results.map(r => r.filePath);
    expect(filePaths.some(f => f.includes('hello.ts'))).toBe(true);
    expect(filePaths.some(f => f.includes('readme.md'))).toBe(true);

    // Should NOT include node_modules
    expect(filePaths.some(f => f.includes('node_modules'))).toBe(false);
  });

  it('returns empty results for no matches', async () => {
    const result = await searchFiles(tmpDir, 'zyxwvutsrqp_no_match');
    expect(result.totalMatches).toBe(0);
    expect(result.results).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it('returns empty results for empty query', async () => {
    const result = await searchFiles(tmpDir, '');
    expect(result.totalMatches).toBe(0);
    expect(result.results).toEqual([]);
  });

  it('supports case-sensitive search', async () => {
    const insensitive = await searchFiles(tmpDir, 'Hello');
    const sensitive = await searchFiles(tmpDir, 'Hello', { caseSensitive: true });

    // Case-insensitive should find more or equal matches than case-sensitive
    expect(insensitive.totalMatches).toBeGreaterThanOrEqual(sensitive.totalMatches);
  });

  it('supports whole word matching', async () => {
    const allMatches = await searchFiles(tmpDir, 'Case');
    const wholeWord = await searchFiles(tmpDir, 'Case', { wholeWord: true });

    // "upperCase" and "lowerCase" contain "Case" but not as a whole word
    // wholeWord should find fewer or equal matches
    expect(wholeWord.totalMatches).toBeLessThanOrEqual(allMatches.totalMatches);
  });

  it('supports regex search', async () => {
    const result = await searchFiles(tmpDir, 'function\\s+\\w+', { regex: true });
    expect(result.totalMatches).toBeGreaterThan(0);
  });

  it('respects maxResults limit', async () => {
    const result = await searchFiles(tmpDir, 'e', { maxResults: 2 });
    expect(result.totalMatches).toBeLessThanOrEqual(2);
    expect(result.truncated).toBe(true);
  });

  it('matches contain line numbers and content', async () => {
    const result = await searchFiles(tmpDir, 'greeting');
    expect(result.results.length).toBeGreaterThan(0);

    const helloFile = result.results.find(r => r.filePath.includes('hello.ts'));
    expect(helloFile).toBeDefined();
    expect(helloFile!.matches.length).toBeGreaterThan(0);

    const firstMatch = helloFile!.matches[0];
    expect(firstMatch.line).toBeGreaterThan(0);
    expect(firstMatch.column).toBeGreaterThan(0);
    expect(firstMatch.length).toBeGreaterThan(0);
    expect(firstMatch.lineContent).toContain('greeting');
  });

  it('supports include globs', async () => {
    const result = await searchFiles(tmpDir, 'hello', {
      includeGlobs: ['*.md'],
    });

    const filePaths = result.results.map(r => r.filePath);
    // Should only find in .md files
    for (const fp of filePaths) {
      expect(fp.endsWith('.md')).toBe(true);
    }
  });

  it('supports exclude globs', async () => {
    const result = await searchFiles(tmpDir, 'hello', {
      excludeGlobs: ['*.md'],
    });

    const filePaths = result.results.map(r => r.filePath);
    // Should not find in .md files
    for (const fp of filePaths) {
      expect(fp.endsWith('.md')).toBe(false);
    }
  });

  it('truncates long lineContent to prevent IPC serialization overflow', async () => {
    // Create a file with a very long line (>500 chars)
    const longLine = 'x'.repeat(1000) + ' findme ' + 'y'.repeat(1000);
    await fs.writeFile(path.join(tmpDir, 'long-line.txt'), longLine);

    const result = await searchFiles(tmpDir, 'findme');
    const longFile = result.results.find(r => r.filePath.includes('long-line.txt'));
    expect(longFile).toBeDefined();
    expect(longFile!.matches.length).toBeGreaterThan(0);

    // lineContent should be truncated to 501 chars (500 + ellipsis)
    for (const match of longFile!.matches) {
      expect(match.lineContent.length).toBeLessThanOrEqual(501);
    }
  });

  it('does not truncate short lineContent', async () => {
    const result = await searchFiles(tmpDir, 'greeting');
    const helloFile = result.results.find(r => r.filePath.includes('hello.ts'));
    expect(helloFile).toBeDefined();

    for (const match of helloFile!.matches) {
      // Short lines should not have the ellipsis truncation marker
      expect(match.lineContent).not.toContain('…');
    }
  });

  it('uses reduced default max results (1000) to prevent large payloads', async () => {
    // Create many small files with matches
    const dir = path.join(tmpDir, 'many');
    await fs.mkdir(dir);
    for (let i = 0; i < 20; i++) {
      const lines = Array.from({ length: 100 }, (_, j) => `line ${j} match_token`);
      await fs.writeFile(path.join(dir, `file${i}.txt`), lines.join('\n'));
    }

    // Search without explicit maxResults — should use the default (1000)
    const result = await searchFiles(tmpDir, 'match_token');
    expect(result.totalMatches).toBeLessThanOrEqual(1000);
    expect(result.truncated).toBe(true);
  });

  // Clubhouse looks for ripgrep only in Unix places, so Windows always uses the search above.
  describe.skipIf(process.platform === 'win32')('with ripgrep', () => {
    let bin: string;
    let savedPath: string | undefined;

    /** Put an `rg` first on PATH that prints these lines and exits with this code. */
    async function ripgrepPrints(output: string, exitCode = 0): Promise<void> {
      await fs.writeFile(path.join(bin, 'out'), output);
      await fs.writeFile(path.join(bin, 'rg'), [
        '#!/bin/sh',
        '[ "$1" = "--version" ] && exit 0',
        `printf '%s\\n' "$@" > '${bin}/args'`,
        `cat '${bin}/out'`,
        `exit ${exitCode}`,
      ].join('\n'), { mode: 0o755 });
    }
    const matchLine = (file: string, lines: object, spans: Array<[number, number]>, line = 1) => JSON.stringify({
      type: 'match',
      data: { path: { text: path.join(tmpDir, file) }, lines, line_number: line, absolute_offset: 0, submatches: spans.map(([start, end]) => ({ start, end })) },
    }) + '\n';
    const summary = '{"data":{"stats":{"matches":0}},"type":"summary"}\n';
    const shown = ({ lineContent, column, length }: { lineContent: string; column: number; length: number }) =>
      lineContent.slice(column - 1, column - 1 + length);

    beforeEach(async () => {
      bin = await fs.mkdtemp(path.join(os.tmpdir(), 'search-rg-'));
      savedPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
    });

    afterEach(async () => {
      process.env.PATH = savedPath;
      await removeTestTempDir(bin);
    });

    it('groups matches by file, with paths relative to the searched folder', async () => {
      await ripgrepPrints([
        '{"type":"begin","data":{"path":{"text":"x"}}}\n',
        matchLine('hello.ts', { text: 'const greeting = "hello world";\n' }, [[18, 23]], 1),
        matchLine('hello.ts', { text: 'sayHello();\n' }, [[3, 8]], 5),
        matchLine('src/utils.ts', { text: '// hello, hello\n' }, [[3, 8], [10, 15]], 9),
        summary,
      ].join(''));
      const engines: string[] = [];
      const result = await searchFiles(tmpDir, 'hello', undefined, (engine) => engines.push(engine));

      expect(engines).toEqual(['rg']);
      expect(result).toEqual({
        totalMatches: 4,
        truncated: false,
        results: [
          { filePath: 'hello.ts', matches: [
            { line: 1, column: 19, length: 5, lineContent: 'const greeting = "hello world";' },
            { line: 5, column: 4, length: 5, lineContent: 'sayHello();' },
          ] },
          { filePath: 'src/utils.ts', matches: [
            { line: 9, column: 4, length: 5, lineContent: '// hello, hello' },
            { line: 9, column: 11, length: 5, lineContent: '// hello, hello' },
          ] },
        ],
      });
    });

    it('passes the search options on, and never reads the query as a flag', async () => {
      await ripgrepPrints(summary);
      await searchFiles(tmpDir, '--files', { caseSensitive: true, wholeWord: true, includeGlobs: ['*.ts'], excludeGlobs: ['*.test.ts'] });
      const args = (await fs.readFile(path.join(bin, 'args'), 'utf8')).trimEnd().split('\n');

      expect(args).toEqual(expect.arrayContaining(['--json', '--case-sensitive', '--word-regexp', '--fixed-strings', '*.ts', '!*.test.ts', '!**/node_modules/**']));
      expect(args).not.toContain('--ignore-case');
      expect(args.slice(-3)).toEqual(['--', '--files', tmpDir]);

      await searchFiles(tmpDir, 'a.c', { regex: true });
      const regexArgs = (await fs.readFile(path.join(bin, 'args'), 'utf8')).split('\n');
      expect(regexArgs).toContain('--ignore-case');
      expect(regexArgs).not.toContain('--fixed-strings');
    });

    it('counts characters, not bytes, on a line with accents and emoji', async () => {
      // Offsets as ripgrep 14.1.1 prints them for this line.
      await ripgrepPrints(matchLine('uni.ts', { text: 'const café = "hello"; // 🎉 hello\n' }, [[15, 20], [31, 36]]));
      const { results: [{ matches }] } = await searchFiles(tmpDir, 'hello');

      expect(matches.map(({ column, length }) => ({ column, length }))).toEqual([{ column: 15, length: 5 }, { column: 29, length: 5 }]);
      expect(matches.map(shown)).toEqual(['hello', 'hello']);
    });

    it('measures matches that themselves hold accents in characters', async () => {
      await ripgrepPrints(matchLine('uni.ts', { text: 'un café, deux cafés\n' }, [[3, 8], [15, 20]]));
      const { results: [{ matches }] } = await searchFiles(tmpDir, 'café');
      expect(matches.map(({ column, length }) => ({ column, length }))).toEqual([{ column: 4, length: 4 }, { column: 15, length: 4 }]);
      expect(matches.map(shown)).toEqual(['café', 'café']);
    });

    it('is not thrown off by an empty match inside a character', async () => {
      // What ripgrep prints for the pattern (hello)? on this line: é is two bytes, with a match before each.
      await ripgrepPrints(matchLine('uni.ts', { text: 'é hello\n' }, [[0, 0], [1, 1], [2, 2], [3, 8]]));
      const { results: [{ matches }] } = await searchFiles(tmpDir, '(hello)?', { regex: true });
      expect(matches[3]).toMatchObject({ column: 3, length: 5 });
      expect(shown(matches[3])).toBe('hello');
    });

    it('shows a line that is not UTF-8', async () => {
      await ripgrepPrints(matchLine('latin.txt', { bytes: Buffer.from('caf\u00e9 hello\n', 'latin1').toString('base64') }, [[5, 10]]));
      const { results: [{ matches: [match] }] } = await searchFiles(tmpDir, 'hello');
      expect(match.lineContent).toBe('caf\ufffd hello');
      expect(shown(match)).toBe('hello');
    });

    it('keeps the matches it found when a folder could not be read', async () => {
      await ripgrepPrints(matchLine('hello.ts', { text: 'hello\n' }, [[0, 5]]) + summary, 2);
      await expect(searchFiles(tmpDir, 'hello')).resolves.toMatchObject({ totalMatches: 1, truncated: false });
    });

    it('fails when the searched folder is missing, though ripgrep then prints its summary too', async () => {
      await ripgrepPrints(summary, 2);
      await expect(searchFiles(path.join(tmpDir, 'gone'), 'hello')).rejects.toMatchObject({ code: 2 });
      await expect(searchFiles(tmpDir, 'hello')).resolves.toEqual({ results: [], totalMatches: 0, truncated: false });
    });

    it('finds nothing when no file matches', async () => {
      await ripgrepPrints(summary, 1);
      await expect(searchFiles(tmpDir, 'hello')).resolves.toEqual({ results: [], totalMatches: 0, truncated: false });
    });

    it('fails on a pattern ripgrep refuses', async () => {
      await ripgrepPrints('', 2);
      await expect(searchFiles(tmpDir, '(', { regex: true })).rejects.toMatchObject({ code: 2 });
    });

    it('stops at maxResults', async () => {
      await ripgrepPrints(matchLine('a.ts', { text: 'x x x\n' }, [[0, 1], [2, 3], [4, 5]]) + matchLine('b.ts', { text: 'x\n' }, [[0, 1]]));
      const result = await searchFiles(tmpDir, 'x', { maxResults: 2 });
      expect(result).toMatchObject({ totalMatches: 2, truncated: true });
      expect(result.results.map((file) => file.filePath)).toEqual(['a.ts']);
    });

    it('leaves out a file whose matches all fall past maxResults', async () => {
      await ripgrepPrints(matchLine('a.ts', { text: 'x x\n' }, [[0, 1], [2, 3]]) + matchLine('b.ts', { text: 'x\n' }, [[0, 1]]));
      const result = await searchFiles(tmpDir, 'x', { maxResults: 2 });
      expect(result).toMatchObject({ totalMatches: 2, truncated: true });
      expect(result.results.map((file) => file.filePath)).toEqual(['a.ts']);
    });

    it('fails when a single line is more than it can hold', async () => {
      await ripgrepPrints(matchLine('min.js', { text: 'hello'.repeat(2.2 * 1024 * 1024) }, [[0, 5]]));
      await expect(searchFiles(tmpDir, 'hello')).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    });

    it('returns what arrived when ripgrep prints more than it can hold', async () => {
      const line = matchLine('hello.ts', { text: 'hello '.repeat(4000) + '\n' }, [[0, 5]]);
      await ripgrepPrints(line.repeat(Math.ceil((11 * 1024 * 1024) / line.length)));
      const result = await searchFiles(tmpDir, 'hello');
      expect(result.truncated).toBe(true);
      expect(result.totalMatches).toBeGreaterThan(100);
      expect(result.totalMatches).toBeLessThan(1000);
    });
  });
});
