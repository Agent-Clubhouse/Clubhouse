/**
 * Values registered by id, for ids that several starts of a plugin register.
 * The newest one still registered counts; removing it brings back the one before.
 */
export class LayeredRegistry<T> {
  /** Per id, the newest first. */
  private readonly layers = new Map<string, Array<{ value: T }>>();

  /** Registers a value over the earlier ones. The returned function removes it, and says whether it was the one that counted. */
  add(id: string, value: T): () => boolean {
    const layer = { value };
    this.layers.set(id, [layer, ...this.layers.get(id) ?? []]);
    return () => {
      const layers = this.layers.get(id) ?? [];
      const left = layers.filter((each) => each !== layer);
      if (left.length > 0) this.layers.set(id, left);
      else this.layers.delete(id);
      return layers[0] === layer;
    };
  }

  get(id: string): T | undefined {
    return this.layers.get(id)?.[0].value;
  }

  has(id: string): boolean {
    return this.layers.has(id);
  }

  /** The value that counts for each id. */
  values(): T[] {
    return [...this.layers.values()].map(([{ value }]) => value);
  }

  /** Removes everything registered for an id. */
  delete(id: string): void {
    this.layers.delete(id);
  }

  clear(): void {
    this.layers.clear();
  }
}
