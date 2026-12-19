import * as path from 'node:path';
import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import { annexRequestBoundary } from '../eslint-rules/annex-request-boundary.mjs';

const ruleId = 'clubhouse-annex/annex-request-boundary';
const targets = ['annex-client.ts', 'annex-client-extra.ts', 'annex-startup-probe.ts'];
const modules = ['http', 'https', 'node:http', 'node:https'];
const forbidden = modules.flatMap(source => [
  `import transport from '${source}';`,
  `import { request } from "${source}";`,
  `import * as transport from '${source}';`,
  `import '${source}';`,
  `import { type ClientRequest, request } from '${source}';`,
  `const transport = require('${source}');`,
  `require('${source}').get('/');`,
  `const { request } = require('${source}');`,
  `import transport = require('${source}');`,
  `void import('${source}');`,
  `void import(\`${source}\`);`,
  `require(\`${source}\`).get('/');`,
  `export { request } from '${source}';`,
  `export * from '${source}';`,
  `export * as transport from '${source}';`,
  `export { type ClientRequest, request } from '${source}';`,
]);
const allowed = modules.flatMap(source => [
  `import type * as transport from '${source}';`,
  `import type { ClientRequest } from '${source}';`,
  `import { type ClientRequest } from '${source}';`,
  `import type transport = require('${source}');`,
  `export type { ClientRequest } from '${source}';`,
  `export { type ClientRequest } from '${source}';`,
  `export type * from '${source}';`,
  `type Request = import('${source}').ClientRequest;`,
]);

function lint(code: string, filename: string) {
  return new Linter().verify(code, [{
    files: ['**/annex-client*.ts', '**/annex-startup-probe.ts'],
    ignores: ['**/*.test.ts'],
    languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
    plugins: { 'clubhouse-annex': { rules: { 'annex-request-boundary': annexRequestBoundary } } },
    rules: { [ruleId]: 'error' },
  }, { files: ['**/*.ts'], languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' } }], { filename });
}

describe('Annex request transport import boundary', () => {
  describe.each(targets)('%s', filename => {
    it.each(forbidden)('rejects %s', code => {
      expect(lint(code, filename)).toEqual([
        expect.objectContaining({ ruleId, severity: 2, messageId: 'transportImport' }),
      ]);
    });
    it.each([...allowed, "import * as net from 'net';", "import { startupStatusGet } from './annex-request';"])('allows %s', code => {
      expect(lint(code, filename)).toEqual([]);
    });
  });

  it.each(['annex-request.ts', 'annex-client.test.ts', 'annex-client-extra.test.ts', 'annex-startup-probe.test.ts'])('allows transport imports in %s', filename => {
    for (const code of forbidden) expect(lint(code, filename)).toEqual([]);
  });

  it('enforces the actual config without replacing global import restrictions', async () => {
    const root = path.resolve(__dirname, '..');
    const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs') });
    for (const filename of targets) {
      const filePath = path.join(root, 'src/main/services', filename);
      for (const code of forbidden) {
        const [result] = await eslint.lintText(code, { filePath });
        expect(result.fatalErrorCount).toBe(0);
        expect(result.messages.filter(message => message.ruleId === ruleId)).toEqual([
          expect.objectContaining({ severity: 2, messageId: 'transportImport' }),
        ]);
      }
      for (const code of allowed) {
        const [result] = await eslint.lintText(code, { filePath });
        expect(result.fatalErrorCount).toBe(0);
        expect(result.messages.filter(message => message.ruleId === ruleId)).toEqual([]);
      }
      const [globalRestriction] = await eslint.lintText("import * as api from '@opentelemetry/api';", { filePath });
      expect(globalRestriction.messages).toContainEqual(expect.objectContaining({ ruleId: 'no-restricted-imports', severity: 2 }));
    }
    for (const filename of ['annex-request.ts', 'annex-client.test.ts', 'annex-startup-probe.test.ts']) {
      const config = await eslint.calculateConfigForFile(path.join(root, 'src/main/services', filename));
      expect(config.rules[ruleId]).toBeUndefined();
    }
  });
});
