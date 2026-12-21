/** Closed, bounded wire values. Keep the sandboxed preload's pre-IPC validator equivalent. */
export const AGENT_ARTIFACT_LIMITS = Object.freeze({ key: 256, value: 262144, envelope: 524288, depth: 32, nodes: 16384, burst: 64, concurrent: 8, subscribers: 16 });
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
export function artifactJson(value: unknown, cap: number = AGENT_ARTIFACT_LIMITS.value, maximumDepth: number = AGENT_ARTIFACT_LIMITS.depth): void {
  let nodes = 0, bytes = 0;
  const seen = new Set<object>();
  const visit = (item: unknown, depth: number): void => {
    if (++nodes > AGENT_ARTIFACT_LIMITS.nodes || depth > maximumDepth) throw new Error('agent-artifact:bounds');
    if (item === null || typeof item === 'boolean') bytes += 5;
    else if (typeof item === 'string') { if (item.length > cap) throw new Error('agent-artifact:bounds'); bytes += Buffer.byteLength(JSON.stringify(item)); }
    else if (typeof item === 'number' && Number.isFinite(item)) bytes += 32;
    else if (typeof item === 'object') {
      if (seen.has(item)) throw new Error('agent-artifact:value');
      seen.add(item);
      const array = Array.isArray(item);
      if (!array && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) throw new Error('agent-artifact:value');
      if (array && (item as unknown[]).length > AGENT_ARTIFACT_LIMITS.nodes) throw new Error('agent-artifact:bounds');
      const keys = Reflect.ownKeys(item);
      if (array && keys.length !== (item as unknown[]).length + 1) throw new Error('agent-artifact:value');
      if (keys.length > AGENT_ARTIFACT_LIMITS.nodes) throw new Error('agent-artifact:bounds');
      for (const key of keys) {
        if (array && key === 'length') continue;
        if (typeof key !== 'string' || forbidden.has(key) || (array && !/^(0|[1-9][0-9]*)$/.test(key))) throw new Error('agent-artifact:value');
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if (!('value' in descriptor) || !descriptor.enumerable) throw new Error('agent-artifact:value');
        bytes += Buffer.byteLength(JSON.stringify(key)) + 2;
        visit(descriptor.value, depth + 1);
      }
      bytes += 2;
      seen.delete(item);
    } else throw new Error('agent-artifact:value');
    if (bytes > cap) throw new Error('agent-artifact:bounds');
  };
  visit(value, 0);
}
export function artifactKey(key: unknown, empty = false): asserts key is string {
  if (typeof key !== 'string' || (!empty && !key) || Buffer.byteLength(key) > AGENT_ARTIFACT_LIMITS.key || forbidden.has(key)) throw new Error('agent-artifact:key');
}
export type ArtifactOperation = { op: 'get' | 'delete'; key: string } | { op: 'set'; key: string; value: unknown } | { op: 'list'; prefix: string; cursor?: string; limit?: number } | { op: 'subscribe' | 'unsubscribe' };
export function artifactOperation(input: unknown): asserts input is ArtifactOperation {
  artifactJson(input, AGENT_ARTIFACT_LIMITS.envelope, AGENT_ARTIFACT_LIMITS.depth + 2);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('agent-artifact:envelope');
  const value = input as Record<string, unknown>;
  const fields = value.op === 'set' ? ['op', 'key', 'value'] : value.op === 'get' || value.op === 'delete' ? ['op', 'key'] : value.op === 'list' ? ['op', 'prefix', ...('cursor' in value ? ['cursor'] : []), ...('limit' in value ? ['limit'] : [])] : value.op === 'subscribe' || value.op === 'unsubscribe' ? ['op'] : [];
  if (!fields.length || fields.length !== Object.keys(value).length || fields.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) throw new Error('agent-artifact:envelope');
  if (Object.prototype.hasOwnProperty.call(value, 'key')) artifactKey(value.key);
  if (value.op === 'list') artifactKey(value.prefix, true);
  if (value.op === 'list' && 'cursor' in value) artifactKey(value.cursor, true);
  if (value.op === 'list' && 'limit' in value && (!Number.isSafeInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 128)) throw new Error('agent-artifact:bounds');
  if (value.op === 'set') artifactJson(value.value);
}
