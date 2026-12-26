import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupProjectHost } from './group-project-host';
import {
  managedGroupProjectIds, setManagedGroupProjects, withinScope, withoutManagedMembers,
} from './managed-group-projects';

vi.mock('./group-project-host', () => ({ groupProjectHost: { admits: vi.fn() } }));

const admits = vi.mocked(groupProjectHost.admits);
const group = { targetKind: 'group-project', targetId: 'board', agentId: 'alice' };
const other = { targetKind: 'agent', targetId: 'board', agentId: 'bob' };

afterEach(() => {
  setManagedGroupProjects(null);
  admits.mockReset();
});

describe('managedGroupProjectIds', () => {
  it('reads the installed list on demand and forgets it when uninstalled', async () => {
    expect(await managedGroupProjectIds()).toEqual(new Set());
    const list = vi.fn().mockResolvedValueOnce(new Set(['board'])).mockResolvedValueOnce(new Set(['next']));
    setManagedGroupProjects(list);
    expect(await managedGroupProjectIds()).toEqual(new Set(['board']));
    expect(await managedGroupProjectIds()).toEqual(new Set(['next']));
    setManagedGroupProjects(null);
    expect(await managedGroupProjectIds()).toEqual(new Set());
    expect(list.mock.calls).toEqual([[], []]);
  });
});

describe('withinScope', () => {
  it('leaves unrelated targets untouched without consulting the host', async () => {
    const kept = await withinScope([other]);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toBe(other);
    expect(admits).not.toHaveBeenCalled();
  });

  it('checks each stored pair as a restore and keeps admitted bindings in input order', async () => {
    const refused = { ...group, agentId: 'bob' };
    const next = { ...group, targetId: 'second' };
    admits.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const kept = await withinScope([group, refused, other, next]);
    expect(admits.mock.calls).toEqual([
      ['board', 'alice', { restore: true }],
      ['board', 'bob', { restore: true }],
      ['second', 'alice', { restore: true }],
    ]);
    expect(kept).toEqual([group, other, next]);
    expect(kept[0]).toBe(group);
  });

  it('drops a failed check and still restores the next admitted pair', async () => {
    const next = { ...group, agentId: 'carol' };
    admits.mockRejectedValueOnce(new Error('unreadable membership')).mockResolvedValueOnce(true);
    expect(await withinScope([group, other, next])).toEqual([other, next]);
  });
});

describe('withoutManagedMembers', () => {
  it('returns the original bindings without a membership source', async () => {
    const bindings = [group, other];
    expect(await withoutManagedMembers(bindings)).toBe(bindings);
  });

  it('skips even an installed source for empty and unrelated lists', async () => {
    const list = vi.fn(async () => new Set(['board']));
    setManagedGroupProjects(list);
    for (const bindings of [[], [other]]) {
      expect(await withoutManagedMembers(bindings)).toBe(bindings);
    }
    expect(list).not.toHaveBeenCalled();
  });

  it('forwards inspection and removes only managed group targets, even with shared ids', async () => {
    const list = vi.fn(async () => new Set(['board']));
    setManagedGroupProjects(list);
    const unmanaged = { ...group, targetId: 'legacy' };
    const bindings = [other, group, unmanaged, { ...group, agentId: 'carol' }];
    expect(await withoutManagedMembers(bindings, { inspect: true })).toEqual([other, unmanaged]);
    expect(list).toHaveBeenCalledExactlyOnceWith({ inspect: true });
    expect(bindings).toHaveLength(4);
  });

  it('uses the regular membership read when inspection is omitted', async () => {
    const list = vi.fn(async (options?: { inspect?: boolean }) => new Set(options?.inspect ? [] : ['board']));
    setManagedGroupProjects(list);
    expect(await withoutManagedMembers([group])).toEqual([]);
  });
});
