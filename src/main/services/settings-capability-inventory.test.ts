// Static repository evidence only: do not import services or start Electron.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { SETTINGS_CAPABILITY_INVENTORY as inventory } from '../../shared/settings-capability-inventory';

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
const hash = (text: string) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
const parse = (file: string) => ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, file.endsWith('tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => { visit(node); ts.forEachChild(node, child => walk(child, visit)); };
function property(node: ts.ObjectLiteralExpression, name: string): ts.Expression {
  const result = node.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
  if (!result) throw new Error(`Missing ${name}`);
  return result.initializer;
}
function literal(node: ts.Node): string {
  if (!ts.isStringLiteral(node)) throw new Error(`Expected literal: ${node.getText()}`);
  return node.text;
}
function genericCatalog(source: ts.SourceFile) {
  const keys: Record<string, string> = {};
  walk(source, node => {
    if (!ts.isVariableDeclaration(node) || !/^(AGENT|PROJECT|APP)_SECTIONS$/.test(node.name.getText(source))) return;
    if (!node.initializer || !ts.isArrayLiteralExpression(node.initializer)) throw new Error('Expected explicit sections');
    for (const section of node.initializer.elements) {
      if (!ts.isObjectLiteralExpression(section)) throw new Error('Expected explicit section');
      const name = literal(property(section, 'name'));
      const fields = property(section, 'fields');
      if (!ts.isArrayLiteralExpression(fields)) throw new Error('Expected explicit fields or a reviewed generator contract');
      for (const field of fields.elements) {
        let key: string;
        if (ts.isArrayLiteralExpression(field)) key = literal(field.elements[0]);
        else if (ts.isCallExpression(field) && field.expression.getText(source) === 'orchestrationField') key = literal(field.arguments[1]);
        else if (ts.isCallExpression(field) && field.expression.getText(source) === 'connectToDispatcherField') key = 'connect_to_dispatcher';
        else throw new Error(`Unclassified generic key generator: ${field.getText(source)}`);
        if (`${name}.${key}` in keys) throw new Error('Duplicate generic key');
        keys[`${name}.${key}`] = hash(field.getText(source));
      }
    }
  });
  return keys;
}
function files(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
}

const REVIEWED_SURFACES = ['app.orchestrators', 'app.updates', 'app.display', 'app.editor', 'app.keyboard-shortcuts', 'app.goobers', 'app.whats-new', 'app.logging', 'app.about', 'app.helpers', 'app.smart-selection', 'app.dispatcher', 'app.managed-orchestration', 'app.managed-switch', 'app.managed-blocks', 'app.managed-skills', 'app.managed-mcp'] as const;
const SUPPORT_DIMENSIONS = ['read', 'write', 'preview', 'create', 'template', 'local', 'remote', 'agent'] as const;

describe('Settings capability inventory v1 foundation (#4140)', () => {
  it('hashes LF and Windows CRLF copies identically for source and per-key reader pins', () => {
    const file = inventory.genericReadContract.service;
    const lf = read(file).replace(/\r\n/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    expect(crlf).not.toBe(lf);
    expect(hash(crlf)).toBe(hash(lf));
    const source = (text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    expect(genericCatalog(source(crlf))).toEqual(genericCatalog(source(lf)));
    expect(hash(lf + '// changed content\n')).not.toBe(hash(lf));
  });
  it('pins every current generic key and reader; additions, removals and changed readers require disposition', () => {
    expect(inventory.version).toBe(1);
    const expected = Object.fromEntries(inventory.genericKeys.map(row => [row.id, row.readerSha256]));
    expect(genericCatalog(parse(inventory.genericReadContract.service))).toEqual(expected);
    expect(Object.keys(expected)).toHaveLength(inventory.genericKeys.length);
    expect(inventory.deferred.length).toBeGreaterThan(0); // This foundation must not claim complete acceptance.
  });

  it('detects new, renamed and changed generic fields, including parameterized generators', () => {
    const source = (field: string) => ts.createSourceFile('fixture.ts', `const AGENT_SECTIONS = [{ name: 'agent.test', fields: [${field}] }];`, ts.ScriptTarget.Latest, true);
    const before = genericCatalog(source("['old', () => 1]"));
    expect(genericCatalog(source("['new', () => 1]"))).not.toEqual(before);
    expect(genericCatalog(source("['old', () => 2]"))).not.toEqual(before);
    expect(Object.keys(genericCatalog(source("orchestrationField('maxHelpers', 'max_helpers')")))).toContain('agent.test.max_helpers');
    expect(() => genericCatalog(source('unknownGenerator()'))).toThrow('Unclassified generic key generator');
  });

  it('joins aliases to canonical keys and retains the reviewed alias/retirement contract', () => {
    const source = parse(inventory.genericReadContract.service);
    let actual: Record<string, string> | undefined;
    walk(source, node => {
      if (!ts.isVariableDeclaration(node) || node.name.getText(source) !== 'KEY_ALIASES') return;
      if (!node.initializer || !ts.isObjectLiteralExpression(node.initializer)) throw new Error('Expected explicit aliases');
      actual = Object.fromEntries(node.initializer.properties.map(p => {
        if (!ts.isPropertyAssignment(p)) throw new Error('Expected explicit alias');
        return [literal(p.name), literal(p.initializer)];
      }));
    });
    expect(actual).toEqual(inventory.aliases);
    for (const canonical of Object.values(inventory.aliases)) expect(inventory.genericKeys.some(row => row.id === canonical)).toBe(true);
    expect(inventory.retired.issue).toBe(3958);
  });

  it('joins generic tools to registered schemas and pins authority/service evidence without invoking it', () => {
    const source = parse(inventory.genericReadContract.schema);
    const names: string[] = [];
    walk(source, node => {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'registerGlobalTool') names.push(literal(node.arguments[0]));
    });
    expect(names).toEqual([...inventory.genericReadContract.tools]);
    const registration = parse(inventory.genericReadContract.registration);
    let registered = false;
    walk(registration, node => { if (ts.isCallExpression(node) && node.expression.getText(registration) === 'registerSettingsReadTools') registered = true; });
    expect(registered).toBe(true);
    // Full source pins include helper resolvers, schemas, grants and canonical store/audit/broadcast paths.
    // A hash change requires review, not a claim that a particular token proves authority.
    for (const evidence of inventory.contractSources) expect(hash(read(evidence.file)), evidence.file).toBe(evidence.sha256);
  });

  it('classifies every SettingsDefinition domain and its declared default fields', () => {
    const source = parse('src/shared/settings-definitions.ts');
    const definitions: Array<{ symbol: string; key: string; fields: string[] }> = [];
    walk(source, node => {
      if (!ts.isVariableDeclaration(node) || !node.type || !ts.isTypeReferenceNode(node.type) || node.type.typeName.getText(source) !== 'SettingsDefinition') return;
      if (!node.initializer || !ts.isObjectLiteralExpression(node.initializer)) throw new Error('Expected definition object');
      const defaults = property(node.initializer, 'defaults');
      if (!ts.isObjectLiteralExpression(defaults)) throw new Error('Review default generator');
      definitions.push({ symbol: node.name.getText(source), key: literal(property(node.initializer, 'key')), fields: defaults.properties.map(p => p.name!.getText(source)) });
    });
    expect(definitions.map(d => [d.symbol, d.key])).toEqual(inventory.definitionFamilies.map(d => [d.symbol, d.id]));
    for (const definition of definitions) {
      const row = inventory.definitionFamilies.find(r => r.id === definition.key)!;
      for (const field of definition.fields) expect([...row.fields], `${row.id}.${field}`).toContain(field);
      for (const key of row.genericKeys) expect(inventory.genericKeys.some(r => r.id === key)).toBe(true);
    }
  });

  it('reuses current app/project/agent locations without treating page coverage as field coverage', () => {
    const ids = new Set(inventory.surfaces.map(row => row.id));
    expect(ids.size).toBe(inventory.surfaces.length);
    for (const [file, propertyName] of [['src/renderer/panels/AccessoryPanel.tsx', 'page'], ['src/renderer/features/agents/agentSettingsPages.ts', 'page']] as const) {
      const source = parse(file);
      const pages = new Set<string>();
      walk(source, node => {
        if (ts.isPropertyAssignment(node) && node.name.getText(source) === propertyName) {
          const value = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
          if (ts.isStringLiteral(value)) pages.add(value.text);
        }
      });
      for (const page of pages) expect(inventory.surfaces.some(row => row.page === page), `${file}:${page}`).toBe(true);
    }
    // Ratchet: a surface leaves pending-field-review only with a reviewed per-control entry, listed here.
    const reviewed = inventory.surfaces.filter(row => row.disposition !== 'pending-field-review');
    // Surfaces stay in navigation order; the reviewed list is in review order.
    expect(reviewed.map(row => [row.id, row.disposition]).sort()).toEqual(REVIEWED_SURFACES.map(id => [id, 'field-reviewed']).sort());
    expect(inventory.fieldReviews.map(review => review.surface)).toEqual([...REVIEWED_SURFACES]);
  });

  it('joins every reviewed surface control label to a classified row with every support dimension stated', () => {
    for (const review of inventory.fieldReviews) {
      // A review names one component, or every component in a page file that renders controls.
      // `renders` adds sections the page renders from their own files, each with every component listed.
      const parts: { file: string; names: readonly string[]; all: boolean }[] = [
        { file: review.source, names: 'components' in review ? review.components : [review.component], all: 'components' in review },
        ...('renders' in review ? review.renders.map(part => ({ file: part.source, names: part.components, all: true })) : []),
      ];
      // Static labels name controls; JSX-element labels are covered by the pinned source hash.
      const labels = new Set<string>();
      for (const { file, names, all } of parts) {
        const source = parse(file);
        const components: ts.Node[] = [];
        walk(source, node => { if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) components.push(node); });
        expect(components.length, `${review.surface} components in ${file}`).toBe(names.length);
        if (all) {
          // Every component in the file is listed, so a new one can't add unreviewed controls.
          const declared: string[] = [];
          walk(source, node => { if (ts.isFunctionDeclaration(node) && node.name && /^[A-Z]/.test(node.name.text)) declared.push(node.name.text); });
          expect(declared.sort(), `${review.surface} unlisted components in ${file}`).toEqual([...names].sort());
        }
        for (const component of components) walk(component, node => {
          if (!ts.isJsxAttribute(node) || !['label', 'aria-label'].includes(node.name.getText(source)) || !node.initializer) return;
          if (ts.isStringLiteral(node.initializer)) labels.add(node.initializer.text);
          else if (ts.isJsxExpression(node.initializer) && node.initializer.expression && !ts.isJsxElement(node.initializer.expression)) labels.add(`{${node.initializer.expression.getText(source)}}`);
        });
      }
      const classified = review.controls.flatMap(control => [...control.uiLabels]);
      expect(new Set(classified).size, `${review.surface} duplicate labels`).toBe(classified.length);
      expect([...labels].sort(), `${review.surface} unclassified or stale control labels`).toEqual([...classified].sort());
      for (const control of review.controls) {
        expect(control.id.startsWith(`${review.surface}.`)).toBe(true);
        for (const dimension of SUPPORT_DIMENSIONS) expect(control.support[dimension], `${control.id}.${dimension}`).toMatch(/\S/);
        for (const key of control.genericKeys) expect(inventory.genericKeys.some(row => row.id === key), `${control.id}: ${key}`).toBe(true);
        for (const file of control.evidenceTests) expect(() => read(file), file).not.toThrow();
      }
    }
  });

  it('detects UI/control and built-in manifest drift while bounding dynamic plugin evidence to repository contracts', () => {
    const actual = inventory.reviewRoots.flatMap(files).filter(file => /\.(ts|tsx)$/.test(file) && !/\.(test|qa)\.tsx?$/.test(file));
    actual.push(...files('src/renderer/plugins/builtin').filter(file => file.endsWith('/manifest.ts')));
    const recorded = new Set<string>(inventory.surfaceSources.map(row => row.file));
    for (const file of actual) expect(recorded.has(file), `Unclassified Settings source: ${file}`).toBe(true);
    for (const evidence of inventory.surfaceSources) expect(hash(read(evidence.file)), `Review control/definition changes: ${evidence.file}`).toBe(evidence.sha256);
    expect(inventory.generatorContracts.map(row => row.id)).toContain('third-party-plugin-settings');
  });
});
