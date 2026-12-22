import { RuleTester } from 'eslint';
import { describe, it } from 'vitest';
import { noHelperCopies } from '../eslint-rules/no-helper-copies.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: 'module' } });
const copy = (name: string) => [{ messageId: 'copy', data: { name, home: name === 'isRecord' ? 'src/shared/records.ts' : 'src/shared/error-text.ts' } }];

tester.run('no-helper-copies', noHelperCopies as never, {
  valid: [
    // Each asks for more, or for less, than isRecord does.
    "const f = (v) => typeof v === 'object' && !Array.isArray(v);",
    "const f = (v) => !!v && typeof v === 'object';",
    "const f = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && 'id' in v;",
    "const f = (v) => !!v && typeof v === 'object' && Array.isArray(v);",
    "const f = (v) => !!v && typeof v === 'object' && !Array.isArray(v) ? v : {};",
    "const f = (v, w) => !!v && typeof v === 'object' && !Array.isArray(v);",
    "const f = (v) => !!w && typeof v === 'object' && !Array.isArray(v);",
    "function f(v) { log(v); return !!v && typeof v === 'object' && !Array.isArray(v); }",
    "if (!!v && typeof v === 'object' && !Array.isArray(v)) go();",
    // Different texts for a thrown value.
    "const f = (e) => e instanceof Error ? e.message : 'unknown';",
    'const f = (e) => e instanceof Error ? e.stack : String(e);',
    'const f = (e) => e instanceof TypeError ? e.message : String(e);',
    'const f = () => err instanceof Error ? err.message : String(err);',
  ],
  invalid: [
    { code: "const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);", errors: copy('isRecord') },
    { code: "function record(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }", errors: copy('isRecord') },
    { code: "const o = function (v) { return Boolean(v) && !Array.isArray(v) && typeof v === 'object'; };", errors: copy('isRecord') },
    { code: "rows.filter((r) => r !== null && typeof r === 'object' && !Array.isArray(r));", errors: copy('isRecord') },
    { code: 'function text(error) { return error instanceof Error ? error.message : String(error); }', errors: copy('errorText') },
    { code: 'const m = (e) => (e instanceof Error ? e.message : String(e));', errors: copy('errorText') },
  ],
});
