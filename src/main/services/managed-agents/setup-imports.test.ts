import { expect, it, vi } from 'vitest';

// A setup read should not initialize the launcher or the grant writer (#4415).
vi.mock('../agent-system', () => { throw new Error('Managed setup must not load the launcher'); });
vi.mock('../agent-grants-service', () => { throw new Error('Template reads must not load the grant service'); });
vi.mock('./service', () => { throw new Error('Delivery must not initialize the managed service'); });

it('loads delivery and plugin lifecycle without the service that calls them', async () => {
  await import('./delivery');
  await import('./plugin-lifecycle');
});

it('loads the managed service with the same setup helpers as delivery', async () => {
  const service = await vi.importActual<typeof import('./service')>('./service');
  expect(service.ManagedError).toBe((await import('./managed-errors')).ManagedError);
  expect(service.builtinPart).toBe((await import('./builtin-index')).builtinPart);
  const lists = await import('./setup-lists');
  expect(service.withClubhouseSetup).toBe(lists.withClubhouseSetup);
  expect(service.withClubhousePart).toBe(lists.withClubhousePart);
});
