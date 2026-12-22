import { describe, expect, it } from 'vitest';
import { namesGroup, readChangedGroupIds } from './group-change-events';

describe('group change events off the wire (#5470)', () => {
  it('reads named ids and "any", drops bad ids, and refuses what isn\'t one', () => {
    expect(readChangedGroupIds({ projectIds: ['gp1', 'gp2'] })).toEqual(['gp1', 'gp2']);
    expect(readChangedGroupIds({ projectIds: null })).toBeNull();
    expect(readChangedGroupIds({ projectIds: ['gp1', 7, '', 'x'.repeat(257)] })).toEqual(['gp1']);
    for (const bad of [undefined, null, 'gp1', {}, { projectIds: 'gp1' }]) expect(readChangedGroupIds(bad)).toBeUndefined();
  });

  it('reads more ids than a frame should name as null, and ignores fields a newer build adds', () => {
    expect(readChangedGroupIds({ projectIds: Array.from({ length: 501 }, (_, i) => `gp${i}`) })).toBeNull();
    expect(readChangedGroupIds({ projectIds: ['gp1'], added: true })).toEqual(['gp1']);
  });

  it('null names every group project', () => {
    expect(namesGroup(null, 'gp1')).toBe(true);
    expect(namesGroup(['gp1'], 'gp1')).toBe(true);
    expect(namesGroup(['gp2'], 'gp1')).toBe(false);
  });
});
