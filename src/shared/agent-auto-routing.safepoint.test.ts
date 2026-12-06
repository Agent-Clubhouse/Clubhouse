import { describe, expect, it } from 'vitest';
import {
  evaluateAutoFailoverSafePoint,
  formatAutoSwitchNotice,
  formatAutoSwitchReason,
} from './agent-auto-routing';

describe('evaluateAutoFailoverSafePoint (#4766 PR 2)', () => {
  it('blocks switching on terminal/PTY runtimes where tool/approval state is unverified', () => {
    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'pty',
      runtimeState: 'idle',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: false,
      inFlightToolsCount: 0,
      atTurnBoundary: true,
    })).toEqual({ safe: false, reason: 'terminal_runtime_unverified' });
  });

  it('never switches when any approval or question is pending — even when stalled on quota', () => {
    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'waiting_permission',
      pendingPermissionsCount: 1,
      pendingQuestionsCount: 0,
      hasActiveTurn: false,
      inFlightToolsCount: 0,
      stalledOnQuota: true,
    })).toEqual({ safe: false, reason: 'pending_approvals_or_questions' });

    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'idle',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 1,
      hasActiveTurn: false,
      inFlightToolsCount: 0,
      stalledOnQuota: true,
    })).toEqual({ safe: false, reason: 'pending_approvals_or_questions' });

    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'waiting_permission',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: false,
      inFlightToolsCount: 0,
    })).toEqual({ safe: false, reason: 'pending_approvals_or_questions' });
  });

  it('never switches mid-tool-call or mid-write when inFlightToolsCount > 0', () => {
    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'working',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: true,
      inFlightToolsCount: 1,
      stalledOnQuota: true,
    })).toEqual({ safe: false, reason: 'in_flight_tool_call' });

    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'idle',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: false,
      inFlightToolsCount: 2,
      atTurnBoundary: true,
    })).toEqual({ safe: false, reason: 'in_flight_tool_call' });
  });

  it('never switches during an active turn without a quota stall', () => {
    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'working',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: true,
      inFlightToolsCount: 0,
    })).toEqual({ safe: false, reason: 'active_turn' });
  });

  it('permits switching at turn_boundary, idle, and stalled_on_quota when approvals and tools are clear', () => {
    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'idle',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: false,
      inFlightToolsCount: 0,
      atTurnBoundary: true,
    })).toEqual({ safe: true, safePoint: 'turn_boundary' });

    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'idle',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: false,
      inFlightToolsCount: 0,
    })).toEqual({ safe: true, safePoint: 'idle' });

    expect(evaluateAutoFailoverSafePoint({
      runtimeKind: 'chat',
      runtimeState: 'error',
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 0,
      hasActiveTurn: true,
      inFlightToolsCount: 0,
      stalledOnQuota: true,
    })).toEqual({ safe: true, safePoint: 'stalled_on_quota' });
  });

  it('formats plain human-readable switch reasons and chat notices without secrets', () => {
    expect(formatAutoSwitchReason('current_quota_exhausted')).toMatch(/limit/i);
    const notice = formatAutoSwitchNotice({
      fromProvider: 'claude-code',
      toProvider: 'codex-cli',
      reason: 'current_quota_exhausted',
      safePoint: 'stalled_on_quota',
      bootstrapped: true,
    });
    expect(notice).toContain('Claude Code');
    expect(notice).toContain('Codex');
    expect(notice).toMatch(/transcript summary/i);
  });
});
