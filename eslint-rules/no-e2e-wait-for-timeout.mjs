import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BASELINE_URL = new URL('./e2e-wait-for-timeout-baseline.json', import.meta.url);
const TARGET_PROPERTY = 'waitForTimeout';

function isValidBaselineKey(file) {
  return typeof file === 'string'
    && file.startsWith('e2e/')
    && !file.includes('\\')
    && !file.split('/').some(segment => segment === '' || segment === '.' || segment === '..');
}

/**
 * Parse and validate the reviewed per-file waitForTimeout baseline JSON.
 * @param {string} text
 * @returns {Record<string, number>}
 */
export function parseE2eWaitForTimeoutBaseline(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('E2E waitForTimeout baseline must be a JSON object.');
  }
  if (data.version !== 1) {
    throw new Error(`Unsupported E2E waitForTimeout baseline version: ${String(data.version)}`);
  }
  if (!data.files || typeof data.files !== 'object' || Array.isArray(data.files)) {
    throw new Error('E2E waitForTimeout baseline must contain a "files" object.');
  }

  /** @type {Record<string, number>} */
  const files = {};
  for (const [file, count] of Object.entries(data.files)) {
    if (!isValidBaselineKey(file)) {
      throw new Error(`Invalid E2E waitForTimeout baseline path: ${file}`);
    }
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
      throw new Error(`Invalid E2E waitForTimeout baseline count for ${file}: ${String(count)}`);
    }
    files[file] = count;
  }
  return files;
}

/**
 * Load the checked-in per-file waitForTimeout baseline.
 * @param {string | URL} [baselinePath]
 * @returns {Record<string, number>}
 */
export function loadE2eWaitForTimeoutBaseline(baselinePath = BASELINE_URL) {
  return parseE2eWaitForTimeoutBaseline(readFileSync(baselinePath, 'utf8'));
}

function staticKeyName(key, computed) {
  if (!key) return null;
  if (!computed) {
    if (key.type === 'Identifier') return key.name;
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    return null;
  }
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  if (
    key.type === 'TemplateLiteral'
    && key.expressions.length === 0
    && key.quasis.length === 1
  ) {
    return key.quasis[0].value.cooked ?? null;
  }
  return null;
}

/**
 * Create the bounded E2E waitForTimeout ratchet rule (#4528).
 * Passing the reviewed per-file baseline via rule options ensures ESLint's
 * content cache invalidates whenever any file budget changes.
 * @param {{ root?: string }} [options]
 * @returns {import('eslint').Rule.RuleModule}
 */
export function createE2eWaitForTimeoutRule({ root = ROOT } = {}) {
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
          'Do not use waitForTimeout in e2e/ tests. Wait for an observable condition with web-first assertions or expect.poll (#4528).',
        exceeded:
          'waitForTimeout count ({{actual}}) exceeds the reviewed #4528 budget ({{allowed}}) for {{file}}. Replace fixed sleeps with web-first assertions or expect.poll.',
        stale:
          'waitForTimeout count ({{actual}}) is below the reviewed #4528 budget ({{allowed}}) for {{file}}. Lower or remove this entry in eslint-rules/e2e-wait-for-timeout-baseline.json.',
      },
    },
    create(context) {
      const filename = context.filename ?? context.getFilename();
      const relative = path.relative(root, filename).replace(/\\/g, '/');
      const baseline = context.options[0]?.baseline ?? {};
      const allowed = Object.hasOwn(baseline, relative) ? baseline[relative] : 0;
      const sites = [];

      return {
        MemberExpression(node) {
          if (staticKeyName(node.property, node.computed) === TARGET_PROPERTY) {
            sites.push(node);
          }
        },
        'ObjectPattern > Property'(node) {
          if (staticKeyName(node.key, node.computed) === TARGET_PROPERTY) {
            sites.push(node);
          }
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
export const noE2eWaitForTimeout = createE2eWaitForTimeoutRule();
