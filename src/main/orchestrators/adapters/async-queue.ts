/**
 * Minimal async queue bridging push-based callbacks to an AsyncIterable.
 * Pure Node.js, no Electron dependencies.
 */
export class AsyncQueue<T> {
  private buffer: T[] = [];
  private waiting: ((value: IteratorResult<T>) => void) | null = null;
  private done = false;
  private error: Error | null = null;

  push(item: T): void {
    if (this.done) return;
    if (!this.wake({ value: item, done: false })) this.buffer.push(item);
  }

  finish(): void {
    if (this.done) return;
    this.done = true;
    this.wake({ value: undefined as unknown as T, done: true });
  }

  fail(err: Error): void {
    if (this.done) return;
    this.error = err;
    // Signal done so the for-await loop exits, then throw on next iteration
    this.finish();
  }

  /** Hand `result` to the reader waiting for one, if any. */
  private wake(result: IteratorResult<T>): boolean {
    const resolve = this.waiting;
    this.waiting = null;
    resolve?.(result);
    return resolve !== null;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.error) {
          return Promise.reject(this.error);
        }
        if (this.buffer.length > 0) {
          return Promise.resolve({ value: this.buffer.shift()!, done: false });
        }
        if (this.done) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiting = resolve;
        });
      },
    };
  }
}
