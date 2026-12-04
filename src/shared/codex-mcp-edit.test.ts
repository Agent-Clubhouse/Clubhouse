import { expect, it } from 'vitest';
import { planCodexMcpEdits, validateCodexMcpReplacement } from './codex-mcp-edit';
const id = (...path: string[]) => JSON.stringify(['mcp_servers', ...path]);
const realWorld = `# Human setup 😀; preserve all text\nmodel = "saved"\napproval_policy = "on-request" # security is immutable\nmcp_servers.dotted.command = 'node'\n[profiles.work]\nmodel = "profile-model"\n[mcp_servers."tool.with.dot"]\ncommand = 'old command' # keep inline comment\nargs = ["--flag", "☃"]\nenabled = true\nfuture = { nested = [1, 2], date = 1979-05-27, huge = 9223372036854775807 }\n[mcp_servers."tool.with.dot".env]\n"SPACE.KEY" = 'old env' # env comment\n[features]\ncomputer_use = false\n[mcp_servers.http]\nurl = "https://example.test/mcp"\nhttp_headers = { "X-Trace" = 'old header' }\n[mcp_servers.http.auth]\nfuture_secret = 'unknown native'\n[[mcp_servers.http.future_array]]\nvalue = "keep all unknown text"\n`;
it.each(['\n', '\r\n'])('splices only existing value tokens in a real-world-shaped %j document', eol => {
  const raw = realWorld.replace(/\n/g, eol), plan = planCodexMcpEdits(raw);
  const next = plan.apply([
    { id: id('tool.with.dot', 'command'), value: '"new command"' },
    { id: id('tool.with.dot', 'args'), value: '["--new", "😀"]' },
    { id: id('tool.with.dot', 'env', 'SPACE.KEY'), value: '"new env"' },
    { id: id('http', 'http_headers', 'X-Trace'), value: '"new header"' },
    { id: id('dotted', 'command'), value: '"new dotted"' },
  ]);
  expect(next).toBe(raw.replace("'old command'", '"new command"').replace('["--flag", "☃"]', '["--new", "😀"]').replace("'old env'", '"new env"').replace("'old header'", '"new header"').replace("'node'", '"new dotted"'));
  expect(plan.apply([])).toBe(raw); expect(plan.apply(plan.values.filter(v => v.editable).map(v => ({ id: v.id, value: v.value })))).toBe(raw);
});
it('supports inline server tables, quoted keys and dotted assignments without rewriting siblings', () => {
  const raw = `# prefix\nmcp_servers = { "a.b" = { command = 'node', env = { "X.Y" = "old" }, future = 9 } } # suffix`;
  const plan = planCodexMcpEdits(raw);
  expect(plan.apply([{ id: id('a.b', 'env', 'X.Y'), value: "'new'" }])).toBe(raw.replace('"old"', "'new'"));
});
it('supports complete multiline values and arrays while treating fake headers/# in strings as data', () => {
  const raw = `[mcp_servers.a]\ncommand="""old\n[model]\n# literal inside string\n"""\nargs=[\n 'one',\n 'two',\n]\n`;
  const plan = planCodexMcpEdits(raw);
  expect(plan.apply([{ id: id('a', 'args'), value: '["three"]' }])).toBe(raw.replace("[\n 'one',\n 'two',\n]", '["three"]'));
  expect(plan.values.find(v => v.id === id('a', 'command'))?.editable).toBe(true);
});
it('refuses to consume/change a real comment inside an edited value range', () => {
  const raw = '[mcp_servers.a]\ncommand="node" # outside is protected\nargs=[\n "one", # human comment\n "two"\n]\n';
  const plan = planCodexMcpEdits(raw);
  expect(plan.values.find(v => v.id === id('a', 'args'))).toMatchObject({ editable: false, reason: 'contains_comments' });
  expect(() => plan.apply([{ id: id('a', 'args'), value: '["changed"]' }])).toThrow('unsupported');
  expect(plan.apply([{ id: id('a', 'command'), value: '"other"' }])).toBe(raw.replace('"node"', '"other"'));
});
it.each([
  [{ id: id('tool.with.dot', 'future'), value: '1' }],
  [{ id: id('new', 'command'), value: '"new"' }],
  [{ id: id('tool.with.dot', 'command'), value: '"x"\nmodel="injected"' }],
  [{ id: id('tool.with.dot', 'command'), value: '"x" # injected comment' }],
  [{ id: id('tool.with.dot', 'command'), value: ' "x"' }],
  [{ id: id('tool.with.dot', 'command'), value: '7' }],
  [{ id: id('tool.with.dot', 'command'), value: '""' }],
  [{ id: id('tool.with.dot', 'args'), value: '[1]' }],
  [{ id: id('tool.with.dot', 'command'), value: '"x"', range: [0, 100] }],
  [{ id: id('tool.with.dot', 'command'), value: '"x"' }, { id: id('tool.with.dot', 'command'), value: '"y"' }],
])('refuses unsupported/injected/duplicate edits rather than guessing: %j', edits => {
  expect(() => planCodexMcpEdits(realWorld).apply(edits)).toThrow(/codex_mcp_edit_/);
});
it('rejects malformed native syntax and parser-dialect disagreement without exposing source text', () => {
  for (const raw of ['PRIVATE="unterminated', '[mcp_servers.a]\ncommand=7', '[mcp_servers.a]\ncommand="node"\nfuture={\n x=1,\n}']) {
    expect(() => planCodexMcpEdits(raw)).toThrow(/codex_mcp_edit_/);
    try { planCodexMcpEdits(raw); } catch (error) { expect(String(error)).not.toContain('PRIVATE'); }
  }
});
it('keeps profile-scoped MCP config immutable and does not expose unknown native fields', () => {
  const raw = realWorld + '[profiles.other.mcp_servers.a]\ncommand="profile"\n';
  const plan = planCodexMcpEdits(raw);
  expect(plan.values.every(v => v.path[0] === 'mcp_servers')).toBe(true);
  expect(plan.values.some(v => v.path.includes('future') || v.path.includes('future_secret'))).toBe(false);
  expect(plan.apply([])).toBe(raw);
});
it('bounds malformed, oversized and non-UTF8-representable proposals', () => {
  const plan = planCodexMcpEdits(realWorld);
  expect(() => plan.apply(null)).toThrow('invalid');
  expect(() => plan.apply([{ id: id('dotted', 'command'), value: '"\ud800"' }])).toThrow('invalid');
  expect(() => plan.apply([{ id: id('dotted', 'command'), value: '"' + 'é'.repeat(1024 * 1024) + '"' }])).toThrow('too_large');
});
it.each([
  "'''new\r\nline\r\n'''", "'''new\rline'''", '"""new\r\nline\r\n"""', '["one",\r\n"two"]',
])('refuses changed replacement text containing literal CR/CRLF before any splice: %j', value => {
  const raw = '[mcp_servers.s]\ncommand="node"\nenv = { X = "old" }\n';
  const path = value.startsWith('[') ? ['s', 'args'] : ['s', 'env', 'X'];
  const original = value.startsWith('[') ? raw.replace('command="node"', 'command="node"\nargs=["old"]') : raw;
  expect(() => planCodexMcpEdits(original).apply([{ id: id(...path), value }])).toThrow('unsupported');
});
it.each(["'''new\nline\n'''", '"""new\nline\n"""', '"new\\r\\nline\\r\\n"'])('accepts only semantically agreeing multiline/escaped values: %j', value => {
  const raw = '# untouched\r\nmodel="keep"\r\n[mcp_servers.s]\r\ncommand="node"\r\nenv = { X = "old" } # retain\r\nfuture={huge=9223372036854775807,date=1979-05-27}\r\n';
  const next = planCodexMcpEdits(raw).apply([{ id: id('s', 'env', 'X'), value }]);
  expect(next).toBe(raw.replace('"old"', value)); expect(() => planCodexMcpEdits(next)).not.toThrow();
});
it('allows byte-identical no-op tokens with existing CRLF array whitespace without introducing CR', () => {
  const raw = '[mcp_servers.s]\r\ncommand="node"\r\nargs=[\r\n "one",\r\n "two"\r\n]\r\n';
  const plan = planCodexMcpEdits(raw); expect(plan.apply(plan.values.map(value => ({ id: value.id, value: value.value })))).toBe(raw);
});

it('accepts only full-text proposals reproducible by the local planner, preserving native values and comments', () => {
  const next = realWorld.replace("'old command'", '"approved"');
  expect(() => validateCodexMcpReplacement(realWorld, next)).not.toThrow();
  for (const proposed of [next.replace('on-request', 'never'), next.replace('# keep inline comment', '# replaced comment'), next + '# new comment\n', next + '[mcp_servers.new]\ncommand="new"\n']) {
    expect(() => validateCodexMcpReplacement(realWorld, proposed)).toThrow();
  }
});
