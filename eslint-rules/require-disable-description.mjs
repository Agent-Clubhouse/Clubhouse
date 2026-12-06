/** Require the justification that ESLint itself parses after a disable's `--`. */
export const requireDisableDescription = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      missing: 'Explain this ESLint disable with -- <reason>.',
    },
  },
  create(context) {
    return {
      Program() {
        // Use ESLint's directive parser: line/block support, rule lists, and
        // justification delimiters must agree with the suppression they describe.
        for (const directive of context.sourceCode.getDisableDirectives().directives) {
          if (directive.type !== 'enable' && !directive.justification.trim()) {
            context.report({ loc: directive.node.loc, messageId: 'missing' });
          }
        }
      },
    };
  },
};
