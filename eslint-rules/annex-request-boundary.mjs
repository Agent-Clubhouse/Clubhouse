// Applied only to the Annex client and startup probe by eslint.config.mjs.
// Type-only references are safe: they cannot start a request outside the transport.
const TRANSPORT_MODULES = new Set(['http', 'https', 'node:http', 'node:https']);
const moduleName = node => node?.type === 'Literal' ? node.value
  : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined;

/** @type {import('eslint').Rule.RuleModule} */
export const annexRequestBoundary = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      transportImport: 'Annex HTTP requests must go through annex-request.ts, which settles requests and pins TLS (#4406, #5698). Use import type for HTTP types.',
    },
  },
  create(context) {
    const check = (node, source) => {
      if (TRANSPORT_MODULES.has(moduleName(source))) context.report({ node, messageId: 'transportImport' });
    };
    return {
      ImportDeclaration(node) {
        if (node.importKind === 'type') return;
        if (node.specifiers.length && node.specifiers.every(specifier => specifier.importKind === 'type')) return;
        check(node, node.source);
      },
      CallExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') check(node, node.arguments[0]);
      },
      TSImportEqualsDeclaration(node) {
        if (node.importKind !== 'type' && node.moduleReference.type === 'TSExternalModuleReference') check(node, node.moduleReference.expression);
      },
      ImportExpression(node) { check(node, node.source); },
      ExportNamedDeclaration(node) {
        if (node.exportKind === 'type') return;
        if (node.specifiers.length && node.specifiers.every(specifier => specifier.exportKind === 'type')) return;
        check(node, node.source);
      },
      ExportAllDeclaration(node) {
        if (node.exportKind !== 'type') check(node, node.source);
      },
    };
  },
};
