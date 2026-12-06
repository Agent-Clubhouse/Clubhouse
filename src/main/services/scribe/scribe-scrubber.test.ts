import { beforeEach, describe, expect, it, vi } from 'vitest';

const logSpy = vi.hoisted(() => vi.fn());
vi.mock('../log-service', () => ({ appLog: logSpy }));

import { LogRedactor } from '../../../shared/log-redaction';
import {
  HARD_MAX_SCRUB_INPUT_CHARS,
  scrubScribeText,
  scrubScribeValue,
} from './scribe-scrubber';

// Construct synthetic secret fixtures dynamically so git/static secret scanners do not trip on literal tokens.
const FAKE_OPENAI_KEY = ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('-');
const FAKE_GH_TOKEN = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
const FAKE_GH_PAT = ['github', 'pat', '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABC'].join('_');
const FAKE_GL_TOKEN = ['glpat', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-');
const FAKE_NPM_TOKEN = ['npm', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AB'].join('_');
const FAKE_PYPI_TOKEN = ['pypi', 'AgEIcHlwaS5vcmcCJDEyMzQ1Njc4OTBhYmNkZWZnaGlqa2xtbm9wcXJzdHV2'].join('-');
const FAKE_SLACK_TOKEN = ['xoxb', '123456789012', '123456789012', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-');
const FAKE_STRIPE_KEY = ['sk', 'live', '1234567890abcdef12345678'].join('_');
const FAKE_AWS_KEY = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const FAKE_GOOGLE_KEY = ['AIza', 'SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe'].join('');
const FAKE_JWT = [
  Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify({ sub: '1234567890', name: 'Alice' })).toString('base64url'),
  'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
].join('.');
const FAKE_PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEowIBAAKCAQEAtestsecretkeymaterial1234567890abcdef',
  '-----END RSA PRIVATE KEY-----',
].join('\n');
const FAKE_CONN_URL = 'postgres://admin:SuperSecretPass99@db.internal:5432/prod';
const FAKE_DB_CONN = 'Server=prod.db.local;Database=app;User Id=sa;Password=MyDbPassword123!';
const FAKE_AZURE_KEY = `AccountKey=${'A'.repeat(44)}==`;

describe('scribe-scrubber automatic secret redaction (#4754)', () => {
  beforeEach(() => {
    logSpy.mockClear();
  });

  it('scrubs all handoff-secrets and diag-redaction token formats with [REDACTED:<rule>]', () => {
    const cases: Array<[string, string, string]> = [
      ['openai', `Using key ${FAKE_OPENAI_KEY} now`, FAKE_OPENAI_KEY],
      ['github_classic', `token is ${FAKE_GH_TOKEN}`, FAKE_GH_TOKEN],
      ['github_pat', `pat=${FAKE_GH_PAT}`, FAKE_GH_PAT],
      ['gitlab', `gl=${FAKE_GL_TOKEN}`, FAKE_GL_TOKEN],
      ['npm', `auth ${FAKE_NPM_TOKEN}`, FAKE_NPM_TOKEN],
      ['pypi', `upload ${FAKE_PYPI_TOKEN}`, FAKE_PYPI_TOKEN],
      ['slack', `bot ${FAKE_SLACK_TOKEN}`, FAKE_SLACK_TOKEN],
      ['stripe', `stripe ${FAKE_STRIPE_KEY}`, FAKE_STRIPE_KEY],
      ['aws', `aws ${FAKE_AWS_KEY}`, FAKE_AWS_KEY],
      ['google', `gcp ${FAKE_GOOGLE_KEY}`, FAKE_GOOGLE_KEY],
      ['jwt', `jwt ${FAKE_JWT}`, FAKE_JWT],
      ['pem', `key:\n${FAKE_PEM}\nend`, 'MIIEowIBAAKCAQEAtestsecretkeymaterial'],
      ['url_userinfo', `connect ${FAKE_CONN_URL}`, 'SuperSecretPass99'],
      ['db_conn', FAKE_DB_CONN, 'MyDbPassword123!'],
      ['azure_account_key', FAKE_AZURE_KEY, 'A'.repeat(44)],
      ['bearer', 'Authorization: Bearer eySuperSecretBearerToken12345', 'eySuperSecretBearerToken12345'],
      ['cli_flag', 'curl --api-key verySecretCliVal https://example.com', 'verySecretCliVal'],
      ['env_assign', 'DB_PASSWORD=topSecretEnvValue123', 'topSecretEnvValue123'],
      ['json_pair', '{"openaiApiKey": "my-inline-secret-value"}', 'my-inline-secret-value'],
    ];

    for (const [label, input, forbidden] of cases) {
      const res = scrubScribeText(input, { mode: 'structured' });
      expect(res.text, `${label} must not contain secret`).not.toContain(forbidden);
      expect(res.text, `${label} must include [REDACTED:<rule>] marker`).toMatch(/\[REDACTED:[a-z0-9_.-]+\]/i);
      expect(res.redactionCount, `${label} must record redactionCount > 0`).toBeGreaterThan(0);
    }
  });

  it('scrubs active LogRedactor run prompts when present', () => {
    const promptSecret = 'Confidential-System-Prompt-Run-Payload-987654321';
    const redactor = new LogRedactor([], [promptSecret]).startRun();
    try {
      const res = scrubScribeText(`Agent echoed: ${promptSecret}`, { mode: 'prose' });
      expect(res.text).not.toContain(promptSecret);
      expect(res.redactionCount).toBeGreaterThan(0);
    } finally {
      redactor.endRun();
    }
  });

  it('redacts secret-named object keys recursively and logs only non-sensitive counters', () => {
    const payload = {
      summary: `Saw failure with ${FAKE_GH_TOKEN}`,
      nested: {
        apiKey: 'literal-unformatted-secret-value-xyz',
        inputTokens: 1200, // numeric token count must be preserved
        safeNote: 'Normal observation text without secrets',
      },
    };
    const result = scrubScribeValue(payload, { tier: 'raw' });
    const serialized = JSON.stringify(result.value);
    expect(serialized).not.toContain(FAKE_GH_TOKEN);
    expect(serialized).not.toContain('literal-unformatted-secret-value-xyz');
    expect(serialized).toContain('1200');
    expect(serialized).toContain('Normal observation text without secrets');
    expect(result.redactionCount).toBeGreaterThanOrEqual(2);

    // Diagnostic log must record non-sensitive counter only and NEVER echo secrets
    expect(logSpy).toHaveBeenCalledTimes(1);
    const logSerialized = JSON.stringify(logSpy.mock.calls);
    expect(logSerialized).not.toContain(FAKE_GH_TOKEN);
    expect(logSerialized).not.toContain('literal-unformatted-secret-value-xyz');
    expect(logSpy.mock.calls[0][3]).toMatchObject({
      meta: expect.objectContaining({
        tier: 'raw',
        redactionCount: expect.any(Number),
      }),
    });
  });

  it('caps huge adversarial inputs BEFORE any regex runs and finishes fast without leaking boundary secrets', () => {
    // 2 MB adversarial string designed to trigger catastrophic backtracking on unanchored regexes
    const adversarialPrefix = `${'a'.repeat(500)}token=${'x'.repeat(200)} `.repeat(3000); // > 2 MB
    expect(adversarialPrefix.length).toBeGreaterThan(2_000_000);

    const start = performance.now();
    const res = scrubScribeText(adversarialPrefix, { maxChars: 4000, mode: 'structured' });
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(250);
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(4000 + 32);

    // A secret straddling maxChars (4000) must still be whole when scrubbed (thanks to PRE_SCRUB_SLACK)
    const boundaryInput = `${'z'.repeat(3990)}${FAKE_GH_TOKEN}${'y'.repeat(HARD_MAX_SCRUB_INPUT_CHARS * 2)}`;
    const boundaryRes = scrubScribeText(boundaryInput, { maxChars: 4000, mode: 'structured' });
    expect(boundaryRes.text).not.toContain(FAKE_GH_TOKEN.slice(0, 12));
    expect(boundaryRes.truncated).toBe(true);
  });
});
