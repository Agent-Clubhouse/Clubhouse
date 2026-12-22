import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BASELINE_URL = new URL('./provider-id-comparison-baseline.json', import.meta.url);

/** The files the rule applies to; eslint.config.mjs scopes it with these two lists. */
export const PROVIDER_ID_COMPARISON_FILES = ['src/**/*.{ts,tsx}'];
/** Provider implementations, and test and fixture files, may name a CLI. */
export const PROVIDER_ID_COMPARISON_IGNORES = [
  'src/main/orchestrators/**',
  'src/shared/providers/**',
  '**/*.{test,spec,qa}.{ts,tsx}',
  '**/__tests__/**',
  '**/__fixtures__/**',
  '**/testing/**',
];

const SOURCE_PATH = /^src\/.+\.tsx?$/;
// The same exclusions as PROVIDER_ID_COMPARISON_IGNORES: a row for one would never be checked.
const EXCLUDED_PATH = /^src\/(?:main\/orchestrators|shared\/providers)\/|\.(?:test|spec|qa)\.tsx?$|\/(?:__tests__|__fixtures__|testing)\//;

function isValidBaselineKey(file) {
  return SOURCE_PATH.test(file)
    && !EXCLUDED_PATH.test(file)
    && !file.includes('\\')
    && !file.split('/').some(segment => segment === '' || segment === '.' || segment === '..');
}

/**
 * Parse and validate the reviewed per-file CLI-id comparison baseline JSON.
 * @param {string} text
 * @returns {Record<string, number>}
 */
export function parseProviderIdComparisonBaseline(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Provider id comparison baseline must be a JSON object.');
  }
  if (data.version !== 1) {
    throw new Error(`Unsupported provider id comparison baseline version: ${String(data.version)}`);
  }
  if (!data.files || typeof data.files !== 'object' || Array.isArray(data.files)) {
    throw new Error('Provider id comparison baseline must contain a "files" object.');
  }

  /** @type {Record<string, number>} */
  const files = {};
  for (const [file, count] of Object.entries(data.files)) {
    if (!isValidBaselineKey(file)) {
      throw new Error(`Invalid provider id comparison baseline path: ${file}`);
    }
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
      throw new Error(`Invalid provider id comparison baseline count for ${file}: ${String(count)}`);
    }
    files[file] = count;
  }
  return files;
}

/**
 * Load the checked-in per-file CLI-id comparison baseline.
 * @param {string | URL} [baselinePath]
 * @returns {Record<string, number>}
 */
export function loadProviderIdComparisonBaseline(baselinePath = BASELINE_URL) {
  return parseProviderIdComparisonBaseline(readFileSync(baselinePath, 'utf8'));
}

const WRAPPERS = new Set([
  'ChainExpression', 'TSAsExpression', 'TSTypeAssertion', 'TSNonNullExpression', 'TSSatisfiesExpression',
]);
const unwrap = node => (node && WRAPPERS.has(node.type) ? unwrap(node.expression) : node);

const PROVIDER_IDS = new Set(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']);
const PROVIDER_ID_CONSTANT = 'ANTIGRAVITY_PROVIDER_ID';

function isProviderId(node) {
  const value = unwrap(node);
  if (value?.type === 'Literal') return PROVIDER_IDS.has(value.value);
  if (value?.type === 'TemplateLiteral') {
    return value.expressions.length === 0 && PROVIDER_IDS.has(value.quasis[0].value.cooked);
  }
  return value?.type === 'Identifier' && value.name === PROVIDER_ID_CONSTANT;
}

const EQUALITY = new Set(['===', '!==', '==', '!=']);

/**
 * Create the CLI-id comparison ratchet (#5489).
 *
 * It matches an equality comparison with a built-in provider id (or
 * ANTIGRAVITY_PROVIDER_ID) on either side. It is purely syntactic: it does not
 * follow an id copied into another constant, `switch` cases, set or array
 * lookups, or object keys. Passing the reviewed per-file counts via rule options
 * makes ESLint's content cache invalidate when one changes.
 * @param {{ root?: string }} [options]
 * @returns {import('eslint').Rule.RuleModule}
 */
export function createProviderIdComparisonRule({ root = ROOT } = {}) {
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
          'Do not compare CLI ids. Put the behaviour on ProviderDescriptor (src/shared/providers/descriptors.ts) or OrchestratorProvider and read it from there (#5489).',
        exceeded:
          'CLI id comparison count ({{actual}}) exceeds the reviewed #5489 budget ({{allowed}}) for {{file}}. The budget counts the whole file, so the comparison reported here may be an older one; check what your change added. Use ProviderDescriptor or OrchestratorProvider instead.',
        stale:
          'CLI id comparison count ({{actual}}) is below the reviewed #5489 budget ({{allowed}}) for {{file}}. Lower or remove this entry in eslint-rules/provider-id-comparison-baseline.json.',
      },
    },
    create(context) {
      const filename = context.filename ?? context.getFilename();
      const relative = path.relative(root, filename).split(path.sep).join('/');
      const baseline = context.options[0]?.baseline ?? {};
      const allowed = Object.hasOwn(baseline, relative) ? baseline[relative] : 0;
      const sites = [];

      return {
        BinaryExpression(node) {
          if (!EQUALITY.has(node.operator)) return;
          if (isProviderId(node.left) || isProviderId(node.right)) sites.push(node);
        },
        'Program:exit'(node) {
          const data = { actual: String(sites.length), allowed: String(allowed), file: relative };
          if (sites.length > allowed) {
            // The budget is a count, so the sites past it in source order are reported.
            const ordered = [...sites].sort((a, b) => a.range[0] - b.range[0]);
            for (const site of ordered.slice(allowed)) {
              context.report({ node: site, messageId: allowed === 0 ? 'disallowed' : 'exceeded', data });
            }
          } else if (sites.length < allowed) {
            context.report({ node, messageId: 'stale', data });
          }
        },
      };
    },
  };
}

/** @type {import('eslint').Rule.RuleModule} */
export const noProviderIdComparison = createProviderIdComparisonRule();
