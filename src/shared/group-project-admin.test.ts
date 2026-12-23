import { describe, it, expect } from 'vitest';
import { getProjectAdmins } from './group-project-admin';

describe('group-project admin helpers', () => {
  it('getProjectAdmins reads the admins array defensively', () => {
    expect(getProjectAdmins(undefined)).toEqual([]);
    expect(getProjectAdmins({})).toEqual([]);
    expect(getProjectAdmins({ admins: 'nope' })).toEqual([]);
    expect(getProjectAdmins({ admins: ['a', 1, 'b'] })).toEqual(['a', 'b']);
  });
});

