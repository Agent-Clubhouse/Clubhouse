import { describe, expect, it } from 'vitest';
import { canonicalHash } from './canonical-hash';

// Saved revisions, delivery records and confirmations hold these hashes, so the bytes may never change.
describe('canonicalHash', () => {
  it('keeps the values it had before it moved out of the planner (#4361)', () => {
    expect(canonicalHash({ content: 'You are @@AgentName.' })).toBe('096a2b3169eeb89f913dc76d7bdcefbad2194cda377cecc7e651bbe861c61aee');
    expect(canonicalHash({ skillName: 'review', files: [{ path: 'SKILL.md', content: '# Review\n', executable: undefined }, { path: 'run.sh', content: 'echo hi', executable: true }] }))
      .toBe('860f650abaa971d653f19c6dab98c786c3dc5521452150db467345c1ee1d0e43');
    expect(canonicalHash([null, true, 3.5, 'é', { b: [2, 1], a: {} }])).toBe('2fb8dd81734ef8e5272c91fa5cf08db84ce6b6b83874ed001e2df1981b4ee2f2');
  });

  it('ignores the order keys were written in, and not the order of an array', () => {
    expect(canonicalHash({ a: 1, b: 2 })).toBe(canonicalHash({ b: 2, a: 1 }));
    expect(canonicalHash([1, 2])).not.toBe(canonicalHash([2, 1]));
  });
});

describe('versioned execution-plan admission digest (#6004)', () => {
  it('binds support bytes, modes, order, explicit defaults and host generations in one canonical preimage', async () => {
    const { digestExecutionPlan } = await import('./canonical-hash');
    const plan = { plugins: [{ id: 'review', enabled: false, excludedConstituents: [] }], files: [{ path: 'support.json', bytes: 'e30=', executable: false }], policyGeneration: 1 };
    const digest = digestExecutionPlan(plan);
    expect(digest).toMatchObject({ version: 1, algorithm: 'sha256', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(digestExecutionPlan({ policyGeneration: 1, files: plan.files, plugins: plan.plugins })).toEqual(digest);
    expect(digestExecutionPlan({ ...plan, files: [{ ...plan.files[0], bytes: 'eyJhIjoxfQ==' }] })).not.toEqual(digest);
    expect(digestExecutionPlan({ ...plan, files: [{ ...plan.files[0], executable: true }] })).not.toEqual(digest);
    expect(digestExecutionPlan({ ...plan, policyGeneration: 2 })).not.toEqual(digest);
  });
});
