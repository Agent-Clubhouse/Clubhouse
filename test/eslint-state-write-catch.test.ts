import * as path from 'node:path';
import { ESLint, RuleTester } from 'eslint';
import { describe, expect, it } from 'vitest';
import { stateWriteCatch } from '../eslint-rules/state-write-catch.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const ruleId = 'clubhouse-state/state-write-catch';
const telemetryRuleId = 'clubhouse-telemetry/catch-must-report';
const tester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: 'module' } });

const fsp = "import * as fsp from 'fs/promises';\n";
const unhandled = [{ messageId: 'unhandled' }];
const lf = "import { logFailure } from './log-failure';\n";

tester.run('state-write-catch', stateWriteCatch as never, {
  valid: [
    // Handled.
    `${fsp}try { await fsp.writeFile(p, d); } catch (e) { throw e; }`,
    `${fsp}try { await fsp.unlink(p); } catch { appLog('ns', 'warn', 'Remove failed'); }`,
    `${fsp}try { await fsp.unlink(p); } catch (e) { if (e.code !== 'ENOENT') appLog('ns', 'error', 'Remove failed'); }`,
    `${fsp}try { await fsp.rename(a, b); } catch (e) { tel.exception(e); }`,
    `${fsp}try { await fsp.rm(p); } catch (e) { reportMainProcessError(e, 'uncaught'); }`,
    // No supported write.
    `${fsp}try { await fsp.readFile(p); } catch {}`,
    `${fsp}try { run(); } catch { await fsp.rm(p); }`,
    'try { await store.rename(a, b); await writeFile(p, d); } catch {}',
    "import { writeFile } from './reports';\ntry { await writeFile(p, d); } catch {}",
    "import fs from 'fs';\ntry { await fs[promises].rm(p); } catch {}",
    // The failure does not land in this catch.
    `${fsp}try { void fsp.rm(p); } catch {}`,
    `${fsp}async function f() { try { return fsp.rm(p); } catch {} }`,
    `${fsp}try { await fsp.rm(p).catch(ignore); } catch {}`,
    "import * as fs from 'fs';\ntry { fs.unlink(p, done); } catch {}",
    `${fsp}try { queue(async () => { await fsp.rm(p); }); } catch {}`,
    `${fsp}try { try { await fsp.rm(p); } catch { appLog('ns', 'warn', 'Remove failed'); } await next(); } catch {}`,
    // logFailure from log-failure logs at warn by default.
    `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e); }`,
    `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e, { p }); }`,
    `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e, {}, undefined); }`,
    `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e, {}, void 0); }`,
    `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e, {}, 'warn'); }`,
    `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e, {}, 'error'); }`,
    `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e, {}, 'fatal'); }`,
    `${fsp}import { logFailure as lf } from './log-failure';\ntry { await fsp.unlink(p); } catch (e) { lf('ns', 'Remove failed', e); }`,
    `${fsp}import { logFailure } from '../services/log-failure';\ntry { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e); }`,
  ],
  invalid: [
    { code: `${fsp}try { await fsp.writeFile(p, d); } catch {}`, errors: unhandled },
    // Comments, quieter levels and the console do not count.
    { code: `${fsp}try { await fsp.writeFile(p, d); } catch { /* telemetry-exempt: best effort */ }`, errors: unhandled },
    { code: `${fsp}try { await fsp.unlink(p); } catch { appLog('ns', 'info', 'Remove failed'); }`, errors: unhandled },
    { code: `${fsp}try { await fsp.unlink(p); } catch (e) { console.error(e); }`, errors: unhandled },
    // Handling that does not run for this error.
    { code: `${fsp}try { await fsp.rm(p); } catch (e) { later(() => { throw e; }); }`, errors: unhandled },
    { code: `${fsp}try { await fsp.rm(p); } catch { try { run(); } catch { appLog('ns', 'warn', 'Run failed'); } }`, errors: unhandled },
    // Supported imports.
    { code: "import { unlink as remove } from 'node:fs/promises';\ntry { await remove(p); } catch {}", errors: unhandled },
    { code: "import * as fs from 'node:fs';\ntry { fs.renameSync(a, b); } catch {}", errors: unhandled },
    { code: "import { rmSync } from 'fs';\ntry { rmSync(p); } catch {}", errors: unhandled },
    { code: "import fs from 'fs';\ntry { await fs.promises.truncate(p); } catch {}", errors: unhandled },
    { code: "import { promises as files } from 'fs';\ntry { await files.copyFile(a, b); } catch {}", errors: unhandled },
    // A nested catch or finally throws past its own try.
    { code: `${fsp}try { try { await next(); } catch { await fsp.rm(p); } } catch {}`, errors: unhandled },
    { code: `${fsp}try { try { await next(); } catch {} finally { await fsp.rm(p); } } catch {}`, errors: unhandled },
    // The inner catch passes the write's error on, so the outer catch receives it.
    { code: `${fsp}try { try { await fsp.rm(p); } catch (e) { throw e; } } catch {}`, errors: unhandled },
    // Awaited on return, through try/finally, and after a handled read.
    { code: `${fsp}async function f() { try { return await fsp.appendFile(p, d); } catch { return null; } }`, errors: unhandled },
    { code: `${fsp}try { try { await fsp.cp(a, b); } finally { done(); } } catch {}`, errors: unhandled },
    { code: `${fsp}try { try { await fsp.readFile(p); } catch {} await fsp.writeFile(p, d); } catch {}`, errors: unhandled },
    // logFailure below warn, at a level not known here, spread, or not the log-failure import.
    { code: `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e, {}, 'debug'); }`, errors: unhandled },
    { code: `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e, {}, 'info'); }`, errors: unhandled },
    { code: `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e, {}, level); }`, errors: unhandled },
    { code: `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', ...rest); }`, errors: unhandled },
    { code: `${fsp}${lf}try { await fsp.unlink(p); } catch (e) { logFailure(...args, 'warn'); }`, errors: unhandled },
    { code: `${fsp}function logFailure() {}\ntry { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e); }`, errors: unhandled },
    { code: `${fsp}${lf}async function f(logFailure) { try { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e); } }`, errors: unhandled },
    { code: `${fsp}import { logFailure } from './other-logger';\ntry { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e); }`, errors: unhandled },
    { code: `${fsp}import logFailure from './log-failure';\ntry { await fsp.unlink(p); } catch (e) { logFailure('ns', 'Remove failed', e); }`, errors: unhandled },
  ],
});

describe('state-write catches through the actual flat config', () => {
  const root = path.resolve(__dirname, '..');
  const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs') });
  const probe = (comment: string) => `import * as fs from 'fs/promises';
export async function probe(file: string) { try { await fs.unlink(file); } catch { ${comment} } }`;
  const exempt = '/* telemetry-exempt: probe */';

  async function lint(code: string, relativePath: string) {
    const [result] = await eslint.lintText(code, { filePath: path.join(root, relativePath) });
    expect(result.fatalErrorCount).toBe(0);
    return result.messages
      .filter(message => message.ruleId === ruleId || message.ruleId === telemetryRuleId)
      .map(message => [message.ruleId, message.severity])
      .sort();
  }

  const enforcedFiles: ReadonlyArray<readonly [string, 1 | 2]> = [
    ['src/main/services/auto-update-service.ts', 2],
    ['src/main/services/dispatcher/dispatcher-memory-migration.ts', 2],
    ['src/main/services/dispatcher/dispatcher-memory.ts', 2],
    ['src/main/services/dispatcher/dispatcher-news.ts', 2],
    ['src/main/services/agent-runtime/chat-transcript-retention.ts', 2],
    ['src/main/services/dispatcher/dispatcher-service.ts', 2],
    ['src/main/services/plugin-storage.ts', 2],
    ['src/main/services/annex-identity.ts', 2],
    ['src/main/services/usage-attribution-store.ts', 2],
    ['src/main/services/agent-ids.ts', 2],
    ['src/main/services/project-store.ts', 2],
    ['src/main/services/agent-settings-service.ts', 2],
    ['src/main/services/local-excludes.ts', 2],
    ['src/main/services/config-pipeline.ts', 2],
    ['src/main/services/git-changes.ts', 2],
    ['src/main/services/marketplace-service.ts', 2],
    ['src/main/util/state-file-backup.ts', 2],
  ];

  it.each(enforcedFiles)(
    'enforces at error severity in %s while keeping telemetry severity %s unchanged', async (file, telemetrySeverity) => {
      expect(await lint(probe(''), file)).toEqual([[ruleId, 2], [telemetryRuleId, telemetrySeverity]]);
      expect(await lint(probe(exempt), file)).toEqual([[ruleId, 2]]);
    });

  it.each(enforcedFiles.map(([file]) => file))(
    'lints real file %s with zero state-write-catch findings', async file => {
      const [result] = await eslint.lintFiles([path.join(root, file)]);
      expect(result.fatalErrorCount).toBe(0);
      expect(result.messages.filter(message => message.ruleId === ruleId)).toEqual([]);
    });

  it.each([
    ['a parameter shadowing the fs import', `import * as fs from 'fs/promises';
export async function probe(fs: { unlink(file: string): Promise<void> }, file: string) {
  try { await fs.unlink(file); } catch {}
}`],
    ['a TypeScript import-equals binding', `import fs = require('fs');
export function probe(file: string) { try { fs.unlinkSync(file); } catch {} }`],
  ])('does not treat %s as the fs module', async (_label, code) => {
    expect(await lint(code, 'src/main/services/plugin-storage.ts')).toEqual([[telemetryRuleId, 2]]);
  });

  it.each([
    'src/main/__state_write_probe.ts',
    'src/main/chat/__state_write_probe.ts',
    'src/main/ipc/__state_write_probe.ts',
    'src/main/orchestrators/__state_write_probe.ts',
    'src/main/services/asset-catalog/store.ts',
    'src/main/services/clubhouse-mcp/__state_write_probe.ts',
    'src/main/services/remote-mcp/__state_write_probe.ts',
    'src/main/services/scribe/__state_write_probe.ts',
    'src/main/services/voice/nested/__state_write_probe.ts',
    'src/main/services/__state_write_probe.ts',
    'src/main/services/dispatcher/__state_write_probe.ts',
    'src/main/services/dispatcher/nested/__state_write_probe.ts',
    'src/main/util/__state_write_probe.ts',
  ])('enforces at error severity in promoted tree file %s', async file => {
    expect(await lint(probe(''), file)).toEqual([[ruleId, 2], [telemetryRuleId, 2]]);
    expect(await lint(probe(exempt), file)).toEqual([[ruleId, 2]]);
  });

  it('is not enabled in src/main/telemetry', async () => {
    const file = 'src/main/telemetry/__state_write_probe.ts';
    expect((await lint(probe(''), file)).filter(([id]) => id === ruleId)).toEqual([]);
    expect(await lint(probe(exempt), file)).toEqual([]);
  });

  it.each([
    ['src/main/services/helper-granted-level.ts', 2],
  ])('is not enabled in explicitly ignored file %s, held for an open PR, where the telemetry severity is unchanged', async (file, severity) => {
    expect(await lint(probe(''), file)).toEqual([[telemetryRuleId, severity]]);
    expect(await lint(probe(exempt), file)).toEqual([]);
  });

  it.each([
    'src/main/services/dispatcher/dispatcher-memory.test.ts',
    'src/main/services/dispatcher/dispatcher-news.test.ts',
    'src/main/ipc/__state_write_probe.test.ts',
  ])('is not enabled in test file %s', async file => {
    expect(await lint(probe(''), file)).toEqual([]);
    expect(await lint(probe(exempt), file)).toEqual([]);
  });
});
