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

// Characters a flat-config `files` glob would read as syntax (including extglob prefixes).
const GLOB_CHARACTER = /[*?[\]{}()!+@]/;

/**
 * Repo-relative path with only the native separator normalized to `/`, computed the same way for the
 * rule's lookup and the exact-match scopes. On POSIX a backslash is an ordinary filename character,
 * so it must not alias a directory separator; baseline keys reject backslashes outright.
 */
function repoRelative(root, filename) {
  return path.relative(root, path.resolve(filename)).split(path.sep).join('/');
}

/**
 * Split a validated baseline into the option scopes the ESLint config applies (#4524).
 *
 * ESLint reuses a cached result only when the file content and the file's resolved config
 * (rule options included) are unchanged. Passing the whole baseline to every unit test
 * would invalidate all of them on any row edit, so each row gets its own scope holding only
 * that row; the rule's own lookup (own property, default zero) is unchanged.
 * A row whose literal path contains glob syntax cannot be written as an exact glob (backslash
 * escapes do not survive Windows separator handling), so its scope matches with a predicate.
 * The locked @eslint/config-array accepts function entries in `files` and calls them with the
 * unprocessed absolute path (pathMatches); the predicate compares the same normalized
 * repo-relative path the rule uses. No scope can match any other file.
 * @param {Record<string, number>} baseline already validated by parseUnitTestLiteralSleepBaseline
 * @param {{ root?: string }} [options]
 * @returns {{ files: (string | ((filePath: string) => boolean))[], baseline: Record<string, number> }[]}
 */
export function unitTestLiteralSleepBaselineScopes(baseline, { root = ROOT } = {}) {
  return Object.entries(baseline).map(([file, count]) => ({
    files: [GLOB_CHARACTER.test(file) ? filePath => repoRelative(root, filePath) === file : file],
    baseline: { [file]: count },
  }));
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
 * constants or wrapped callbacks. The reviewed baseline reaches the rule through its
 * options, scoped per file by unitTestLiteralSleepBaselineScopes, so ESLint's content
 * cache invalidates exactly the files whose budget changed.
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
      const relative = repoRelative(root, filename);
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
