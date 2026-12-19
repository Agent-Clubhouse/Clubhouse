import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BASELINE_URL = new URL('./unit-test-timeout-reason-baseline.json', import.meta.url);

// The files vitest runs as unit tests (vitest.config.ts projects).
const UNIT_TEST_PATH = /^(?:src\/.+\.test\.tsx?|scripts\/.+\.test\.ts|test\/.+\.test\.ts)$/;

// Vitest 5.1.2: modifiers read as properties, and members called to get a test API or registrar.
const MODIFIERS = new Set(['concurrent', 'fails', 'only', 'skip', 'todo']);
const API_FACTORIES = new Set(['extend', 'runIf', 'skipIf']);
const TABLE_FACTORIES = new Set(['each', 'for']);
// Repository wrapper that returns the registration it is given.
const WRAPPER_NAME = 'ownedRegistration';
const WRAPPER_MODULE = 'test/dispatcher-work-owner';

// Comments that instruct a tool do not explain anything.
const DIRECTIVE = /^(?:eslint-(?:disable|enable|env)|@ts-(?:expect-error|ignore|nocheck|check)|prettier-ignore|(?:v8|c8|istanbul) ignore|@vitest-environment)\b/;
const BLOCK_DIRECTIVE = /^(?:eslint|globals?|exported)\s/;

function isValidBaselineKey(file) {
  return typeof file === 'string'
    && UNIT_TEST_PATH.test(file)
    && !file.includes('\\')
    && !file.split('/').some(segment => segment === '' || segment === '.' || segment === '..');
}

/**
 * Parse and validate the reviewed per-file unexplained-timeout baseline JSON.
 * @param {string} text
 * @returns {Record<string, number>}
 */
export function parseUnitTestTimeoutReasonBaseline(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Unit-test timeout reason baseline must be a JSON object.');
  }
  if (data.version !== 1) {
    throw new Error(`Unsupported unit-test timeout reason baseline version: ${String(data.version)}`);
  }
  if (!data.files || typeof data.files !== 'object' || Array.isArray(data.files)) {
    throw new Error('Unit-test timeout reason baseline must contain a "files" object.');
  }

  /** @type {Record<string, number>} */
  const files = {};
  for (const [file, count] of Object.entries(data.files)) {
    if (!isValidBaselineKey(file)) {
      throw new Error(`Invalid unit-test timeout reason baseline path: ${file}`);
    }
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
      throw new Error(`Invalid unit-test timeout reason baseline count for ${file}: ${String(count)}`);
    }
    files[file] = count;
  }
  return files;
}

/**
 * Load the checked-in per-file unexplained-timeout baseline.
 * @param {string | URL} [baselinePath]
 * @returns {Record<string, number>}
 */
export function loadUnitTestTimeoutReasonBaseline(baselinePath = BASELINE_URL) {
  return parseUnitTestTimeoutReasonBaseline(readFileSync(baselinePath, 'utf8'));
}

const unwrap = node => (
  node && ['TSAsExpression', 'TSTypeAssertion', 'TSNonNullExpression', 'TSSatisfiesExpression'].includes(node.type)
    ? unwrap(node.expression)
    : node
);

function findVariable(scope, name) {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name);
    if (variable) return variable;
  }
  return undefined;
}

const memberName = node => (
  node?.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier'
    ? node.property.name
    : undefined
);

function isExplanation(comment) {
  const text = comment.value.replace(/^[\s*!]+/, '');
  if (DIRECTIVE.test(text) || (comment.type === 'Block' && BLOCK_DIRECTIVE.test(text))) return false;
  return /\p{L}/u.test(text);
}

/**
 * Create the unit-test timeout explanation ratchet rule (#4529).
 *
 * It matches a numeric literal third argument, of any value, to a Vitest `it`/`test`
 * registration. The explanation is a comment between the callback and the number,
 * or after the number on its line. Comments above the test or inside the callback
 * do not count, and the rule cannot tell whether a comment is accurate.
 *
 * Not matched: constants, arithmetic, `{ timeout }` options, suites, hooks, and
 * test APIs imported from another module.
 *
 * The baseline counts unexplained timeouts per file, not which ones they are. So
 * removing one and adding another in the same file passes.
 * @param {{ root?: string }} [options]
 * @returns {import('eslint').Rule.RuleModule}
 */
export function createUnitTestTimeoutReasonRule({ root = ROOT } = {}) {
  return {
    meta: {
      type: 'problem',
      schema: [
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            baseline: {
              type: 'object',
              additionalProperties: { type: 'integer', minimum: 1 },
            },
          },
        },
      ],
      messages: {
        disallowed:
          'Explain this test timeout beside the number, for example `}, 30_000); // why it needs this`. Do not change the timeout just to satisfy this rule (#4529).',
        exceeded:
          'Unexplained test timeout count ({{actual}}) exceeds the reviewed #4529 budget ({{allowed}}) for {{file}}. Explain the new timeout beside the number.',
        stale:
          'Unexplained test timeout count ({{actual}}) is below the reviewed #4529 budget ({{allowed}}) for {{file}}. Lower or remove this entry in eslint-rules/unit-test-timeout-reason-baseline.json.',
      },
    },
    create(context) {
      const filename = context.filename ?? context.getFilename();
      const relative = path.relative(root, filename).split(path.sep).join('/');
      const baseline = context.options[0]?.baseline ?? {};
      const allowed = Object.hasOwn(baseline, relative) ? baseline[relative] : 0;
      const sourceCode = context.sourceCode ?? context.getSourceCode();
      const sites = [];

      const isWrapper = callee => {
        if (callee.type !== 'Identifier') return false;
        const definition = findVariable(sourceCode.getScope(callee), callee.name)?.defs[0];
        if (definition?.type !== 'ImportBinding' || definition.node.imported?.name !== WRAPPER_NAME) return false;
        const source = definition.parent.source.value;
        if (!source.startsWith('.')) return false;
        const target = path.relative(root, path.resolve(path.dirname(filename), source)).replace(/\\/g, '/');
        return target.replace(/\.[jt]s$/, '') === WRAPPER_MODULE;
      };

      // Whether an expression evaluates to Vitest's `it`/`test`, or a modified form of it.
      const isTestApi = (expression, seen = new Set()) => {
        const node = unwrap(expression);
        if (!node) return false;
        if (node.type === 'Identifier') {
          const variable = findVariable(sourceCode.getScope(node), node.name);
          // `globals: true` provides `it` and `test` without an import.
          if (!variable?.defs.length) return node.name === 'it' || node.name === 'test';
          if (seen.has(variable) || variable.defs.length !== 1) return false;
          seen.add(variable);
          const [definition] = variable.defs;
          if (definition.type === 'ImportBinding') {
            // `import x = require()` has no source.
            return definition.parent.source?.value === 'vitest'
              && ['it', 'test'].includes(definition.node.imported?.name);
          }
          // A const alias. Parameters, functions and other locals shadow the test API.
          return definition.type === 'Variable'
            && definition.parent?.kind === 'const'
            && definition.node.id.type === 'Identifier'
            && isTestApi(definition.node.init, seen);
        }
        if (node.type === 'MemberExpression') {
          return MODIFIERS.has(memberName(node)) && isTestApi(node.object, seen);
        }
        if (node.type === 'ConditionalExpression') {
          return isTestApi(node.consequent, new Set(seen)) && isTestApi(node.alternate, new Set(seen));
        }
        if (node.type === 'CallExpression') {
          if (isWrapper(node.callee)) return isTestApi(node.arguments[0], seen);
          return API_FACTORIES.has(memberName(node.callee)) && isTestApi(node.callee.object, seen);
        }
        return false;
      };

      // A test API, or the function returned by `.each`/`.for` (called or tagged).
      const isRegistrar = callee => {
        const node = unwrap(callee);
        const table = node.type === 'CallExpression' ? node.callee
          : node.type === 'TaggedTemplateExpression' ? node.tag
            : undefined;
        if (TABLE_FACTORIES.has(memberName(table))) return isTestApi(table.object);
        return isTestApi(node);
      };

      const isExplained = (callback, timeout) => sourceCode.getAllComments().some(comment => {
        if (!isExplanation(comment)) return false;
        if (comment.range[0] >= callback.range[1] && comment.range[1] <= timeout.range[0]) return true;
        return comment.range[0] >= timeout.range[1]
          && comment.loc.start.line === timeout.loc.end.line
          && sourceCode.getTokensBetween(timeout, comment).every(token => [')', ',', ';'].includes(token.value));
      });

      return {
        CallExpression(node) {
          const [, callback, timeout] = node.arguments;
          if (timeout?.type !== 'Literal' || typeof timeout.value !== 'number') return;
          if (!isRegistrar(node.callee)) return;
          if (!isExplained(callback, timeout)) sites.push(timeout);
        },
        'Program:exit'(node) {
          if (sites.length > allowed) {
            for (const site of sites.slice(allowed)) {
              if (allowed === 0) {
                context.report({ node: site, messageId: 'disallowed' });
              } else {
                context.report({
                  node: site,
                  messageId: 'exceeded',
                  data: {
                    actual: String(sites.length),
                    allowed: String(allowed),
                    file: relative,
                  },
                });
              }
            }
          } else if (sites.length < allowed) {
            context.report({
              node,
              messageId: 'stale',
              data: {
                actual: String(sites.length),
                allowed: String(allowed),
                file: relative,
              },
            });
          }
        },
      };
    },
  };
}

/** @type {import('eslint').Rule.RuleModule} */
export const requireUnitTestTimeoutReason = createUnitTestTimeoutReasonRule();
