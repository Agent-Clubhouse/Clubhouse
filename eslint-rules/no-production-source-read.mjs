import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const inventories = new Map();
export const BASELINE_SHA256 = '990c722cb332b020fc08c443f5a185ed5602d57461b9da61be5db3cb73901b06';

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
export function hashProductionPaths(files) {
  return createHash('sha256').update([...files].filter(isProductionSource).sort().join('\0')).digest('hex');
}
// Recomputed at each CLI config load; the hash is part of ESLint's per-file
// config cache key, so adding/removing tracked targets invalidates warm hits.
export function sourceReadInventoryHash(root = ROOT) {
  const paths = execFileSync('git', ['ls-files', '-z', '--', 'src'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const files = new Set(paths.split('\0').filter(isProductionSource));
  const hash = hashProductionPaths(files);
  inventories.set(root, { hash, files });
  return hash;
}
function productionInventory(root, expectedHash) {
  if (inventories.get(root)?.hash !== expectedHash) sourceReadInventoryHash(root);
  const inventory = inventories.get(root);
  if (inventory.hash !== expectedHash) throw new Error('Production path inventory changed during lint.');
  return inventory.files;
}
const portablePath = value => value.replace(/\\/g, '/');
const unwrap = node => node && ['TSAsExpression', 'TSTypeAssertion', 'TSNonNullExpression', 'ChainExpression'].includes(node.type) ? unwrap(node.expression) : node;
const tag = (kind, flavor = 'native') => ({ kind, flavor });
function moduleValue(name) {
  if (name === 'fs' || name === 'node:fs') return tag('fs');
  if (name === 'fs/promises' || name === 'node:fs/promises') return tag('fsp');
  if (name === 'path' || name === 'node:path') return tag('path');
  if (name === 'path/posix' || name === 'node:path/posix') return tag('path', 'posix');
  if (name === 'path/win32' || name === 'node:path/win32') return tag('path', 'win32');
  if (name === 'url' || name === 'node:url') return tag('url');
}
function property(value, name) {
  if (value?.kind === 'fs' && name === 'promises') return tag('fsp');
  if (['fs', 'fsp'].includes(value?.kind) && ['readFile', 'readFileSync'].includes(name)) return tag('read');
  if (value?.kind === 'path' && ['posix', 'win32'].includes(name)) return tag('path', name);
  if (value?.kind === 'path' && ['join', 'resolve', 'dirname'].includes(name)) return tag(name, value.flavor);
  if (value?.kind === 'url' && name === 'fileURLToPath') return tag('fileURLToPath');
  if (value?.kind === 'url' && name === 'URL') return tag('URL');
}

// Pure static analysis shared with the inventory tool. No test/source code is
// evaluated. Unknown paths, reassigned bindings and interprocedural reads are left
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
      if (node.object.type === 'MetaProperty' && node.object.meta.name === 'import') {
        if (key(node) === 'url') return pathToFileURL(filename).href;
        if (key(node) === 'dirname') return path.dirname(filename);
        if (key(node) === 'filename') return filename;
      }
      return property(value(node.object), key(node));
    }
    if (node.type === 'NewExpression' && (globalName(node.callee, 'URL') || value(node.callee)?.kind === 'URL')) {
      const args = node.arguments.map(value);
      if ((args.length === 1 || args.length === 2) && typeof args[0] === 'string'
        && (args.length === 1 || typeof args[1] === 'string' || args[1] instanceof URL)) {
        try { return new URL(...args); } catch { return undefined; }
      }
    }
    if (node.type !== 'CallExpression') return undefined;
    if (globalName(node.callee, 'require') && node.arguments.length === 1) return moduleValue(value(node.arguments[0]));
    if (node.callee.type === 'MemberExpression' && globalName(node.callee.object, 'process') && key(node.callee) === 'cwd' && !node.arguments.length) return root;
    const method = value(node.callee);
    const api = method?.flavor === 'posix' ? path.posix : method?.flavor === 'win32' ? path.win32 : path;
    const args = node.arguments.map(value);
    if (method?.kind === 'fileURLToPath' && args.length === 1) {
      try { return fileURLToPath(args[0]); } catch { return undefined; }
    }
    if (!args.every(arg => typeof arg === 'string')) return undefined;
    const paths = args.map(portablePath);
    if (method?.kind === 'join' && paths.length) return api.join(...paths);
    if (method?.kind === 'resolve') return api.resolve(portablePath(root), ...paths);
    if (method?.kind === 'dirname' && paths.length === 1) return api.dirname(paths[0]);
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
    const relative = path.relative(root, path.resolve(root, portablePath(target))).split(path.sep).join('/');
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
      schema: [{ type: 'object', additionalProperties: false, required: ['productionInventoryHash'], properties: {
        productionInventoryHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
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
        inspect = sourceReadAnalyzer({ filename, root, scopeManager: context.sourceCode.scopeManager, productionFiles: productionFiles ?? productionInventory(root, context.options[0].productionInventoryHash) });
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
