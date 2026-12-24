// handleWsMessage and the functions in its controlMessages table reply through safeSend,
// never by calling send on the socket itself (#4519). eslint.config.mjs applies this to annex-server.ts only. It reads
// direct calls on `ws`; it does not follow aliases or helpers called from the handler.
const HANDLER = 'handleWsMessage';
const TABLE = 'controlMessages';
const WRAPPERS = new Set(['ChainExpression', 'TSAsExpression', 'TSInstantiationExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion']);

const unwrap = node => (node && WRAPPERS.has(node.type) ? unwrap(node.expression) : node);
const propertyName = member => {
  if (!member.computed) return member.property.name;
  return member.property.type === 'Literal' ? member.property.value : undefined;
};
// `ws`, or a socket held as `something.ws`.
const isSocket = node => (node?.type === 'Identifier' && node.name === 'ws')
  || (node?.type === 'MemberExpression' && propertyName(node) === 'ws');

/** @type {import('eslint').Rule.RuleModule} */
export const wsHandlerSafeSend = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      hiddenEntry: `Write each ${TABLE} entry here as a function whose first parameter is ws, so its sends can be checked.`,
      rawSend: `${HANDLER} and ${TABLE} must send through safeSend(ws, …), which skips a socket that is no longer open.`,
      missingHandler: `No top-level {{ name }} here, so the raw-send check covers nothing. Point this rule at the handler.`,
      noSafeSend: `${HANDLER} makes no safeSend(ws, …) call, so the raw-send check no longer covers its replies. Update this rule with the handler.`,
    },
  },
  create(context) {
    let handler;
    let table;
    let inside = false;
    let usesSafeSend = false;
    const atTopLevel = statement => ['Program', 'ExportNamedDeclaration'].includes(statement.parent.type);
    const isHandler = node => node.id?.name === HANDLER && atTopLevel(node);
    return {
      FunctionDeclaration(node) {
        if (!isHandler(node)) return;
        handler = node;
        inside = true;
      },
      'FunctionDeclaration:exit'(node) {
        if (node === handler) inside = false;
      },
      VariableDeclarator(node) {
        if (node.id.name !== TABLE || unwrap(node.init)?.type !== 'ObjectExpression' || !atTopLevel(node.parent)) return;
        table = node;
        inside = true;
        // A function from elsewhere, or a socket under another name, would send without being seen.
        for (const entry of unwrap(node.init).properties) {
          const run = unwrap(entry.value);
          if (!['ArrowFunctionExpression', 'FunctionExpression'].includes(run?.type) || run.params[0]?.name !== 'ws') {
            context.report({ node: entry, messageId: 'hiddenEntry' });
          }
        }
      },
      'VariableDeclarator:exit'(node) {
        if (node === table) inside = false;
      },
      CallExpression(node) {
        if (!inside) return;
        const callee = unwrap(node.callee);
        if (callee.type === 'Identifier' && callee.name === 'safeSend') {
          const target = unwrap(node.arguments[0]);
          if (target?.type === 'Identifier' && target.name === 'ws') usesSafeSend = true;
        } else if (callee.type === 'MemberExpression' && propertyName(callee) === 'send' && isSocket(unwrap(callee.object))) {
          context.report({ node, messageId: 'rawSend' });
        }
      },
      'Program:exit'(node) {
        if (!handler) context.report({ node, messageId: 'missingHandler', data: { name: `function ${HANDLER}` } });
        else if (!table) context.report({ node, messageId: 'missingHandler', data: { name: `object ${TABLE}` } });
        else if (!usesSafeSend) context.report({ node: handler.id, messageId: 'noSafeSend' });
      },
    };
  },
};
