import { expect, it } from 'vitest';
import { parseCodexMcpConfig } from './codex-mcp-config';
it('parses native dotted/quoted keys, multiline arrays/strings, literal paths and inline/env tables without rewriting text', () => {
  const raw = `# Human comment\r\nmodel = "my-model"\r\n[mcp_servers."a.b"]\r\ncommand = 'C:\\tools\\mcp.exe'\r\nargs = [\r\n "one", # comment\r\n "two",\r\n]\r\nunknown = { flag = true, count = 9223372036854775807 }\r\n[mcp_servers."a.b".env]\r\nTOKEN = """\r\nsynthetic\r\nmultiline"""\r\n[profiles.work]\r\nmodel = "keep"\r\n`;
  const result = parseCodexMcpConfig(raw);
  expect(result.raw).toBe(raw); expect(result.servers['a.b'].command).toBe('C:\\tools\\mcp.exe');
  expect(result.servers['a.b'].args).toEqual(['one', 'two']);
  expect(result.servers['a.b'].unknown).toEqual({ flag: true, count: 9223372036854775807n });
});
it('preserves HTTP native auth/header fields and unknown values, including dates', () => {
  const result = parseCodexMcpConfig('[mcp_servers.remote]\nurl="https://example.test/mcp"\nbearer_token_env_var="TOKEN"\nenabled=false\ncustom_date=1979-05-27\nhttp_headers={"X-Test"="synthetic"}\nenv_http_headers={Authorization="TOKEN"}\n');
  expect(result.servers.remote).toMatchObject({ bearer_token_env_var: 'TOKEN', enabled: false, http_headers: { 'X-Test': 'synthetic' } });
  expect(result.servers.remote.custom_date).toBeInstanceOf(Date);
});
it.each(['', '# comment only\n', 'model="unchanged"\n', '[mcp_servers]\n'])('distinguishes a valid empty MCP table in %j', raw => {
  expect(parseCodexMcpConfig(raw)).toEqual({ raw, servers: {} });
});
it.each(['[broken', 'x=1\nx=2', '[mcp_servers.a]\ncommand="a"\n[mcp_servers.a]\ncommand="b"', '{"mcpServers":{}}'])('rejects invalid TOML without echoing parser source: %j', raw => {
  expect(() => parseCodexMcpConfig(raw)).toThrow('Invalid Codex TOML');
});
it.each(['mcp_servers=[]', 'mcp_servers="bad"', '[mcp_servers]\na=1', '[mcp_servers.a]\nenabled=true', '[mcp_servers.a]\ncommand="a"\nurl="b"', '[mcp_servers.a]\ncommand=""', '[mcp_servers.a]\ncommand="a"\nargs=[1]', '[mcp_servers.a]\nurl="a"\nhttp_headers={TOKEN=1}', '[mcp_servers.a]\ncommand="a"\nenv={TOKEN=1}', '[mcp_servers.a]\ncommand="a"\nrequired="yes"'])('rejects malformed native MCP fields: %j', raw => {
  expect(() => parseCodexMcpConfig(raw)).toThrow('Invalid Codex MCP');
});
it('does not echo secret-like invalid content or table names in diagnostics', () => {
  for (const raw of ['secret="PRIVATE_VALUE', '[mcp_servers.PRIVATE_NAME]\ncommand=7']) {
    try { parseCodexMcpConfig(raw); throw new Error('expected failure'); } catch (error) { expect(String(error)).not.toMatch(/PRIVATE/); }
  }
});
it('retains special table/field names as own data without prototype pollution', () => {
  const result = parseCodexMcpConfig('[mcp_servers.__proto__]\ncommand="node"\nconstructor="retained"');
  expect(Object.keys(result.servers)).toEqual(['__proto__']); expect(result.servers.__proto__.constructor).toBe('retained');
  expect(({} as Record<string, unknown>).command).toBeUndefined();
});
