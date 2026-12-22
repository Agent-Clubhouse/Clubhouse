// `isRecord` (src/shared/records.ts) and `errorText` (src/shared/error-text.ts)
// had been written out again in about 200 files. This finds a function that is
// nothing but one of them, whatever it is called.
const HOMES = { isRecord: 'src/shared/records.ts', errorText: 'src/shared/error-text.ts' };

const is = (node, name) => node.type === 'Identifier' && node.name === name;
const terms = node => (node.type === 'LogicalExpression' && node.operator === '&&' ? [...terms(node.left), ...terms(node.right)] : [node]);
const calls = (node, callee, name) => node.type === 'CallExpression' && node.arguments.length === 1 && is(node.arguments[0], name) && callee(node.callee);

/** What one part of `a && b && c` asks about `name`. */
function asks(node, name) {
  if (node.type === 'BinaryExpression' && node.operator === '!==' && is(node.left, name) && node.right.type === 'Literal' && node.right.value === null) return 'exists';
  if (node.type === 'BinaryExpression' && node.operator === '===' && node.left.type === 'UnaryExpression' && node.left.operator === 'typeof'
    && is(node.left.argument, name) && node.right.value === 'object') return 'object';
  if (calls(node, callee => is(callee, 'Boolean'), name)) return 'exists';
  if (node.type !== 'UnaryExpression' || node.operator !== '!') return undefined;
  if (node.argument.type === 'UnaryExpression' && node.argument.operator === '!' && is(node.argument.argument, name)) return 'exists';
  return calls(node.argument, callee => callee.type === 'MemberExpression' && is(callee.object, 'Array') && is(callee.property, 'isArray'), name) ? 'not a list' : undefined;
}

function helperIn(answer, name) {
  if (answer.type === 'ConditionalExpression') {
    const { test, consequent, alternate } = answer;
    return test.type === 'BinaryExpression' && test.operator === 'instanceof' && is(test.left, name) && is(test.right, 'Error')
      && consequent.type === 'MemberExpression' && is(consequent.object, name) && is(consequent.property, 'message')
      && calls(alternate, callee => is(callee, 'String'), name) ? 'errorText' : undefined;
  }
  const parts = terms(answer).map(part => asks(part, name));
  return parts.length === 3 && ['exists', 'object', 'not a list'].every(part => parts.includes(part)) ? 'isRecord' : undefined;
}

/** @type {import('eslint').Rule.RuleModule} */
export const noHelperCopies = {
  meta: {
    type: 'suggestion',
    schema: [],
    messages: { copy: 'This is {{name}} again. Import it from {{home}}.' },
  },
  create(context) {
    const check = node => {
      if (node.params.length !== 1 || node.params[0].type !== 'Identifier') return;
      const only = node.body.type === 'BlockStatement' ? node.body.body.length === 1 && node.body.body[0].type === 'ReturnStatement' && node.body.body[0].argument : node.body;
      const name = only && helperIn(only, node.params[0].name);
      if (name) context.report({ node, messageId: 'copy', data: { name, home: HOMES[name] } });
    };
    return { FunctionDeclaration: check, FunctionExpression: check, ArrowFunctionExpression: check };
  },
};
