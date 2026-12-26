import { describe, expect, it } from 'vitest';
import { redactChangeText } from './read-only-display-text';

describe('redactChangeText', () => {
  it('masks complete and truncated PEM bodies before scanning them as source', () => {
    const text = [
      'before',
      '-----BEGIN RSA PRIVATE KEY-----',
      'password = unquoted',
      '-----END RSA PRIVATE KEY-----',
      'between',
      '-----BEGIN PRIVATE KEY-----',
      'token = partial',
    ].join('\n');
    expect(redactChangeText(text)).toBe('before\n<redacted>\nbetween\n<redacted>');
  });

  it('preserves ordinary assignments, separators and quotes around complete literals', () => {
    const text = [
      "const label = 'size'; const size = 3;",
      'const awsSecretAccessKey2 = `first\nsecond`;',
      "password: 'hidden'  ;",
      '"apiKey": "last"',
    ].join('\n');
    expect(redactChangeText(text)).toBe([
      "const label = 'size'; const size = 3;",
      'const awsSecretAccessKey2 = `<redacted>`;',
      "password: '<redacted>'  ;",
      '"apiKey": "<redacted>"',
    ].join('\n'));
  });

  it.each(['api.key', 'api-key', 'password確認'])('matches the entire name in %s assignments', (name) => {
    expect(redactChangeText(name + ' = "hidden";')).toBe(name + ' = "<redacted>";');
  });

  it('checks for interpolation only within the template being scanned', () => {
    const text = 'accessKey = `plain`; password = "${literal}"\n ;';
    expect(redactChangeText(text)).toBe('accessKey = `<redacted>`; password = "<redacted>"\n ;');
  });

  it('consumes escapes and assignment-like text only inside the redacted literal', () => {
    const text = String.raw`password = "it's a\"b token = raw\\"; print(1);`;
    expect(redactChangeText(text)).toBe('password = "<redacted>"; print(1);');
  });

  it('accepts exactly 2,000 secret values and withholds the whole change on the next', () => {
    const line = 'token = "x";\n';
    const ordinary = 'count = 1;\n';
    const atLimit = ordinary + line.repeat(2_000);
    expect(redactChangeText(atLimit)).toBe(ordinary + 'token = "<redacted>";\n'.repeat(2_000));
    expect(redactChangeText(atLimit + line)).toBeNull();
  });

  it.each(['??=', '||=', '&&=', '+='])('withholds the compound assignment %s', (operator) => {
    expect(redactChangeText('password ' + operator + ' "hidden";')).toBeNull();
  });

  it.each([
    'password = source',
    'password = 121',
    'password = "unclosed',
    'password = `prefix ${value}`;',
    'password = "part" + suffix',
    'password = "part" /* comment */;',
    'password = "part"\nnext()',
    'password = "part",',
    'call(password = "part")',
  ])('withholds an incomplete or ambiguous expression in %s', (text) => {
    expect(redactChangeText(text)).toBeNull();
  });

  it.each([
    String.raw`const label = "a\nb";`,
    'send(config.api.key);',
    'config["apiKey"]',
    '"api key"',
    "'api token'",
    '`secret key`',
    "'access key'",
    '`private key`',
    'use(token); password = "safe";',
    'password = "safe"; use(token);',
  ])('withholds unclassified escapes or credential names in %s', (text) => {
    expect(redactChangeText(text)).toBeNull();
  });

  it('scrubs inline credentials before and after a classified literal', () => {
    expect(redactChangeText('header: Bearer abc123xyz\npassword = "x";\nlabel = "sk-0123456789abcdef";'))
      .toBe('header: Bearer <redacted>\npassword = "<redacted>";\nlabel = "<redacted>";');
  });
});
