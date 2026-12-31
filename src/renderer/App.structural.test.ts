import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

/**
 * Structural regression tests for App.tsx.
 *
 * These tests use TypeScript's compiler API to parse App.tsx into an AST,
 * making them resilient to formatting changes (whitespace, indentation, line
 * breaks) while still catching App.tsx wiring/architecture regressions without
 * mounting the entire root component tree.
 *
 * What these tests verify:
 *  1. Global dialog components are present in App's one JSX return
 *  2. App.tsx subscribes only to layout-related store selectors
 *  3. Minimal useEffect hooks (initialization + reactive effects)
 *  4. Project switch handling includes error recovery
 *  5. Required App.tsx imports for initialization and project switching
 *
 * Behavioral coverage for the extracted non-React modules lives in their
 * dedicated test suites:
 *  - app-initializer.test.ts
 *  - app-event-bridge.test.ts
 *  - app-event-bridge.plugin-events.test.ts
 *  - shortcut-dispatch.test.ts
 */

// ─── AST Helpers ────────────────────────────────────────────────────────────

/** Parse a TypeScript/TSX file into an AST with parent pointers. */
function parseFile(filePath: string): ts.SourceFile {
  const source = readFileSync(filePath, 'utf-8');
  return ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

/** Find a top-level function declaration by name. */
function findNamedFunction(sf: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) {
      return stmt;
    }
  }
  return undefined;
}

/** Collect all JSX tag names (opening and self-closing elements) within a node. */
function collectJsxTagNames(node: ts.Node): Set<string> {
  const tags = new Set<string>();
  function visit(n: ts.Node) {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      if (ts.isIdentifier(n.tagName)) {
        tags.add(n.tagName.text);
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return tags;
}

/** The JSX tags of each direct return in a function body (nested functions excluded). */
function findReturnPaths(funcDecl: ts.FunctionDeclaration): Array<Set<string>> {
  const paths: Array<Set<string>> = [];

  function visit(node: ts.Node) {
    if (ts.isReturnStatement(node)) {
      paths.push(node.expression ? collectJsxTagNames(node.expression) : new Set<string>());
      return;
    }
    // Skip nested functions — their returns belong to inner scope
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return;
    ts.forEachChild(node, visit);
  }

  if (funcDecl.body) ts.forEachChild(funcDecl.body, visit);
  return paths;
}

/**
 * Find all store selector calls (use*Store((s) => ...)) in a function body.
 * Skips nested functions/arrows to only count direct-scope selectors.
 */
function findStoreSelectors(funcBody: ts.Block): Array<{ storeName: string; field: string | null }> {
  const selectors: Array<{ storeName: string; field: string | null }> = [];

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (/^use\w+Store$/.test(name) && node.arguments.length > 0 && ts.isArrowFunction(node.arguments[0])) {
        const arrow = node.arguments[0] as ts.ArrowFunction;
        let field: string | null = null;
        if (ts.isPropertyAccessExpression(arrow.body)) {
          field = arrow.body.name.text;
        }
        selectors.push({ storeName: name, field });
      }
    }
    // Skip nested functions
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      return;
    }
    ts.forEachChild(node, visit);
  }

  ts.forEachChild(funcBody, visit);
  return selectors;
}

/**
 * Count call expressions matching a callee name in a function body.
 * Skips nested functions/arrows.
 */
function countCallsInBody(funcBody: ts.Block, calleeName: string): number {
  let count = 0;
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === calleeName) {
      count++;
    }
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      return;
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(funcBody, visit);
  return count;
}

/** Check if any descendant of a node contains a given identifier. */
function containsIdentifier(node: ts.Node, name: string): boolean {
  if (ts.isIdentifier(node) && node.text === name) return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found) found = containsIdentifier(child, name);
  });
  return found;
}

/** Check if any descendant contains a catch clause or .catch() call. */
function containsCatch(node: ts.Node): boolean {
  if (ts.isCatchClause(node)) return true;
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'catch') return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found) found = containsCatch(child);
  });
  return found;
}

/**
 * Find a useEffect call in a function body whose callback contains a specific
 * identifier and whose deps array contains a specific dependency.
 */
function findUseEffectWithDep(funcBody: ts.Block, callbackIdent: string, dep: string): boolean {
  let found = false;
  function visit(node: ts.Node) {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'useEffect') {
      const callback = node.arguments[0];
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        const hasIdent = containsIdentifier(callback, callbackIdent);
        const deps = node.arguments[1];
        if (deps && ts.isArrayLiteralExpression(deps)) {
          const hasDep = deps.elements.some((e) => ts.isIdentifier(e) && e.text === dep);
          if (hasIdent && hasDep) {
            found = true;
            return;
          }
        }
      }
    }
    // Don't recurse into nested functions
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return;
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(funcBody, visit);
  return found;
}

/** Find all imported identifiers in a source file. */
function findImportedNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      if (stmt.importClause.name) names.add(stmt.importClause.name.text);
      if (stmt.importClause.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
        for (const spec of stmt.importClause.namedBindings.elements) {
          names.add(spec.name.text);
        }
      }
    }
  }
  return names;
}

/** Find all import module specifiers in a source file. */
function findImportModules(sf: ts.SourceFile): Set<string> {
  const modules = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      modules.add(stmt.moduleSpecifier.text);
    }
  }
  return modules;
}

// ─── Parse Source Files ─────────────────────────────────────────────────────

const appAst = parseFile(join(__dirname, 'App.tsx'));
const appFn = findNamedFunction(appAst, 'App')!;

// ─── 1. Global Dialog Presence ─────────────────────────────────────────────

describe('App.tsx – global dialog presence', () => {
  const returnPaths = findReturnPaths(appFn);

  it('has one JSX return block', () => {
    expect(returnPaths.length).toBe(1);
  });

  const globalComponents = [
    'CommandPalette',
    'WhatsNewDialog',
    'ToastContainer',
    // The app-wide notices: this strip while the sidebar is collapsed, and the sidebar's AppNotices card.
    'CollapsedSidebarNotices',
  ];

  for (const component of globalComponents) {
    it(`should include <${component} />`, () => {
      expect(returnPaths[0].has(component), `App is missing <${component} />`).toBe(true);
    });
  }

  it('hosts file preview in the main workspace shell', () => {
    const chrome = parseFile(join(__dirname, 'chrome', 'ChromeBody.tsx'));
    const chromeReturns = findReturnPaths(findNamedFunction(chrome, 'ChromeBody')!);
    expect(returnPaths[0]).toContain('ChromeBody');
    expect(returnPaths[0]).not.toContain('FilePreviewHost');
    expect(chromeReturns[0]).toContain('AgentPanelShell');
    expect(chromeReturns[0]).toContain('FilePreviewHost');
  });
});

// ─── 2. Selector Count (App.tsx should be lean) ────────────────────────────

describe('App.tsx – selector discipline', () => {
  const selectors = findStoreSelectors(appFn.body!);

  it('should have at most 10 store selector calls (routing + lock state)', () => {
    // projects, activeProjectId = 2; Annex lock: locked, paused, alias, icon, color,
    // fingerprint, togglePause, unlock = 8. Individual selectors avoid reference-inequality loops.
    expect(selectors.length).toBeLessThanOrEqual(10);
  });

  it('should NOT subscribe to agentStore for event handler functions', () => {
    const removedSelectors = [
      'updateAgentStatus',
      'handleHookEvent',
      'clearStaleStatuses',
      'removeAgent',
    ];
    const agentSelectors = selectors
      .filter((s) => s.storeName === 'useAgentStore')
      .map((s) => s.field)
      .filter(Boolean);
    for (const sel of removedSelectors) {
      expect(
        agentSelectors,
        `App.tsx should not subscribe to agentStore.${sel} (moved to event bridge)`,
      ).not.toContain(sel);
    }
  });

  it('should NOT subscribe to initialization-only stores', () => {
    const removedStores = [
      'useThemeStore',
      'useOrchestratorStore',
      'useLoggingStore',
      'useHeadlessStore',
      'useBadgeSettingsStore',
      'useUpdateStore',
      'useNotificationStore',
    ];
    const usedStores = new Set(selectors.map((s) => s.storeName));
    for (const store of removedStores) {
      expect(
        usedStores.has(store),
        `App.tsx should not subscribe to ${store} (moved to initializer/event bridge)`,
      ).toBe(false);
    }
  });
});

// ─── 3. App.tsx useEffect count (should be minimal) ────────────────────────

describe('App.tsx – useEffect hook registration', () => {
  it('should have minimal useEffect hooks (init + reactive effects only)', () => {
    const count = countCallsInBody(appFn.body!, 'useEffect');
    // After refactor: 1 (init+bridge) + 1 (load durable) + 1 (load completed) + 1 (project switch) = 4
    expect(count).toBeGreaterThanOrEqual(3);
    expect(count).toBeLessThanOrEqual(6);
  });

  it('handles a rejected initApp (#4464)', () => {
    let handled = false;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'catch'
        && n.expression.expression.getText(appAst).startsWith('initApp()')) handled = true;
      ts.forEachChild(n, visit);
    };
    visit(appAst);
    expect(handled, 'initApp() should end in .catch').toBe(true);
  });

  it('should initialize via initApp and initAppEventBridge', () => {
    const imports = findImportedNames(appAst);
    expect(imports.has('initApp'), 'initApp should be imported').toBe(true);
    expect(imports.has('initAppEventBridge'), 'initAppEventBridge should be imported').toBe(true);
  });
});

// ─── 4. Project Switch (still in App.tsx) ──────────────────────────────────

describe('App.tsx – project switch handling', () => {
  it('should call handleProjectSwitch in the activeProjectId useEffect', () => {
    expect(
      findUseEffectWithDep(appFn.body!, 'handleProjectSwitch', 'activeProjectId'),
      'No useEffect with handleProjectSwitch dependent on activeProjectId',
    ).toBe(true);
  });

  it('should handle project plugin config load failures', () => {
    // Find the useEffect with handleProjectSwitch and verify it contains catch handling
    let found = false;
    function visit(node: ts.Node) {
      if (found) return;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'useEffect') {
        const callback = node.arguments[0];
        if (callback && ts.isArrowFunction(callback) && containsIdentifier(callback, 'handleProjectSwitch')) {
          if (containsCatch(callback)) {
            found = true;
            return;
          }
        }
      }
      // Don't recurse into nested functions
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return;
      ts.forEachChild(node, visit);
    }
    ts.forEachChild(appFn.body!, visit);
    expect(found, 'Project plugin config loading should have error handling').toBe(true);
  });

  it('loadProjectPluginConfig must not be inside the storageRead try-catch', () => {
    // loadProjectPluginConfig MUST run unconditionally so built-in project
    // plugins are always enabled. Previously it was inside a try-catch that
    // also wrapped storageRead — if storageRead threw, loadProjectPluginConfig
    // was skipped and no project plugins were activated.
    let loadInsideTryCatch = false;
    function visit(node: ts.Node) {
      if (loadInsideTryCatch) return;
      // Look for try statements whose block contains BOTH storageRead and loadProjectPluginConfig
      if (ts.isTryStatement(node) && node.tryBlock) {
        const hasStorageRead = containsIdentifier(node.tryBlock, 'storageRead');
        const hasLoadConfig = containsIdentifier(node.tryBlock, 'loadProjectPluginConfig');
        if (hasStorageRead && hasLoadConfig) {
          loadInsideTryCatch = true;
          return;
        }
      }
      ts.forEachChild(node, visit);
    }
    ts.forEachChild(appFn.body!, visit);
    expect(
      loadInsideTryCatch,
      'loadProjectPluginConfig must NOT be in the same try block as storageRead — a storageRead failure would skip plugin activation',
    ).toBe(false);
  });
});

// ─── 5. Import Verification ───────────────────────────────────────────────

describe('App.tsx – required imports', () => {
  const appImports = findImportedNames(appAst);
  const appModules = findImportModules(appAst);

  it('should import initApp and initAppEventBridge', () => {
    expect(appModules.has('./app-initializer'), "Missing import from './app-initializer'").toBe(true);
    expect(appModules.has('./app-event-bridge'), "Missing import from './app-event-bridge'").toBe(true);
  });

  it('should import handleProjectSwitch from plugin-loader', () => {
    expect(appImports.has('handleProjectSwitch'), 'Missing import: handleProjectSwitch').toBe(true);
  });

  it('should import pluginSystemReady from plugin-loader', () => {
    expect(appImports.has('pluginSystemReady'), 'Missing import: pluginSystemReady — project switch must await plugin init to prevent race condition').toBe(true);
  });
});
