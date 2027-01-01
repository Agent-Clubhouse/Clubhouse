/**
 * clubhouse-state/state-write-catch (#4524 Part A step 5).
 *
 * A `catch` that receives a failed persistent write must `throw`, call `tel.*`
 * or `reportMainProcessError`, or call `appLog` at warn, error or fatal, or
 * `logFailure` imported from log-failure at its default warn or a literal
 * warn, error or fatal.
 * Comments don't count, `telemetry-exempt:` included. This adds to
 * catch-must-report, which still applies on its own terms.
 *
 * Deliberately narrow. Only Node `fs` calls, recognised by what they were
 * imported from rather than by method name, and only when their failure lands
 * in this catch: sync calls, and promise calls that are directly awaited.
 * Nested functions are skipped. A nested `try` with its own catch handles what
 * its block throws, unless that catch plainly rethrows it, and never what its
 * catch or finally throws. Conditional and wrapped rethrows aren't followed.
 */
const FS_WRITES = ['writeFile', 'appendFile', 'rename', 'rm', 'rmdir', 'unlink', 'copyFile', 'cp', 'truncate'];
const PROMISE_WRITES = new Set(FS_WRITES);
const SYNC_WRITES = new Set(FS_WRITES.map((name) => `${name}Sync`));
const FS_MODULES = new Set(['fs', 'node:fs']);
const FS_PROMISE_MODULES = new Set(['fs/promises', 'node:fs/promises']);
const LOG_LEVELS = new Set(['warn', 'error', 'fatal']);
const LOG_FAILURE_MODULE = /(?:^|\/)log-failure(?:\.[cm]?[jt]s)?$/;

function isFunction(node) {
  return node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression';
}

/** A `throw error` of the caught `error`, directly in the catch body. */
function rethrows({ param, body }) {
  return param?.type === 'Identifier' && body.body.some((statement) => statement.type === 'ThrowStatement'
    && statement.argument.type === 'Identifier' && statement.argument.name === param.name);
}

/**
 * Whether any node that runs as part of `node`, and can fail or act outwards,
 * passes `test`. Looking for writes, a nested catch counts, and so does its
 * `try` block if the catch rethrows. Looking for handling, neither does: a
 * nested catch only runs when its own block fails.
 */
function runs(node, test, findingWrites) {
  if (!node || typeof node.type !== 'string' || isFunction(node)) return false;
  const visit = (child) => runs(child, test, findingWrites);
  if (node.type === 'TryStatement' && node.handler) {
    if (findingWrites && ((rethrows(node.handler) && visit(node.block)) || visit(node.handler.body))) return true;
    return visit(node.finalizer);
  }
  if (test(node)) return true;
  return Object.entries(node).some(([key, child]) => key !== 'parent'
    && (Array.isArray(child) ? child.some(visit) : visit(child)));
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
      // TypeScript's `import x = require(...)` is also an ImportBinding, with no `source`.
      if (definition?.type !== 'ImportBinding' || definition.parent.type !== 'ImportDeclaration') return null;
      const { node, parent } = definition;
      return { source: parent.source.value, name: node.type === 'ImportSpecifier' ? node.imported.name : null };
    }

    /** Whether `node` is `undefined` or `void 0`, which leaves a default parameter in place. */
    function isUndefined(node) {
      if (node.type === 'Identifier') return node.name === 'undefined' && importOf(node) === null && !declared(node);
      return node.type === 'UnaryExpression' && node.operator === 'void' && node.argument.type === 'Literal';
    }

    function declared(identifier) {
      let scope = context.sourceCode.getScope(identifier);
      while (scope && !scope.set.has(identifier.name)) scope = scope.upper;
      return Boolean(scope?.set.get(identifier.name)?.defs.length);
    }

    /** `logFailure` from log-failure, at its default warn level or a literal warn, error or fatal. */
    function logsFailure(node) {
      const imported = importOf(node.callee);
      if (!imported || imported.name !== 'logFailure' || !LOG_FAILURE_MODULE.test(imported.source)) return false;
      if (node.arguments.slice(0, 5).some((arg) => arg.type === 'SpreadElement')) return false;
      const level = node.arguments[4];
      if (!level || isUndefined(level)) return true;
      return level.type === 'Literal' && LOG_LEVELS.has(level.value);
    }

    function handles(node) {
      if (node.type === 'ThrowStatement') return true;
      if (node.type !== 'CallExpression') return false;
      const { callee } = node;
      if (callee.type === 'MemberExpression') return callee.object.type === 'Identifier' && callee.object.name === 'tel';
      if (callee.name === 'reportMainProcessError') return true;
      if (callee.type === 'Identifier' && logsFailure(node)) return true;
      return callee.name === 'appLog' && LOG_LEVELS.has(node.arguments[1]?.value);
    }

    /** 'fs' for the `fs` module object, 'promises' for the promise API object. */
    function fsObject(node) {
      if (node.type === 'MemberExpression') {
        // `fs[promises]` reads a variable, not the promise API.
        return !node.computed && node.property.name === 'promises' && fsObject(node.object) === 'fs' ? 'promises' : null;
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
      return FS_PROMISE_MODULES.has(source) && PROMISE_WRITES.has(name) ? 'async' : null;
    }

    function isWrite(node) {
      if (node.type !== 'CallExpression') return false;
      const kind = writeKind(node.callee);
      // An un-awaited or returned promise rejects past the surrounding catch.
      return kind === 'sync' || (kind === 'async' && node.parent.type === 'AwaitExpression');
    }

    return {
      CatchClause(node) {
        if (runs(node.parent.block, isWrite, true) && !runs(node.body, handles, false)) {
          context.report({ node, messageId: 'unhandled' });
        }
      },
    };
  },
};
