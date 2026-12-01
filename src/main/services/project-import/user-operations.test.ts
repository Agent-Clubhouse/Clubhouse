import { expect, it, vi } from 'vitest';
const fx = vi.hoisted(() => ({ constructions: 0, list: vi.fn(async () => []), cancel: vi.fn(async () => ({ status: 'not_running' })) }));
vi.mock('./service', () => {
  fx.constructions++;
  return { projectImportService: { listForUser: fx.list, cancelForUser: fx.cancel } };
});
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
import { listProjectImportsForUser, cancelProjectImportForUser } from './user-operations';

it('does not construct the import backend until an import operation needs it, then reuses it', async () => {
  expect(fx.constructions).toBe(0);
  expect(fx.list).not.toHaveBeenCalled(); expect(fx.cancel).not.toHaveBeenCalled();
  expect(await listProjectImportsForUser()).toEqual({ ok: true, value: [] });
  expect(fx.constructions).toBe(1);
  expect(await cancelProjectImportForUser('receipt', '/exact/destination')).toEqual({ ok: true, value: { status: 'not_running' } });
  expect(fx.cancel).toHaveBeenCalledWith('receipt', '/exact/destination');
  expect(fx.constructions).toBe(1);
});
