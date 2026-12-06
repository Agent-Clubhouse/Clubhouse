import * as path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs') });
const ruleId = 'clubhouse-telemetry/catch-must-report';
const swallowed = 'export function probe(run: () => void) { try { run(); } catch {} }';

async function lint(code: string, relativePath: string) {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, relativePath) });
  expect(result.fatalErrorCount).toBe(0);
  return result.messages.filter(message => message.ruleId === ruleId);
}

describe('catch reporting through the actual flat config', () => {
  it.each([
    ['src/renderer/components/__catch_scope_probe.ts', 2],
    ['src/renderer/components/__catch_scope_probe.tsx', 2],
    ['src/renderer/components/new/subtree/__catch_scope_probe.ts', 2],
    ['src/renderer/components/new/subtree/__catch_scope_probe.tsx', 2],
    ['src/renderer/chrome/__catch_scope_probe.tsx', 2],
    ['src/main/services/__catch_scope_probe.ts', 1],
    ['src/renderer/features/__catch_scope_probe.tsx', 1],
  ] as const)('enforces %s at inherited severity %s', async (file, severity) => {
    const config = await eslint.calculateConfigForFile(path.join(root, file));
    expect(config.rules[ruleId]).toEqual([severity]);
    expect(await lint(swallowed, file)).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity }),
    ]);
  });

  it.each([
    'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }',
    'export function probe(run: () => void) { try { run(); } catch (error) { queueMicrotask(() => { throw error; }); } }',
    'export function probe(run: () => void) { try { run(); } catch { /* telemetry-exempt: */ } }',
  ])('keeps existing refusal semantics in the new strict scope: %s', async code => {
    expect(await lint(code, 'src/renderer/components/__catch_scope_probe.tsx')).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity: 2 }),
    ]);
  });

  it.each([
    'export function probe(run: () => void) { try { run(); } catch (error) { throw error; } }',
    'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }',
    'export function probe(run: () => void) { try { run(); } catch (error) { tel.exception(error); } }',
    'export function probe(run: () => void) { try { run(); } catch { /* telemetry-exempt: the optional probe has no result */ return false; } }',
  ])('retains existing reporting and exemption semantics: %s', async code => {
    expect(await lint(code, 'src/renderer/components/__catch_scope_probe.tsx')).toEqual([]);
  });

  it.each([
    'src/renderer/components/__catch_scope_probe.test.ts',
    'src/renderer/components/nested/__catch_scope_probe.test.tsx',
    'src/renderer/chrome/__catch_scope_probe.test.tsx',
    'src/main/services/__catch_scope_probe.test.ts',
    'src/renderer/features/__catch_scope_probe.test.tsx',
    'src/main/telemetry/__catch_scope_probe.ts',
    'src/renderer/telemetry/__catch_scope_probe.ts',
    'src/renderer/utils/__catch_scope_probe.ts',
  ])('preserves existing test, pipeline and unrelated-tree exclusions: %s', async file => {
    const config = await eslint.calculateConfigForFile(path.join(root, file));
    expect(config.rules[ruleId]).toBeUndefined();
    expect(await lint(swallowed, file)).toEqual([]);
  });

  it('keeps the existing component privacy exemptions valid without runtime changes', async () => {
    const [result] = await eslint.lintFiles([path.join(root, 'src/renderer/components/HtmlPreview.tsx')]);
    expect(result.fatalErrorCount).toBe(0);
    expect(result.messages.filter(message => message.ruleId === ruleId)).toEqual([]);
  });
});
