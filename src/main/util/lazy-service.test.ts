import { expect, it, vi } from 'vitest';
import { lazyService } from './lazy-service';

it('shares failures as well as successful loads, retries on demand and returns the warm service directly', async () => {
  const service = {};
  const failed = new Error('chunk unavailable');
  const load = vi.fn(async () => service).mockRejectedValueOnce(failed);
  const get = lazyService(load);
  expect(load).not.toHaveBeenCalled();
  const first = get();
  expect(get()).toBe(first);
  await expect(first).rejects.toBe(failed);
  expect(load).toHaveBeenCalledTimes(1);
  const retry = get();
  expect(get()).toBe(retry);
  await expect(retry).resolves.toBe(service);
  expect(get()).toBe(service);
  expect(load).toHaveBeenCalledTimes(2);
});
