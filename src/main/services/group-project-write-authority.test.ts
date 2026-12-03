import { describe, expect, it } from 'vitest';
import { bindGroupCreation, groupWritePrecondition, withGroupWriteScope, withoutGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';
describe('captured group native commit authority', () => {
  it('keeps no-scope behavior and captures the original scope even when a native queue has another context', async () => {
    expect(groupWritePrecondition('group', 'write')).toBeUndefined();
    let live = true;
    const scope: GroupWriteScope = { groupProjectId: 'group', active: true, effects: new Set(), check() { if (!live) throw new Error('revoked original'); } };
    const precondition = await withGroupWriteScope(scope, async () => {
      const captured = groupWritePrecondition('group', 'write')!;
      await withoutGroupWriteScope(() => captured.prepare());
      withoutGroupWriteScope(() => captured.check()); expect(scope.effects.has('write')).toBe(true);
      live = false; expect(() => withoutGroupWriteScope(() => captured.check())).toThrow('revoked original');
      live = true; return captured;
    });
    await expect(precondition.prepare()).rejects.toThrow('retired'); expect(() => precondition.check()).toThrow('retired');
  });
  it('binds a human creation to one host-generated group exactly once', async () => {
    const scope: GroupWriteScope = { groupProjectId: '', active: true, effects: new Set(), check() {}, creation: { published: false, notifications: [] } };
    await withGroupWriteScope(scope, async () => {
      expect(bindGroupCreation('generated')).toBe(scope);
      expect(() => bindGroupCreation('another')).toThrow('unavailable'); expect(scope.groupProjectId).toBe('generated');
    });
  });
});
