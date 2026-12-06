import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const inventories = new Map();
export const BASELINE_SHA256 = '69319dfd7b5212e66a1e6b99da3d94333ca46b9628514262de0872f56fa0e9b8';

// Updating exceptions requires an explicit, reviewable approval change as well
// as the data change. A new JSON entry cannot silently expand the allowance.
/** @returns {Record<string, Record<string, number>>} */
export function approvedSourceReadBaseline(text) {
  text = text.replace(/\r\n/g, '\n'); // Checkout line endings do not change an approval.
  if (createHash('sha256').update(text).digest('hex') !== BASELINE_SHA256) {
    throw new Error('Source-read baseline changed: review the inventory and its approval fingerprint.');
  }
  const data = JSON.parse(text);
  return Object.fromEntries(Object.entries(data.files).map(([file, entry]) => [file, entry.targets]));
}
export function loadSourceReadBaseline() {
  return approvedSourceReadBaseline(readFileSync(new URL('./test-source-read-baseline.json', import.meta.url), 'utf8'));
}

export function isProductionSource(file) {
  return file.startsWith('src/') && !/\.(test|spec|qa|fixture)\.[cm]?[jt]sx?$/.test(file)
    && !/(^|\/)(__tests__|__fixtures__|__mocks__|fixtures|test-fixtures|test)(\/|$)/.test(file);
}
function productionInventory(root) {
  if (!inventories.has(root)) {
    const files = execFileSync('git', ['ls-files', '-z', '--', 'src'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    inventories.set(root, new Set(files.split('\0').filter(isProductionSource)));
  }
  return inventories.get(root);
}
const unwrap = node => node && ['TSAsExpression', 'TSTypeAssertion', 'TSNonNullExpression', 'ChainExpression'].includes(node.type) ? unwrap(node.expression) : node;
const tag = kind => ({ kind });
function moduleValue(name) {
  if (name === 'fs' || name === 'node:fs') return tag('fs');
  if (name === 'fs/promises' || name === 'node:fs/promises') return tag('fsp');
  if (name === 'path' || name === 'node:path') return tag('path');
  if (name === 'url' || name === 'node:url') return tag('url');
}
function property(value, name) {
  if (value?.kind === 'fs' && name === 'promises') return tag('fsp');
  if (['fs', 'fsp'].includes(value?.kind) && ['readFile', 'readFileSync'].includes(name)) return tag('read');
  if (value?.kind === 'path' && ['join', 'resolve', 'dirname'].includes(name)) return tag(name);
  if (value?.kind === 'url' && name === 'fileURLToPath') return tag('fileURLToPath');
  if (value?.kind === 'url' && name === 'URL') return tag('URL');
}

// Pure static analysis shared with the inventory tool. No test/source code is
// evaluated. Unknown paths, mutable aliases and interprocedural reads are left
// alone; this guard does not claim to find every possible source-reading test.
export function sourceReadAnalyzer({ filename, root, scopeManager, productionFiles }) {
  const references = new WeakMap();
  for (const scope of scopeManager.scopes) {
    for (const reference of scope.references) references.set(reference.identifier, reference.resolved);
  }
  const cache = new WeakMap();
  const active = new Set();
  const globalName = (node, name) => node?.type === 'Identifier' && node.name === name && !references.get(node)?.defs.length;
  const key = node => node.computed ? value(node.property) : node.property.name;
  function patternValue(pattern, name, initial) {
    if (pattern.type === 'Identifier') return pattern.name === name ? initial : undefined;
    if (pattern.type === 'ObjectPattern') {
      for (const item of pattern.properties) {
        if (item.type !== 'Property') continue;
        const selected = patternValue(item.value, name, property(initial, item.computed ? value(item.key) : item.key.name ?? item.key.value));
        if (selected !== undefined) return selected;
      }
    }
  }
  function binding(node) {
    const variable = references.get(node);
    if (!variable?.defs.length) {
      if (node.name === '__dirname') return path.dirname(filename);
      if (node.name === '__filename') return filename;
      return undefined;
    }
    if (variable.defs.length !== 1 || variable.references.some(reference => reference.isWrite() && !reference.init)) return undefined;
    const definition = variable.defs[0];
    if (definition.type === 'ImportBinding') {
      const module = moduleValue(definition.parent.source.value);
      return definition.node.type === 'ImportSpecifier' ? property(module, definition.node.imported.name ?? definition.node.imported.value) : module;
    }
    if (definition.node.type === 'VariableDeclarator' && definition.node.init) {
      return patternValue(definition.node.id, node.name, value(definition.node.init));
    }
  }
  function evaluate(node) {
    if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined;
    if (node.type === 'Identifier') return binding(node);
    if (node.type === 'TemplateLiteral') {
      const parts = node.expressions.map(value);
      if (parts.some(part => typeof part !== 'string')) return undefined;
      return node.quasis.map((part, index) => part.value.cooked + (parts[index] ?? '')).join('');
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const left = value(node.left), right = value(node.right);
      return typeof left === 'string' && typeof right === 'string' ? left + right : undefined;
    }
    if (node.type === 'MemberExpression') {
      if (node.object.type === 'MetaProperty' && node.object.meta.name === 'import' && key(node) === 'url') return pathToFileURL(filename).href;
      return property(value(node.object), key(node));
    }
    if (node.type === 'NewExpression' && (globalName(node.callee, 'URL') || value(node.callee)?.kind === 'URL')) {
      const args = node.arguments.map(value);
      if (args.every(arg => typeof arg === 'string')) {
        try { return new URL(...args); } catch { return undefined; }
      }
    }
    if (node.type !== 'CallExpression') return undefined;
    if (globalName(node.callee, 'require') && node.arguments.length === 1) return moduleValue(value(node.arguments[0]));
    if (node.callee.type === 'MemberExpression' && globalName(node.callee.object, 'process') && key(node.callee) === 'cwd' && !node.arguments.length) return root;
    const method = value(node.callee)?.kind;
    const args = node.arguments.map(value);
    if (method === 'fileURLToPath' && args.length === 1) {
      try { return fileURLToPath(args[0]); } catch { return undefined; }
    }
    if (!args.every(arg => typeof arg === 'string')) return undefined;
    if (method === 'join' && args.length) return path.join(...args);
    if (method === 'resolve') return path.resolve(root, ...args);
    if (method === 'dirname' && args.length === 1) return path.dirname(args[0]);
  }
  function value(input) {
    const node = unwrap(input);
    if (!node || active.has(node) || active.size > 40) return undefined;
    if (cache.has(node)) return cache.get(node);
    active.add(node);
    let result;
    try { result = evaluate(node); } finally { active.delete(node); }
    cache.set(node, result);
    return result;
  }
  return node => {
    if (value(node.callee)?.kind !== 'read') return undefined;
    let target = value(node.arguments[0]);
    if (target instanceof URL) {
      try { target = fileURLToPath(target); } catch { return undefined; }
    }
    if (typeof target !== 'string') return undefined;
    const relative = path.relative(root, path.resolve(root, target)).split(path.sep).join('/');
    return productionFiles.has(relative) && isProductionSource(relative) ? relative : undefined;
  };
}

/** @param {{ root?: string, productionFiles?: Set<string> }} options
 * @returns {import('eslint').Rule.RuleModule}
 */
export function createSourceReadRule({ root = ROOT, productionFiles } = {}) {
  return {
    meta: {
      type: 'problem',
      schema: [{ type: 'object', additionalProperties: false, properties: {
        baseline: { type: 'object', additionalProperties: { type: 'object', additionalProperties: { type: 'integer', minimum: 1 } } },
      } }],
      messages: {
        sourceRead: 'Read of production source {{target}} exceeds this test file’s reviewed baseline. Prefer a behavioral test.',
        stale: 'Production-source read baseline for {{target}} is stale; reduce or remove its allowance.',
        inventory: 'Cannot enumerate tracked production sources; the source-read guard cannot run.',
      },
    },
    create(context) {
      const filename = context.filename ?? context.getFilename();
      const relative = path.relative(root, filename).split(path.sep).join('/');
      const allowance = context.options[0]?.baseline?.[relative] ?? {};
      let inspect;
      try {
        inspect = sourceReadAnalyzer({ filename, root, scopeManager: context.sourceCode.scopeManager, productionFiles: productionFiles ?? productionInventory(root) });
      } catch {
        return { Program(node) { context.report({ node, messageId: 'inventory' }); } };
      }
      const reads = new Map();
      return {
        CallExpression(node) {
          const target = inspect(node);
          if (!target) return;
          if (!reads.has(target)) reads.set(target, []);
          reads.get(target).push(node);
        },
        'Program:exit'(node) {
          for (const [target, sites] of reads) {
            for (const site of sites.slice(allowance[target] ?? 0)) context.report({ node: site, messageId: 'sourceRead', data: { target } });
          }
          for (const [target, count] of Object.entries(allowance)) {
            if ((reads.get(target)?.length ?? 0) < count) context.report({ node, messageId: 'stale', data: { target } });
          }
        },
      };
    },
  };
}
export const noProductionSourceRead = createSourceReadRule();
