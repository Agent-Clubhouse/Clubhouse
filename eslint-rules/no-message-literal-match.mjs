import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BASELINE_URL = new URL('./message-literal-match-baseline.json', import.meta.url);
const SOURCE_PATH = /^src\/main\/.+\.ts$/;

function isValidBaselineKey(file) {
  return SOURCE_PATH.test(file)
    && !file.includes('\\')
    && !file.split('/').some(segment => segment === '' || segment === '.' || segment === '..');
}

/**
 * Parse and validate the reviewed per-file message-match baseline JSON.
 * @param {string} text
 * @returns {Record<string, number>}
 */
export function parseMessageLiteralMatchBaseline(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Message literal match baseline must be a JSON object.');
  }
  if (data.version !== 1) {
    throw new Error(`Unsupported message literal match baseline version: ${String(data.version)}`);
  }
  if (!data.files || typeof data.files !== 'object' || Array.isArray(data.files)) {
    throw new Error('Message literal match baseline must contain a "files" object.');
  }

  /** @type {Record<string, number>} */
  const files = {};
  for (const [file, count] of Object.entries(data.files)) {
    if (!isValidBaselineKey(file)) {
      throw new Error(`Invalid message literal match baseline path: ${file}`);
    }
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
      throw new Error(`Invalid message literal match baseline count for ${file}: ${String(count)}`);
    }
    files[file] = count;
  }
  return files;
}

/**
 * Load the checked-in per-file message-match baseline.
 * @param {string | URL} [baselinePath]
 * @returns {Record<string, number>}
 */
export function loadMessageLiteralMatchBaseline(baselinePath = BASELINE_URL) {
  return parseMessageLiteralMatchBaseline(readFileSync(baselinePath, 'utf8'));
}

const WRAPPERS = new Set([
  'ChainExpression', 'TSAsExpression', 'TSTypeAssertion', 'TSNonNullExpression', 'TSSatisfiesExpression',
]);
const unwrap = node => (node && WRAPPERS.has(node.type) ? unwrap(node.expression) : node);

const memberName = node => (
  node?.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier'
    ? node.property.name
    : undefined
);
const isMessage = node => memberName(unwrap(node)) === 'message';

// A string or template literal that spells out some text. Blank strings and
// templates that are only expressions and spacing are not wording.
function isWording(node) {
  const value = unwrap(node);
  if (value?.type === 'Literal') return typeof value.value === 'string' && value.value.trim() !== '';
  return value?.type === 'TemplateLiteral' && value.quasis.some(quasi => quasi.value.cooked?.trim());
}

const EQUALITY = new Set(['===', '!==', '==', '!=']);
const TEXT_METHODS = new Set(['startsWith', 'includes']);

/**
 * Create the message-text matching ratchet (#4524 Part B step 3).
 *
 * It matches `x.message` compared with literal text on either side, and
 * `x.message.startsWith(...)` / `.includes(...)` given literal text. It is purely
 * syntactic: it does not know the type of `x`, and it does not follow a message
 * copied into a variable, `endsWith`, regular expressions, set or array lookups,
 * `switch`, or a constant holding the text. Passing the reviewed per-file counts
 * via rule options makes ESLint's content cache invalidate when one changes.
 * @param {{ root?: string }} [options]
 * @returns {import('eslint').Rule.RuleModule}
 */
export function createMessageLiteralMatchRule({ root = ROOT } = {}) {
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
          'Do not decide an outcome by matching .message text. Branch on an error code or error class (#4524).',
        exceeded:
          'Message text match count ({{actual}}) exceeds the reviewed #4524 budget ({{allowed}}) for {{file}}. The budget counts the whole file, so the match reported here may be an older one; check what your change added. Branch on an error code or error class.',
        stale:
          'Message text match count ({{actual}}) is below the reviewed #4524 budget ({{allowed}}) for {{file}}. Lower or remove this entry in eslint-rules/message-literal-match-baseline.json.',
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
          if ((isMessage(node.left) && isWording(node.right)) || (isMessage(node.right) && isWording(node.left))) {
            sites.push(node);
          }
        },
        CallExpression(node) {
          const callee = unwrap(node.callee);
          if (!TEXT_METHODS.has(memberName(callee))) return;
          if (isMessage(callee.object) && isWording(node.arguments[0])) sites.push(node);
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
export const noMessageLiteralMatch = createMessageLiteralMatchRule();
