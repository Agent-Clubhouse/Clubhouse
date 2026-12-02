import { parse, type TomlTable } from 'smol-toml';

/** Native TOML values are not JSON: unknown fields may contain dates or bigints.
 * Keep the original text for any future preview/edit; never stringify the parsed
 * document to replace config.toml. This is a local read result, not a wire DTO.
 */
export interface ParsedCodexMcpConfig { raw: string; servers: Record<string, TomlTable> }
export class CodexMcpConfigError extends Error {
  constructor(readonly code: 'invalid_toml' | 'invalid_mcp') {
    super(code === 'invalid_toml' ? 'Invalid Codex TOML configuration. The file was preserved.' : 'Invalid Codex MCP configuration. The file was preserved.');
  }
}
const table = (v: unknown): v is TomlTable => !!v && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const own = (v: object, key: string) => Object.prototype.hasOwnProperty.call(v, key);

/** Syntax + common native MCP field validation, not a version-pinned Codex schema
 * or evidence that a server is available/loaded. Unknown native fields are kept.
 */
export function parseCodexMcpConfig(raw: string): ParsedCodexMcpConfig {
  let document: TomlTable;
  try { document = parse(raw, { integersAsBigInt: 'asNeeded' }); }
  catch { throw new CodexMcpConfigError('invalid_toml'); } // Parser diagnostics can quote secrets.
  const servers = own(document, 'mcp_servers') ? document.mcp_servers : {};
  const invalid = (): never => { throw new CodexMcpConfigError('invalid_mcp'); };
  if (!table(servers)) return invalid();
  for (const server of Object.values(servers)) {
    if (!table(server)) return invalid();
    const command = own(server, 'command'), url = own(server, 'url');
    if (command === url || command && (typeof server.command !== 'string' || !server.command.trim())
      || url && (typeof server.url !== 'string' || !server.url.trim())) return invalid();
    for (const field of ['args', 'enabled_tools', 'disabled_tools']) {
      if (own(server, field) && (!Array.isArray(server[field]) || !(server[field] as unknown[]).every(v => typeof v === 'string'))) return invalid();
    }
    for (const field of ['env', 'http_headers', 'env_http_headers']) {
      if (own(server, field) && (!table(server[field]) || !Object.values(server[field] as TomlTable).every(v => typeof v === 'string'))) return invalid();
    }
    for (const field of ['enabled', 'required']) if (own(server, field) && typeof server[field] !== 'boolean') return invalid();
  }
  return { raw, servers: servers as Record<string, TomlTable> };
}
