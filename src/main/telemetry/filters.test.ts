import { describe, expect, it } from 'vitest';
import { compileFilter, recordingLevel, TEST_TARGET_KEY } from './filters';

const item = (name: string, isError = false) => ({ name: 'clubhouse.' + name, attributes: {}, isError });

describe('recordingLevel', () => {
  it('uses errors as the floor and records the most verbose destination regardless of order', () => {
    expect(recordingLevel([])).toBe('errors');
    expect(recordingLevel(['errors'])).toBe('errors');
    expect(recordingLevel(['errors', 'standard'])).toBe('standard');
    expect(recordingLevel(['errors', 'standard', 'detailed'])).toBe('detailed');
    expect(recordingLevel(['detailed', 'standard'])).toBe('detailed');
  });
});

describe('per-destination telemetry', () => {
  const errors = compileFilter({ level: 'errors', preset: 'all' }, 'a');
  const standard = compileFilter({ level: 'standard', preset: 'all' }, 'a');
  const detailed = compileFilter({ level: 'detailed', preset: 'all' }, 'a');
  const activity = compileFilter({ level: 'detailed', preset: 'user_activity' }, 'b');

  it('admits standard spans to the errors tail without raising the log or metric level', () => {
    expect(errors.errorTail).toBe(true);
    expect(standard.errorTail).toBe(false);
    expect(detailed.errorTail).toBe(false);
    expect(errors.span(item('agent.spawn'))).toBe(true);
    expect(errors.span(item('ipc.invoke', true))).toBe(false);
    expect(errors.log(item('exception'))).toBe(true);
    expect(errors.log(item('ui.feature_used'))).toBe(false);
    expect(errors.metric('clubhouse.app.sessions')).toBe(true);
    expect(errors.metric('clubhouse.app.startup.duration')).toBe(false);
  });

  it('separates standard and detailed diagnostics', () => {
    expect(standard.log(item('app.config_snapshot'))).toBe(true);
    expect(standard.metric('clubhouse.agent.spawns')).toBe(true);
    expect(standard.span(item('agent.tool_call'))).toBe(false);
    expect(standard.log(item('action.run_detail'))).toBe(false);
    expect(detailed.span(item('agent.tool_call'))).toBe(true);
    expect(detailed.log(item('action.run_detail'))).toBe(true);
  });

  it('drops unknown, inherited and wrong-signal names even at detailed level', () => {
    expect(detailed.span(item('exception', true))).toBe(false);
    expect(detailed.log(item('agent.spawn'))).toBe(false);
    expect(detailed.metric('clubhouse.agent.spawn')).toBe(false);
    for (const name of ['constructor', 'clubhouse.unknown']) {
      expect(detailed.span({ name, attributes: {}, isError: true })).toBe(false);
      expect(detailed.log({ name, attributes: {} })).toBe(false);
      expect(detailed.metric(name)).toBe(false);
    }
  });

  it.each(['span', 'log'] as const)('routes a test %s only to its string target', (signal) => {
    const test = { ...item('telemetry.test'), attributes: { 'clubhouse.telemetry.destination': 'b' } };
    expect(errors[signal](test)).toBe(false);
    expect(activity[signal](test)).toBe(true);
    expect(errors[signal](item('telemetry.test'))).toBe(true);
    expect(errors[signal]({ ...test, attributes: { [TEST_TARGET_KEY]: 123 } })).toBe(true);
  });

  it('ignores destination attributes on ordinary activity and error reports', () => {
    const attributes = { [TEST_TARGET_KEY]: 'a' };
    expect(activity.span({ ...item('agent.turn'), attributes })).toBe(true);
    expect(activity.log({ ...item('exception'), attributes })).toBe(true);
  });

  it('keeps activity spans and failed flow spans but excludes detailed spans even on failure', () => {
    expect(activity.span(item('agent.permission'))).toBe(true);
    expect(activity.span(item('app.startup'))).toBe(true);
    expect(activity.span(item('provider.resolve'))).toBe(false);
    expect(activity.span(item('provider.resolve', true))).toBe(true);
    expect(activity.span(item('ipc.invoke', true))).toBe(false);
  });

  it('keeps feedback, navigation and error events while excluding diagnostics', () => {
    expect(activity.log(item('ui.feature_used'))).toBe(true);
    expect(activity.log(item('helper.routed'))).toBe(true);
    expect(activity.log(item('feedback.captured'))).toBe(true);
    expect(activity.log(item('app.config_snapshot', true))).toBe(false);
    expect(activity.log(item('action.run_detail'))).toBe(false);
  });

  it('limits activity metrics to sessions, drops and startup, subject to the destination level', () => {
    expect(activity.metric('clubhouse.app.sessions')).toBe(true);
    expect(activity.metric('clubhouse.telemetry.dropped')).toBe(true);
    expect(activity.metric('clubhouse.app.startup.duration')).toBe(true);
    expect(activity.metric('clubhouse.agent.spawns')).toBe(false);
    const limited = compileFilter({ level: 'errors', preset: 'user_activity' }, 'b');
    expect(limited.metric('clubhouse.app.startup.duration')).toBe(false);
    expect(limited.log(item('ui.feature_used'))).toBe(false);
  });
});
