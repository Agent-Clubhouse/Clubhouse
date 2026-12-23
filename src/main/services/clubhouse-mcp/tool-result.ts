/** The answers Clubhouse's own tools give an agent. */
import type { McpToolResult } from './types';

export function textResult(text: string, isError = false): McpToolResult {
  return { content: [{ type: 'text', text }], ...(isError && { isError: true }) };
}

export function errorResult(text: string): McpToolResult {
  return textResult(text, true);
}

/** `value` as indented JSON. */
export function jsonResult(value: unknown, isError = false): McpToolResult {
  return textResult(JSON.stringify(value, null, 2), isError);
}

/** `value` as JSON on one line. */
export function compactResult(value: unknown, isError = false): McpToolResult {
  return textResult(JSON.stringify(value), isError);
}

/** Text as it is, anything else as JSON on one line. */
export function plainResult(value: unknown, isError = false): McpToolResult {
  return typeof value === 'string' ? textResult(value, isError) : compactResult(value, isError);
}
