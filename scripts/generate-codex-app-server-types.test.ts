/**
 * Behavioral fixtures for scripts/generate-codex-app-server-types.mjs (#4715):
 * - Strict closure name resolution and type-reference semantics (catching
 *   TS2305/TS2304 cases that `skipLibCheck: true` masks inside `.d.ts` files).
 * - Full-repo consumer discovery including `e2e/fixtures/`, `e2e/`, `scripts/`,
 *   and `test/` as sole roots.
 * - Type-only guard, LF normalization, runtime method metadata, and full
 *   TypeScript compiler semantic check (`skipLibCheck: false`) on the
 *   committed `codex-protocol/generated/` declaration closure.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..');
const GENERATED_DIR = path.join(REPO_ROOT, 'src', 'main', 'orchestrators', 'adapters', 'codex-protocol', 'generated');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function makeFixtureRepo(rawFiles: Record<string, string>, repoFiles: Record<string, string>) {
  const base = makeTempDir('codex-gen-fixture-');
  const rawOutDir = path.join(base, 'raw');
  const rootDir = path.join(base, 'repo');
  const generatedDir = path.join(rootDir, 'src', 'main', 'orchestrators', 'adapters', 'codex-protocol', 'generated');
  fs.mkdirSync(rawOutDir, { recursive: true });
  fs.mkdirSync(rootDir, { recursive: true });
  writeTree(rawOutDir, rawFiles);
  writeTree(rootDir, repoFiles);
  return { rawOutDir, rootDir, generatedDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('codex app-server protocol generator', () => {
  describe('B1: strict closure name resolution and type semantics', () => {
    it('rejects a missing imported export from an existing generated module', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const fixture = makeFixtureRepo(
        {
          'Foo.ts': [
            'import type { Missing } from "./Bar";',
            'export type Foo = { bar: Missing };',
            '',
          ].join('\n'),
          'Bar.ts': 'export type Bar = { ok: boolean };\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Foo } from "./generated/Foo";\n',
        },
      );

      expect(() => buildPrunedBindings(fixture)).toThrow(/Missing imported export 'Missing'/);
    });

    it('rejects a missing named re-export from an existing generated module', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const fixture = makeFixtureRepo(
        {
          'Barrel.ts': 'export type { Missing as Renamed } from "./Bar";\n',
          'Bar.ts': 'export type Bar = { ok: boolean };\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Renamed } from "./generated/Barrel";\n',
        },
      );

      expect(() => buildPrunedBindings(fixture)).toThrow(/Missing re-export 'Missing'/);
    });

    it('rejects a missing export imported directly by a consumer', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const fixture = makeFixtureRepo(
        {
          'Bar.ts': 'export type Bar = { ok: boolean };\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Missing } from "./generated/Bar";\n',
        },
      );

      expect(() => buildPrunedBindings(fixture)).toThrow(/imports missing export 'Missing'/);
    });

    it('rejects an unresolved type reference inside a generated module', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const fixture = makeFixtureRepo(
        {
          'Foo.ts': 'export type Foo = { items: Array<UnresolvedType> };\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Foo } from "./generated/Foo";\n',
        },
      );

      expect(() => buildPrunedBindings(fixture)).toThrow(/Unresolved type reference 'UnresolvedType'/);
    });

    it('rejects an unresolved namespace member and inline import member', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const nsFixture = makeFixtureRepo(
        {
          'Foo.ts': [
            'import type * as BarNs from "./Bar";',
            'export type Foo = BarNs.Missing;',
            '',
          ].join('\n'),
          'Bar.ts': 'export type Bar = string;\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Foo } from "./generated/Foo";\n',
        },
      );
      expect(() => buildPrunedBindings(nsFixture)).toThrow(/Unresolved namespace member 'BarNs\.Missing'/);

      const inlineFixture = makeFixtureRepo(
        {
          'Foo.ts': 'export type Foo = import("./Bar").Missing;\n',
          'Bar.ts': 'export type Bar = string;\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Foo } from "./generated/Foo";\n',
        },
      );
      expect(() => buildPrunedBindings(inlineFixture)).toThrow(/Unresolved inline import member 'Missing'/);
    });

    it('rejects unsupported template literal types and typeof queries before token loss', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const templateFixture = makeFixtureRepo(
        {
          'Foo.ts': 'export type Foo<T> = T extends string ? `x-${Missing}` : never;\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Foo } from "./generated/Foo";\n',
        },
      );
      expect(() => buildPrunedBindings(templateFixture)).toThrow(/Unsupported template literal type/);

      const typeofFixture = makeFixtureRepo(
        {
          'Foo.ts': 'export type Foo = typeof MissingValue;\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Foo } from "./generated/Foo";\n',
        },
      );
      expect(() => buildPrunedBindings(typeofFixture)).toThrow(/Unsupported 'typeof' type query/);
    });

    it('fails closed on unknown, malformed, or unconsumed syntax inside generated bindings', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const trailingFixture = makeFixtureRepo(
        {
          'Foo.ts': 'export type Foo = string ExtraToken;\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Foo } from "./generated/Foo";\n',
        },
      );
      expect(() => buildPrunedBindings(trailingFixture)).toThrow(/unexpected trailing syntax/i);

      const unknownMemberFixture = makeFixtureRepo(
        {
          'Foo.ts': 'export type Foo = { @broken };\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Foo } from "./generated/Foo";\n',
        },
      );
      expect(() => buildPrunedBindings(unknownMemberFixture)).toThrow(/Unsupported object\/interface member syntax/);

      const declareConstFixture = makeFixtureRepo(
        {
          'Foo.ts': 'export declare const Foo: MissingType;\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Foo } from "./generated/Foo";\n',
        },
      );
      expect(() => buildPrunedBindings(declareConstFixture)).toThrow(/Unsupported 'export declare const'/);
    });

    it('validates the entire committed codex-protocol/generated corpus with fail-closed zero-dependency checks', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const result = buildPrunedBindings({
        rawOutDir: GENERATED_DIR,
        rootDir: REPO_ROOT,
        generatedDir: GENERATED_DIR,
      });
      expect(result.expectedFiles.size).toBe(result.totalRawCount);
      expect(result.expectedFiles.size).toBeGreaterThan(0);
      expect(result.consumerFiles).toEqual([
        'src/main/orchestrators/adapters/codex-protocol/__fixtures__/app-server-session.ts',
        'src/main/orchestrators/adapters/codex-protocol/index.ts',
      ]);
    });

    it('accepts valid re-exports, aliases, generics, mapped types, recursive types, and property keys', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const fixture = makeFixtureRepo(
        {
          'JsonValue.ts':
            'export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]?: JsonValue } | null;\n',
          'v2/Leaf.ts': 'export type Leaf = { UnimportedPropName: string; count: 42n | -1 };\n',
          'v2/Reexport.ts': 'export type { Leaf as AliasedLeaf } from "./Leaf";\n',
          'v2/index.ts': 'export * from "./Reexport";\n',
          'Root.ts': [
            'import type { JsonValue as JV } from "./JsonValue";',
            'import type * as V2 from "./v2";',
            'export type Box<T> = { value: T; meta: JV; leaf: V2.AliasedLeaf };',
            '',
          ].join('\n'),
          'Unused.ts': 'export type Unused = string;\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts':
            'export type { Box } from "./generated/Root";\n',
        },
      );

      const result = buildPrunedBindings(fixture);
      expect([...result.expectedFiles.keys()].sort()).toEqual([
        'JsonValue.d.ts',
        'Root.d.ts',
        'v2/Leaf.d.ts',
        'v2/Reexport.d.ts',
        'v2/index.d.ts',
      ]);
    });

    it('compiles the committed codex-protocol/generated closure with zero diagnostics under skipLibCheck: false', async () => {
      const { listFiles } = await import('./generate-codex-app-server-types.mjs');
      const relFiles: string[] = listFiles(GENERATED_DIR).sort();
      expect(relFiles.length).toBeGreaterThan(0);
      expect(relFiles.every((f: string) => f.endsWith('.d.ts'))).toBe(true);

      const absFiles = relFiles.map((f: string) => path.join(GENERATED_DIR, f));
      for (const moduleResolution of [ts.ModuleResolutionKind.Node10, ts.ModuleResolutionKind.Bundler]) {
        const program = ts.createProgram(absFiles, {
          target: ts.ScriptTarget.ES2020,
          module: moduleResolution === ts.ModuleResolutionKind.Bundler ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS,
          moduleResolution,
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          types: [],
        });
        const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => ({
          file: d.file ? path.relative(REPO_ROOT, d.file.fileName) : '<global>',
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        }));
        expect(diagnostics).toEqual([]);
      }
    });
  });

  describe('B2: consumer discovery across tracked source roots', () => {
    const rawTree = {
      'Needed.ts': 'import type { Dep } from "./Dep";\nexport type Needed = { dep: Dep };\n',
      'Dep.ts': 'export type Dep = string;\n',
      'Unused.ts': 'export type Unused = number;\n',
    };

    it('discovers a sole consumer under e2e/fixtures/', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const fixture = makeFixtureRepo(rawTree, {
        'e2e/fixtures/codex-sample.ts':
          'export type { Needed } from "../../src/main/orchestrators/adapters/codex-protocol/generated/Needed";\n',
      });

      const result = buildPrunedBindings(fixture);
      expect(result.consumerFiles).toEqual(['e2e/fixtures/codex-sample.ts']);
      expect([...result.expectedFiles.keys()].sort()).toEqual(['Dep.d.ts', 'Needed.d.ts']);
    });

    it('discovers a sole consumer under e2e/', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const fixture = makeFixtureRepo(rawTree, {
        'e2e/codex-protocol.spec.ts':
          'import type { Needed } from "../src/main/orchestrators/adapters/codex-protocol/generated/Needed";\nexport type X = Needed;\n',
      });

      const result = buildPrunedBindings(fixture);
      expect(result.consumerFiles).toEqual(['e2e/codex-protocol.spec.ts']);
      expect([...result.expectedFiles.keys()].sort()).toEqual(['Dep.d.ts', 'Needed.d.ts']);
    });

    it('discovers a sole consumer under scripts/ (.ts and .mjs)', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const tsFixture = makeFixtureRepo(rawTree, {
        'scripts/codex-tool.ts':
          'import type { Needed } from "../src/main/orchestrators/adapters/codex-protocol/generated/Needed";\nexport type X = Needed;\n',
      });
      const tsResult = buildPrunedBindings(tsFixture);
      expect(tsResult.consumerFiles).toEqual(['scripts/codex-tool.ts']);
      expect([...tsResult.expectedFiles.keys()].sort()).toEqual(['Dep.d.ts', 'Needed.d.ts']);

      const mjsFixture = makeFixtureRepo(rawTree, {
        'scripts/codex-tool.mjs':
          'export { Needed } from "../src/main/orchestrators/adapters/codex-protocol/generated/Needed";\n',
      });
      const mjsResult = buildPrunedBindings(mjsFixture);
      expect(mjsResult.consumerFiles).toEqual(['scripts/codex-tool.mjs']);
      expect([...mjsResult.expectedFiles.keys()].sort()).toEqual(['Dep.d.ts', 'Needed.d.ts']);
    });

    it('discovers a sole consumer under test/', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const fixture = makeFixtureRepo(rawTree, {
        'test/codex-fixture.ts':
          'import type { Needed } from "../src/main/orchestrators/adapters/codex-protocol/generated/Needed";\nexport type X = Needed;\n',
      });

      const result = buildPrunedBindings(fixture);
      expect(result.consumerFiles).toEqual(['test/codex-fixture.ts']);
      expect([...result.expectedFiles.keys()].sort()).toEqual(['Dep.d.ts', 'Needed.d.ts']);
    });

    it('discovers genuine JSDoc-only JS/MJS consumers (@typedef import() and @import) and validates named members', async () => {
      const { buildPrunedBindings } = await import('./generate-codex-app-server-types.mjs');
      const typedefFixture = makeFixtureRepo(rawTree, {
        'scripts/jsdoc-typedef-only.mjs': [
          '/**',
          " * @typedef {import('../src/main/orchestrators/adapters/codex-protocol/generated/Needed').Needed} Needed",
          ' */',
          'export const ok = true;',
          '',
        ].join('\n'),
      });
      const typedefResult = buildPrunedBindings(typedefFixture);
      expect(typedefResult.consumerFiles).toEqual(['scripts/jsdoc-typedef-only.mjs']);
      expect([...typedefResult.expectedFiles.keys()].sort()).toEqual(['Dep.d.ts', 'Needed.d.ts']);

      const atImportFixture = makeFixtureRepo(rawTree, {
        'e2e/fixtures/jsdoc-at-import.js': [
          '/**',
          " * @import { Needed } from '../../src/main/orchestrators/adapters/codex-protocol/generated/Needed'",
          ' */',
          'module.exports = {};',
          '',
        ].join('\n'),
      });
      const atImportResult = buildPrunedBindings(atImportFixture);
      expect(atImportResult.consumerFiles).toEqual(['e2e/fixtures/jsdoc-at-import.js']);
      expect([...atImportResult.expectedFiles.keys()].sort()).toEqual(['Dep.d.ts', 'Needed.d.ts']);

      const missingMemberFixture = makeFixtureRepo(rawTree, {
        'scripts/jsdoc-missing-member.mjs': [
          '/**',
          " * @typedef {import('../src/main/orchestrators/adapters/codex-protocol/generated/Needed').Missing} Bad",
          ' */',
          'export const ok = true;',
          '',
        ].join('\n'),
      });
      expect(() => buildPrunedBindings(missingMemberFixture)).toThrow(/imports missing export 'Missing'/);
    });
  });

  describe('invariants: type-only guard, normalization, and runtime metadata', () => {
    it('rejects runtime code and ambient files in kept bindings', async () => {
      const { assertTypeOnlyModule } = await import('./generate-codex-app-server-types.mjs');
      expect(() => assertTypeOnlyModule('export const X = 1;\n', 'Bad.ts')).toThrow(/Unexpected non-type export/);
      expect(() => assertTypeOnlyModule('export enum E { A }\n', 'Bad.ts')).toThrow(/Unexpected non-type export/);
      expect(() => assertTypeOnlyModule('import { A } from "./A";\nexport type B = A;\n', 'Bad.ts')).toThrow(
        /Expected type-only import/,
      );
      expect(() => assertTypeOnlyModule('type Ambient = string;\n', 'Bad.ts')).toThrow(/Unexpected top-level statement/);
    });

    it('normalizes line endings, detects drift, and extracts runtime method metadata', async () => {
      const { buildPrunedBindings, checkBindingsDrift, metaModule, writePrunedBindings } = await import(
        './generate-codex-app-server-types.mjs'
      );
      const fixture = makeFixtureRepo(
        {
          'ServerNotification.ts': 'export type ServerNotification = { "method": "turn/started", params: string };\r\n',
          'ServerRequest.ts': 'export type ServerRequest = { "method": "item/tool/call", params: string };\r\n',
          'Unused.ts': 'export type Unused = string;\r\n',
        },
        {
          'src/main/orchestrators/adapters/codex-protocol/index.ts': [
            'export type { ServerNotification } from "./generated/ServerNotification";',
            'export type { ServerRequest } from "./generated/ServerRequest";',
            '',
          ].join('\n'),
        },
      );

      const metaPath = path.join(fixture.rootDir, 'src', 'main', 'orchestrators', 'adapters', 'codex-protocol', 'generated-meta.ts');
      const metaContent = metaModule('0.172.0', fixture.rawOutDir);
      expect(metaContent).toContain("'turn/started'");
      expect(metaContent).toContain("'item/tool/call'");

      const { expectedFiles } = buildPrunedBindings(fixture);
      for (const content of expectedFiles.values()) {
        expect(content.includes('\r\n')).toBe(false);
      }

      writePrunedBindings({ expectedFiles, metaContent, generatedDir: fixture.generatedDir, metaPath });
      expect(checkBindingsDrift({ expectedFiles, metaContent, generatedDir: fixture.generatedDir, metaPath })).toEqual({
        drift: [],
        versionDrift: false,
      });

      // Adding a stray .ts file must report drift.
      fs.writeFileSync(path.join(fixture.generatedDir, 'Unused.ts'), 'export type Unused = string;\n', 'utf8');
      expect(checkBindingsDrift({ expectedFiles, metaContent, generatedDir: fixture.generatedDir, metaPath }).drift).toEqual([
        'removed: Unused.ts',
      ]);
    });
  });
});
