/**
 * Share the first load, then return the service synchronously. Keep neither
 * a failed attempt nor a settled promise carrying the first caller's context.
 */
export function lazyService<T extends object>(load: () => Promise<T>): () => T | Promise<T> {
  let ready: T | undefined;
  let pending: Promise<T> | undefined;
  return () => {
    if (ready) return ready;
    return pending ??= Promise.resolve().then(load).then(service => {
      pending = undefined;
      ready = service;
      return service;
    }, error => {
      pending = undefined;
      throw error;
    });
  };
}
