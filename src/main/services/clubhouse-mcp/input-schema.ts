import type { McpToolDefinition } from './types';

/** What a tool takes: its arguments, and the names of the ones a call must give. */
export function objectSchema(properties: Record<string, unknown>, required: string[] = []): McpToolDefinition['inputSchema'] {
  return { type: 'object', properties, ...(required.length > 0 && { required }) };
}
