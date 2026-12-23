import type { McpToolDefinition } from './types';

/** What a tool takes: its arguments, and the names of the ones a call must give. */
export function objectSchema(properties: Record<string, unknown>, required: string[] = []): McpToolDefinition['inputSchema'] {
  return { type: 'object', properties, ...(required.length > 0 && { required }) };
}

type Limits = Record<string, number>;

/*
 * One argument of a tool. The key order is part of the text a model reads, so
 * an argument that puts its keys in another order is written out where it is.
 */

export function stringField(description: string, limits?: Limits): Record<string, unknown> {
  return { type: 'string', ...limits, description };
}

export function booleanField(description: string): Record<string, unknown> {
  return { type: 'boolean', description };
}

export function numberField(description: string, limits?: Limits): Record<string, unknown> {
  return { type: 'number', ...limits, description };
}

export function enumField(values: readonly unknown[], description: string): Record<string, unknown> {
  return { type: 'string', enum: values, description };
}

export function listField(items: Record<string, unknown>, description: string, limits?: Limits): Record<string, unknown> {
  return { type: 'array', ...limits, items, description };
}

export function stringListField(description: string, limits?: Limits): Record<string, unknown> {
  return listField({ type: 'string' }, description, limits);
}
