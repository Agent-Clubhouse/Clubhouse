import { inspect } from 'node:util';

export class CaptureSinks {
  private readonly samples = new Map<string, string[]>();
  private readonly patterns = new Set<string>();

  mark(...values: string[]) {
    for (const value of values) {
      if (!value) continue;
      this.patterns.add(value);
      this.patterns.add(encodeURIComponent(value));
      this.patterns.add(JSON.stringify(value).slice(1, -1));
      for (const encoding of ['base64', 'base64url', 'hex'] as const) {
        this.patterns.add(Buffer.from(value).toString(encoding));
      }
    }
  }

  record(sink: string, value: unknown) {
    // Snapshot before a mutable argument can be cleared. Include errors and non-enumerables.
    const samples = this.samples.get(sink) ?? [];
    // Buffer.toJSON runs before a replacer, so inspect original byte views first.
    const visited = new WeakSet<object>();
    const visit = (item: unknown) => {
      if (!item || typeof item !== 'object' || visited.has(item)) return;
      visited.add(item);
      if (ArrayBuffer.isView(item)) {
        samples.push(Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString());
        return;
      }
      for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(item))) {
        if ('value' in descriptor) visit(descriptor.value);
      }
    };
    visit(value);
    samples.push(inspect(value, {
      depth: null, maxArrayLength: null, maxStringLength: null, showHidden: true, customInspect: false,
    }));
    samples.push(JSON.stringify(value, (_, item) => item instanceof Uint8Array
      ? Buffer.from(item).toString() : item) ?? '');
    this.samples.set(sink, samples);
  }

  get observed() { return [...this.samples.keys()]; }

  leaks(): string[] {
    const hits: string[] = [];
    for (const [sink, samples] of this.samples) {
      const text = samples.join('\n');
      if ([...this.patterns].some(pattern => text.includes(pattern))) hits.push(sink);
    }
    return hits;
  }
}
