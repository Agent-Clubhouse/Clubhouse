/** Dedicated sandboxed guest preload. No app preload imports or generic IPC surface. */
import { AGENT_ARTIFACT_IPC as AGENT_ARTIFACT } from '../shared/ipc-channels';
import { contextBridge, ipcRenderer } from 'electron';

if (process.isMainFrame) {
  const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  const key = (value: unknown, empty = false) => {
    if (typeof value !== 'string' || (!empty && !value) || bytes(value) > 256 || forbidden.has(value)) throw new Error('agent-artifact:key');
  };
  const json = (value: unknown, cap = 262144, maximumDepth = 32) => {
    let nodes = 0, size = 0;
    const seen = new Set<object>();
    const visit = (item: unknown, depth: number): void => {
      if (++nodes > 16384 || depth > maximumDepth) throw new Error('agent-artifact:bounds');
      if (item === null || typeof item === 'boolean') size += 5;
      else if (typeof item === 'string') { if (item.length > cap) throw new Error('agent-artifact:bounds'); size += bytes(JSON.stringify(item)); }
      else if (typeof item === 'number' && Number.isFinite(item)) size += 32;
      else if (typeof item === 'object') {
        if (seen.has(item)) throw new Error('agent-artifact:value');
        seen.add(item);
        const array = Array.isArray(item);
        if (!array && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) throw new Error('agent-artifact:value');
        if (array && (item as unknown[]).length > 16384) throw new Error('agent-artifact:bounds');
        const keys = Reflect.ownKeys(item);
        if (array && keys.length !== (item as unknown[]).length + 1) throw new Error('agent-artifact:value');
        if (keys.length > 16384) throw new Error('agent-artifact:bounds');
        for (const name of keys) {
          if (array && name === 'length') continue;
          if (typeof name !== 'string' || forbidden.has(name) || (array && !/^(0|[1-9][0-9]*)$/.test(name))) throw new Error('agent-artifact:value');
          const descriptor = Object.getOwnPropertyDescriptor(item, name)!;
          if (!('value' in descriptor) || !descriptor.enumerable) throw new Error('agent-artifact:value');
          size += bytes(JSON.stringify(name)) + 2;
          visit(descriptor.value, depth + 1);
        }
        size += 2;
        seen.delete(item);
      } else throw new Error('agent-artifact:value');
      if (size > cap) throw new Error('agent-artifact:bounds');
    };
    visit(value, 0);
  };
  // Main derives this from the registered frame. No identity is accepted from page arguments.
  const generation: unknown = ipcRenderer.sendSync(AGENT_ARTIFACT.DOCUMENT);
  if (typeof generation === 'string') {
    let count = 0, began = Date.now(), pending = 0, alive = true;
    const subscribers = new Set<(delta: { revision: number; reset: true }) => void>();
    const invoke = async (operation: Record<string, unknown>) => {
      json(operation, 524288, 34);
      if (Date.now() - began >= 1000) { began = Date.now(); count = 0; }
      if (!alive || ++count > 64 || pending >= 8) throw new Error('agent-artifact:rate');
      pending++;
      try {
        const result: unknown = await ipcRenderer.invoke(AGENT_ARTIFACT.DATA, { generation, operation });
        json(result, 524288, 34);
        return result;
      } finally { pending--; }
    };
    ipcRenderer.on(AGENT_ARTIFACT.DELTA, (_event, input: unknown) => {
      if (!alive || !input || typeof input !== 'object') return;
      const delta = input as Record<string, unknown>;
      if (Object.keys(delta).length !== 2 || delta.generation !== generation || !Number.isSafeInteger(delta.revision) || Number(delta.revision) < 0) return;
      for (const callback of subscribers) {
        try { callback({ revision: Number(delta.revision), reset: true }); }
        catch { /* telemetry-exempt: untrusted callbacks are isolated; no page error/content is exported. */ }
      }
    });
    addEventListener('pagehide', () => { alive = false; subscribers.clear(); }, { once: true });
    contextBridge.exposeInMainWorld('clubhouse', { data: {
      get: (name: unknown) => { key(name); return invoke({ op: 'get', key: name }); },
      set: (name: unknown, value: unknown) => { key(name); json(value); return invoke({ op: 'set', key: name, value }); },
      delete: (name: unknown) => { key(name); return invoke({ op: 'delete', key: name }); },
      list: (prefix: unknown = '', cursor: unknown = '', limit: unknown = 128) => {
        key(prefix, true); key(cursor, true);
        if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 128) throw new Error('agent-artifact:bounds');
        return invoke({ op: 'list', prefix, cursor, limit });
      },
      subscribe: (callback: unknown) => {
        if (typeof callback !== 'function' || subscribers.size >= 16) throw new Error('agent-artifact:subscriber');
        const wrapped = callback as (delta: { revision: number; reset: true }) => void;
        subscribers.add(wrapped);
        void invoke({ op: 'subscribe' }).catch(() => { subscribers.delete(wrapped); }); // telemetry-exempt: fail closed; no untrusted error is exported.
        return () => {
          subscribers.delete(wrapped);
          if (!subscribers.size) void invoke({ op: 'unsubscribe' }).catch(() => { alive = false; }); // telemetry-exempt: retired subscription is never replayed.
        };
      },
    } });
  }
}
