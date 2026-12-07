import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BASELINE_URL = new URL('./unit-test-literal-sleep-baseline.json', import.meta.url);

// The files vitest runs as unit tests (vitest.config.ts projects). E2E specs,
// QA drivers, test helpers and production code are deliberately not baselined.
const UNIT_TEST_PATH = /^(?:src\/.+\.test\.tsx?|scripts\/.+\.test\.ts|test\/.+\.test\.ts)$/;

function isValidBaselineKey(file) {
  return typeof file === 'string'
    && UNIT_TEST_PATH.test(file)
    && !file.includes('\\')
    && !file.split('/').some(segment => segment === '' || segment === '.' || segment === '..');
}

/**
 * Parse and validate the reviewed per-file literal-sleep baseline JSON.
 * @param {string} text
 * @returns {Record<string, number>}
 */
export function parseUnitTestLiteralSleepBaseline(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Unit-test literal sleep baseline must be a JSON object.');
  }
  if (data.version !== 1) {
    throw new Error(`Unsupported unit-test literal sleep baseline version: ${String(data.version)}`);
  }
  if (!data.files || typeof data.files !== 'object' || Array.isArray(data.files)) {
    throw new Error('Unit-test literal sleep baseline must contain a "files" object.');
  }

  /** @type {Record<string, number>} */
  const files = {};
  for (const [file, count] of Object.entries(data.files)) {
    if (!isValidBaselineKey(file)) {
      throw new Error(`Invalid unit-test literal sleep baseline path: ${file}`);
    }
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
      throw new Error(`Invalid unit-test literal sleep baseline count for ${file}: ${String(count)}`);
    }
    files[file] = count;
  }
  return files;
}

/**
 * Load the checked-in per-file literal-sleep baseline.
 * @param {string | URL} [baselinePath]
 * @returns {Record<string, number>}
 */
export function loadUnitTestLiteralSleepBaseline(baselinePath = BASELINE_URL) {
  return parseUnitTestLiteralSleepBaseline(readFileSync(baselinePath, 'utf8'));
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

/**
 * Create the unit-test literal Promise sleep ratchet rule (#4529).
 *
 * It matches `setTimeout(<resolve>, <numeric literal>)` where `<resolve>` is the
 * first parameter of a built-in `new Promise(...)` executor, under any parameter name
 * (`resolve`, `r`, `res`). It is purely syntactic: it cannot tell a real sleep
 * from a call that a fake-timer test advances, and it does not follow helpers,
 * constants or wrapped callbacks. Passing the reviewed per-file baseline via
 * rule options makes ESLint's content cache invalidate when any budget changes.
 * @param {{ root?: string }} [options]
 * @returns {import('eslint').Rule.RuleModule}
 */
export function createUnitTestLiteralSleepRule({ root = ROOT } = {}) {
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
          'Do not add a literal Promise sleep (setTimeout(resolve, <number>)) to a unit test. Wait for the observable condition (vi.waitFor, an awaited event) or use fake timers (#4529).',
        exceeded:
          'Literal Promise sleep count ({{actual}}) exceeds the reviewed #4529 budget ({{allowed}}) for {{file}}. Wait for the observable condition or use fake timers.',
        stale:
          'Literal Promise sleep count ({{actual}}) is below the reviewed #4529 budget ({{allowed}}) for {{file}}. Lower or remove this entry in eslint-rules/unit-test-literal-sleep-baseline.json.',
      },
    },
    create(context) {
      const filename = context.filename ?? context.getFilename();
      const relative = path.relative(root, filename).replace(/\\/g, '/');
      const baseline = context.options[0]?.baseline ?? {};
      const allowed = Object.hasOwn(baseline, relative) ? baseline[relative] : 0;
      const sourceCode = context.sourceCode ?? context.getSourceCode();
      const sites = [];

      const isGlobalSetTimeout = (callee, scope) => (
        callee.type === 'Identifier'
        && callee.name === 'setTimeout'
        && !(findVariable(scope, 'setTimeout')?.defs.length)
      );

      const isPromiseExecutorResolve = (identifier, scope) => {
        const variable = findVariable(scope, identifier.name);
        if (variable?.defs.length !== 1) return false;
        const [definition] = variable.defs;
        if (definition.type !== 'Parameter') return false;
        const executor = definition.node;
        const parent = executor.parent;
        return (
          (executor.type === 'ArrowFunctionExpression' || executor.type === 'FunctionExpression')
          && executor.params[0] === definition.name
          && parent?.type === 'NewExpression'
          && parent.callee.type === 'Identifier'
          && parent.callee.name === 'Promise'
          && parent.arguments[0] === executor
          // A lexically shadowed Promise (local class, parameter, import) is not the built-in.
          && !(findVariable(sourceCode.getScope(parent), 'Promise')?.defs.length)
        );
      };

      return {
        CallExpression(node) {
          if (node.arguments.length !== 2) return;
          const [callback, delay] = node.arguments;
          if (delay.type !== 'Literal' || typeof delay.value !== 'number') return;
          const resolve = unwrap(callback);
          if (resolve.type !== 'Identifier') return;
          const scope = sourceCode.getScope(node);
          if (!isGlobalSetTimeout(node.callee, scope)) return;
          if (isPromiseExecutorResolve(resolve, scope)) sites.push(node);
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
export const noUnitTestLiteralSleep = createUnitTestLiteralSleepRule();
