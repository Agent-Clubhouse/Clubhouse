import type { CodexMcpEditableValue } from './codex-mcp-edit';

/** Renderer DTO only. Native source tokens and retained secrets remain in main. */
export type CodexMcpVisibleValue = CodexMcpEditableValue & { replaceOnly?: true };
export interface CodexMcpValuesView { token: string; values: CodexMcpVisibleValue[] }
export function isPrivateCodexMcpValue(path: readonly string[]): boolean {
  return path[0] === 'mcp_servers' && ['env', 'http_headers', 'env_http_headers'].includes(path[2]);
}
