import * as path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs') });
const ruleId = 'clubhouse-telemetry/catch-must-report';
const scope = 'src/main/services/helper-ownership';
const swallowed = 'export function probe(run: () => void) { try { run(); } catch {} }';

async function lint(code: string, relativePath: string) {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, relativePath) });
  expect(result.fatalErrorCount).toBe(0);
  return result.messages.filter((message) => message.ruleId === ruleId);
}

describe('helper ownership catch reporting through the actual flat config', () => {
  it.each([
    'helper-tap-watcher.ts',
    'owner-delivery.ts',
    'owner-inbox.ts',
    'index.ts',
    'future/nested/__catch_scope_probe.ts',
  ])('rejects a swallowed catch at error severity in %s', async (file) => {
    const relativePath = `${scope}/${file}`;
    const config = await eslint.calculateConfigForFile(path.join(root, relativePath));
    expect(config.rules[ruleId]).toEqual([2]);
    expect(await lint(swallowed, relativePath)).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity: 2 }),
    ]);
  });

  it.each([
    'src/main/services/helper-ownership-extra/__catch_scope_probe.ts',
    'src/main/services/helper-owner/__catch_scope_probe.ts',
    'src/main/services/clubhouse-mcp-extra/__catch_scope_probe.ts',
    'src/main/services/__catch_scope_probe.ts',
  ])('enforces the rest of src/main/services at error severity in %s', async (file) => {
    const config = await eslint.calculateConfigForFile(path.join(root, file));
    expect(config.rules[ruleId]).toEqual([2]);
    expect(await lint(swallowed, file)).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity: 2 }),
    ]);
  });

  it.each([
    'src/main/services/helper-__catch_scope_probe.ts',
    'src/main/services/agent-__catch_scope_probe.ts',
    'src/main/services/orchestration-__catch_scope_probe.ts',
    'src/main/services/delete-__catch_scope_probe.ts',
    'src/main/services/__test-utils__/__catch_scope_probe.ts',
  ])('keeps held root surfaces at warn until #6900/#6913 land: %s', async (file) => {
    const config = await eslint.calculateConfigForFile(path.join(root, file));
    expect(config.rules[ruleId]).toEqual([1]);
    expect(await lint(swallowed, file)).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity: 1 }),
    ]);
  });

  it.each([
    'export function probe(run: () => void) { try { run(); } catch (error) { throw error; } }',
    'export function probe(run: () => void, tel: { exception(error: unknown): void }) { try { run(); } catch (error) { tel.exception(error); } }',
    'export function probe(run: () => void, reportMainProcessError: (error: unknown) => void) { try { run(); } catch (error) { reportMainProcessError(error); } }',
    'export function probe(run: () => void) { try { run(); } catch { /* telemetry-exempt: expected optional lookup fallback */ } }',
    'export function probe(run: () => void) { try { run(); } /* telemetry-exempt: expected optional lookup fallback */ catch {} }',
  ])('retains existing reporting, rethrow and justified-exemption semantics: %s', async (code) => {
    expect(await lint(code, `${scope}/__catch_scope_probe.ts`)).toEqual([]);
  });

  it.each([
    'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }',
    "export function probe(run: () => void, appLog: (...args: unknown[]) => void) { try { run(); } catch (error) { appLog('core:test', 'warn', error); } }",
    'export function probe(run: () => void) { try { run(); } catch (error) { queueMicrotask(() => { throw error; }); } }',
    'export function probe(run: () => void) { try { run(); } catch { /* telemetry-exempt: */ } }',
  ])('preserves refusal controls without broadening accepted reporters: %s', async (code) => {
    expect(await lint(code, `${scope}/nested/__catch_scope_probe.ts`)).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity: 2 }),
    ]);
  });

  it.each([
    `${scope}/helper-tap-watcher.test.ts`,
    `${scope}/owner-delivery.test.ts`,
    `${scope}/nested/__catch_scope_probe.test.ts`,
    'src/main/telemetry/__catch_scope_probe.ts',
    'src/renderer/telemetry/__catch_scope_probe.ts',
  ])('keeps tests and telemetry pipelines outside the ratchet: %s', async (file) => {
    const config = await eslint.calculateConfigForFile(path.join(root, file));
    expect(config.rules[ruleId]).toBeUndefined();
    expect(await lint(swallowed, file)).toEqual([]);
  });
});
