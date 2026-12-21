/** Serialize work while keeping each caller's result independent of earlier failures. */
export function serialQueue() {
  let tail: Promise<void> = Promise.resolve();
  function enqueue<T>(work: () => T | PromiseLike<T>): Promise<T> {
    const result = tail.then(work);
    // telemetry-exempt: callers receive the original rejection; the internal tail must settle.
    tail = result.then((): void => undefined, (): void => undefined);
    return result;
  }
  return Object.assign(enqueue, { settled: (): Promise<void> => tail });
}

/** Independent keys can run concurrently; idle keys retain no queue state. */
export function keyedSerialQueue<K = string>() {
  const tails = new Map<K, Promise<void>>();
  function enqueue<T>(key: K, work: () => T | PromiseLike<T>): Promise<T> {
    const result = (tails.get(key) ?? Promise.resolve()).then(work);
    const finish = (): void => { if (tails.get(key) === tail) tails.delete(key); };
    // telemetry-exempt: callers receive the original rejection; cleanup handles both outcomes.
    const tail = result.then(finish, finish);
    tails.set(key, tail);
    return result;
  }
  return Object.assign(enqueue, { pendingKeys: (): number => tails.size });
}
