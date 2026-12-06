import { describe, expect, it } from 'vitest';
import { claudePermissionReason, permissionReasonText, PERMISSION_REASON_MAX } from './permission-reason';

describe('claudePermissionReason (#4791)', () => {
  it('is undefined when the CLI gave no reason', () => {
    expect(claudePermissionReason({})).toBeUndefined();
    expect(claudePermissionReason({ decisionReason: '  ' })).toBeUndefined();
  });

  it('words a safety check, keeps the CLI text as detail and marks it kept in Full access', () => {
    const r = claudePermissionReason({
      decisionReasonType: 'safetyCheck', classifierApprovable: false,
      decisionReason: "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.",
    });
    expect(r).toEqual({
      summary: "Claude Code's safety check asks about this in every permission mode, Full access included",
      detail: "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.",
      type: 'safetyCheck',
      classifierApprovable: false,
      keptInFullAccess: true,
    });
    expect(permissionReasonText(r!)).toBe(`${r!.summary}. ${r!.detail}`);
  });

  it('prefers the code over the type, and a wide removal inside a compound command is kept too', () => {
    const r = claudePermissionReason({ decisionReasonType: 'subcommandResults', decisionReasonCode: 'wide_removal', decisionReason: 'rm -rf $X/' });
    expect(r?.summary).toMatch(/could delete a top-level folder/);
    expect(r?.keptInFullAccess).toBe(true);
  });

  it('a rule ask is not marked kept, and an unknown type falls back to the CLI text', () => {
    expect(claudePermissionReason({ decisionReasonType: 'rule', decisionReason: 'Bash(git push:*)' })).toEqual({
      summary: 'A permission rule in your Claude Code settings asks about this', detail: 'Bash(git push:*)', type: 'rule',
    });
    const r = claudePermissionReason({ decisionReasonType: 'novel', decisionReason: 'something new' });
    expect(r).toEqual({ summary: 'something new', type: 'novel' });
    expect(permissionReasonText(r!)).toBe('something new');
  });

  it('bounds the CLI text', () => {
    const r = claudePermissionReason({ decisionReasonType: 'safetyCheck', decisionReason: 'x'.repeat(5000) });
    expect(r?.detail).toHaveLength(PERMISSION_REASON_MAX);
    expect(r?.detail?.endsWith('…')).toBe(true);
  });
});
