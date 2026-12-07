/**
 * clubhouse-state/state-write-catch (#4524 Part A step 5).
 *
 * A `catch` that receives a failed persistent write must `throw`, call `tel.*`
 * or `reportMainProcessError`, or call `appLog` at warn, error or fatal.
 * Comments don't count, `telemetry-exempt:` included. This adds to
 * catch-must-report, which still applies on its own terms.
 *
 * Deliberately narrow. Writes are recognised by what they were imported from,
 * not by method name, and only when their failure lands in this catch: sync
 * calls, and promise calls that are directly awaited. Nested functions and
 * nested `try`s with their own catch are skipped, in the `try` and the catch.
 */
const FS_WRITES = ['writeFile', 'appendFile', 'rename', 'rm', 'rmdir', 'unlink', 'copyFile', 'cp', 'truncate'];
const PROMISE_WRITES = new Set(FS_WRITES);
const SYNC_WRITES = new Set(FS_WRITES.map((name) => `${name}Sync`));
const FS_MODULES = new Set(['fs', 'node:fs']);
const FS_PROMISE_MODULES = new Set(['fs/promises', 'node:fs/promises']);
/** The modules that export an async `saveSettings`. */
const SETTINGS_MODULES = new Set([
  'annex-settings', 'badge-settings', 'chat-runtime-settings', 'experimental-settings', 'free-agent-settings',
  'headless-settings', 'log-settings', 'notification-service', 'orchestration-settings', 'orchestrator-settings',
  'session-settings', 'sound-service', 'source-control-settings', 'theme-service', 'update-settings',
]);
const LOG_LEVELS = new Set(['warn', 'error', 'fatal']);

function isFunction(node) {
  return node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression';
}

/** Whether any node that runs as part of `node`, and isn't caught within it, passes `test`. */
function runs(node, test) {
  if (!node || typeof node.type !== 'string' || isFunction(node)) return false;
  if (node.type === 'TryStatement' && node.handler) return runs(node.finalizer, test);
  if (test(node)) return true;
  return Object.entries(node).some(([key, child]) => key !== 'parent'
    && (Array.isArray(child) ? child.some((item) => runs(item, test)) : runs(child, test)));
}

function handles(node) {
  if (node.type === 'ThrowStatement') return true;
  if (node.type !== 'CallExpression') return false;
  const { callee } = node;
  if (callee.type === 'MemberExpression') return callee.object.type === 'Identifier' && callee.object.name === 'tel';
  if (callee.name === 'reportMainProcessError') return true;
  return callee.name === 'appLog' && LOG_LEVELS.has(node.arguments[1]?.value);
}

export const stateWriteCatch = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      unhandled:
        'A failed write lands in this catch. Log it with appLog at warn or higher (a fixed message, not the raw error), report it or rethrow it. A comment is not enough.',
    },
  },
  create(context) {
    /** The import an identifier refers to; `name` is null for a default or namespace import. */
    function importOf(identifier) {
      let scope = context.sourceCode.getScope(identifier);
      while (scope && !scope.set.has(identifier.name)) scope = scope.upper;
      const definition = scope?.set.get(identifier.name).defs[0];
      if (definition?.type !== 'ImportBinding') return null;
      const { node, parent } = definition;
      return { source: parent.source.value, name: node.type === 'ImportSpecifier' ? node.imported.name : null };
    }

    /** 'fs' for the `fs` module object, 'promises' for the promise API object. */
    function fsObject(node) {
      if (node.type === 'MemberExpression') {
        return node.property.name === 'promises' && fsObject(node.object) === 'fs' ? 'promises' : null;
      }
      const imported = node.type === 'Identifier' ? importOf(node) : null;
      if (!imported) return null;
      if (FS_MODULES.has(imported.source)) {
        if (imported.name === null) return 'fs';
        return imported.name === 'promises' ? 'promises' : null;
      }
      return FS_PROMISE_MODULES.has(imported.source) && imported.name === null ? 'promises' : null;
    }

    /** 'sync' or 'async' for a supported persistent write, otherwise null. */
    function writeKind(callee) {
      if (callee.type === 'MemberExpression') {
        if (callee.computed) return null;
        const api = fsObject(callee.object);
        if (api === 'promises') return PROMISE_WRITES.has(callee.property.name) ? 'async' : null;
        return api === 'fs' && SYNC_WRITES.has(callee.property.name) ? 'sync' : null;
      }
      const imported = callee.type === 'Identifier' ? importOf(callee) : null;
      if (!imported) return null;
      const { source, name } = imported;
      if (FS_MODULES.has(source)) return SYNC_WRITES.has(name) ? 'sync' : null;
      if (FS_PROMISE_MODULES.has(source)) return PROMISE_WRITES.has(name) ? 'async' : null;
      if (!source.startsWith('.')) return null;
      const file = source.slice(source.lastIndexOf('/') + 1);
      if (file === 'settings-store') {
        if (name === 'replaceFileSync') return 'sync';
        return name === 'replaceFile' ? 'async' : null;
      }
      return name === 'saveSettings' && SETTINGS_MODULES.has(file) ? 'async' : null;
    }

    function isWrite(node) {
      if (node.type !== 'CallExpression') return false;
      const kind = writeKind(node.callee);
      // An un-awaited or returned promise rejects past the surrounding catch.
      return kind === 'sync' || (kind === 'async' && node.parent.type === 'AwaitExpression');
    }

    return {
      CatchClause(node) {
        if (runs(node.parent.block, isWrite) && !runs(node.body, handles)) {
          context.report({ node, messageId: 'unhandled' });
        }
      },
    };
  },
};
