// handleWsMessage replies through safeSend, never by calling send on the socket
// itself (#4519). eslint.config.mjs applies this to annex-server.ts only. It reads
// direct calls on `ws`; it does not follow aliases or helpers called from the handler.
const HANDLER = 'handleWsMessage';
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
      rawSend: `${HANDLER} must send through safeSend(ws, …), which skips a socket that is no longer open.`,
      missingHandler: `No top-level function ${HANDLER} here, so the raw-send check covers nothing. Point this rule at the handler.`,
      noSafeSend: `${HANDLER} makes no safeSend(ws, …) call, so the raw-send check no longer covers its replies. Update this rule with the handler.`,
    },
  },
  create(context) {
    let handler;
    let inside = false;
    let usesSafeSend = false;
    const isHandler = node => node.id?.name === HANDLER && ['Program', 'ExportNamedDeclaration'].includes(node.parent.type);
    return {
      FunctionDeclaration(node) {
        if (!isHandler(node)) return;
        handler = node;
        inside = true;
      },
      'FunctionDeclaration:exit'(node) {
        if (node === handler) inside = false;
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
        if (!handler) context.report({ node, messageId: 'missingHandler' });
        else if (!usesSafeSend) context.report({ node: handler.id, messageId: 'noSafeSend' });
      },
    };
  },
};
