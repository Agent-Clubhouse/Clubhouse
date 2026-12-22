import { describe, expect, it } from 'vitest';
import { claudePermissionReason, isCliOwnCheck, loggableReasonType, permissionDenialReason, permissionReasonText, PERMISSION_REASON_MAX } from './permission-reason';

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

  it('gives a denial the CLI\'s own sentence, then the summary, then the description', () => {
    const detail = 'Contains zsh parameter expansion ${(f)var}';
    expect(permissionDenialReason({ reason: claudePermissionReason({ decisionReasonType: 'safetyCheck', decisionReason: detail }), description: 'List files' })).toBe(detail);
    expect(permissionDenialReason({ reason: { summary: 'something new' }, description: 'List files' })).toBe('something new');
    expect(permissionDenialReason({ description: 'List files' })).toBe('List files');
    expect(permissionDenialReason({})).toBeUndefined();
  });

  it("tells the CLI's own checks from asks someone configured, and from ones with no category", () => {
    const own = (decisionReasonType?: string, decisionReasonCode?: string) =>
      isCliOwnCheck(claudePermissionReason({ decisionReason: 'why', decisionReasonType, decisionReasonCode }));
    expect(own('safetyCheck')).toBe(true);
    expect(own('safetyCheck', 'wide_removal')).toBe(true);
    expect(own(undefined, 'wide_removal')).toBe(true);
    for (const type of ['rule', 'hook', 'classifier', 'workingDir', 'sandboxOverride', 'mode', 'other', 'novel', '', 'safetycheck', undefined]) {
      expect(own(type), String(type)).toBe(false);
    }
    // A compound command doesn't say which of its parts asked, even with a code.
    expect(own('subcommandResults')).toBe(false);
    expect(own('subcommandResults', 'wide_removal')).toBe(false);
    expect(own('rule', 'wide_removal')).toBe(false);
    // A code that is someone's policy, or one Clubhouse doesn't know.
    expect(own('safetyCheck', 'org_ask_ceiling')).toBe(false);
    expect(own('safetyCheck', 'novel_code')).toBe(false);
    // An empty string is not an absent one.
    expect(own('', 'wide_removal')).toBe(false);
    expect(own('safetyCheck', '')).toBe(false);
    expect(own('', '')).toBe(false);
    expect(claudePermissionReason({ decisionReasonType: '', decisionReasonCode: '', decisionReason: 'why' })).toEqual({ summary: 'why', type: '', code: '' });
    expect(isCliOwnCheck(undefined)).toBe(false);
  });

  it('logs a category only by a known name', () => {
    expect(loggableReasonType('classifier')).toBe('classifier');
    expect(loggableReasonType('InstrumentationKey=private')).toBe('unknown');
    expect(loggableReasonType('toString')).toBe('unknown');
    expect(loggableReasonType(undefined)).toBeUndefined();
  });

  it('bounds the CLI text', () => {
    const r = claudePermissionReason({ decisionReasonType: 'safetyCheck', decisionReason: 'x'.repeat(5000) });
    expect(r?.detail).toHaveLength(PERMISSION_REASON_MAX);
    expect(r?.detail?.endsWith('…')).toBe(true);
  });
});
