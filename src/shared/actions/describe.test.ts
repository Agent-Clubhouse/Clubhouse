import { describe, expect, it } from 'vitest';
import { cronToPresetFields, EVENT_LABELS, eventPhrase, describeAction, describeStep, describeTrigger, presetToCron, suggestActionName, type ActionNames } from './describe';
import type { ActionStep, ActionTrigger } from './types';

const names: ActionNames = {
  agent: (id) => ({ a1: 'release-lead', a2: 'pm', a3: 'qa' } as Record<string, string>)[id],
  project: (id) => ({ p1: 'web' } as Record<string, string>)[id],
};

describe('presets', () => {
  it('map to cron lines and back', () => {
    const f = { hour: 9, minute: 30, weekday: 3 };
    expect(presetToCron('daily', f)).toBe('30 9 * * *');
    expect(presetToCron('weekdays', f)).toBe('30 9 * * 1-5');
    expect(presetToCron('weekly', f)).toBe('30 9 * * 3');
    expect(presetToCron('hourly', f)).toBe('30 * * * *');
    expect(presetToCron('cron', f)).toBeNull();
    expect(cronToPresetFields('weekly', '30 9 * * 3')).toEqual(f);
  });
});

describe('describeTrigger', () => {
  it('describes no progress with its threshold, source and suggested name', () => {
    const trigger = { kind: 'event', event: 'agent.no_progress', source: { kind: 'agent', agentId: 'a1' }, delayMinutes: 5 } as const;
    expect(eventPhrase('agent.no_progress')).toBe('makes no progress');
    expect(EVENT_LABELS['agent.no_progress']).toBe('Makes no progress for a while');
    expect(describeTrigger(trigger, names)).toBe('release-lead makes no progress for 5 minutes');
    expect(describeTrigger({ ...trigger, delayMinutes: undefined, delaySeconds: 30, source: { kind: 'project', projectId: 'p1' } }, names))
      .toBe('any agent in web makes no progress for 30 seconds');
    expect(suggestActionName({ trigger, steps: [{ kind: 'notify', text: 'Check' }] }, names))
      .toBe('When release-lead makes no progress, notify you');
  });

  it('describes seconds debounce, general coalescing and sliding throttle', () => {
    const trigger = { kind: 'event', event: 'git.commit', source: { kind: 'project', projectId: 'p1' } } as const;
    expect(describeTrigger({ ...trigger, delaySeconds: 30, throttle: { maxRuns: 2, perMinutes: 5 } }, names))
      .toBe('30 seconds after web gets a new commit, at most 2 runs per 5 minutes (sliding window)');
    expect(describeTrigger({ ...trigger, coalesceSeconds: 10 }, names)).toBe('When web gets a new commit, grouped for 10 seconds from the first event');
  });
  it('describes the any-readable-agent scope and fixed grouping window', () => {
    const trigger = { kind: 'event', event: 'agent.turn_ended', source: { kind: 'any' } } as const;
    expect(describeTrigger(trigger)).toBe('When any readable agent finishes a turn, grouped for 60 seconds from the first turn');
    expect(describeTrigger({ ...trigger, coalesceSeconds: 10 })).toContain('grouped for 10 seconds from the first turn');
    expect(describeTrigger({ ...trigger, event: 'agent.quick_finished' })).toBe('When any readable agent finishes a quick run, grouped for 60 seconds from the first finish');
  });

  it('reads schedules in plain words', () => {
    expect(describeTrigger({ kind: 'schedule', preset: 'weekdays', cron: '0 9 * * 1-5', missed: 'skip' })).toBe('Weekdays at 9:00 AM');
  });

  it('reads events with their source and wait', () => {
    const t: ActionTrigger = { kind: 'event', event: 'agent.slept', source: { kind: 'agent', agentId: 'a1' }, delayMinutes: 30 };
    expect(describeTrigger(t, names)).toBe('30 minutes after release-lead goes to sleep');
    expect(describeTrigger({ kind: 'event', event: 'agent.woke', source: { kind: 'project', projectId: 'p1' } }, names))
      .toBe('When any agent in web wakes');
    expect(describeTrigger({ kind: 'event', event: 'agent.idle', source: { kind: 'agent', agentId: 'a1' }, delayMinutes: 60 }, names))
      .toBe('release-lead goes idle for 1 hour');
    expect(describeTrigger({ kind: 'event', event: 'git.remote_updated', source: { kind: 'project', projectId: 'p1' }, branch: 'main' }, names))
      .toBe('When web is pushed, pulled or fetched (main)');
    expect(describeTrigger({ kind: 'event', event: 'app.started', source: { kind: 'app' } }, names)).toBe('When Clubhouse starts');
  });

  it('falls back to generic words for unknown ids', () => {
    expect(describeTrigger({ kind: 'event', event: 'agent.woke', source: { kind: 'agent', agentId: 'gone' } }, names)).toBe('When an agent wakes');
  });
});

describe('describeAction and suggestActionName', () => {
  it('describes message steering and queued replacement and expiry, including subscriptions', () => {
    const step: ActionStep = { kind: 'message', agentId: 'a2', text: 'Check', delivery: 'steer', latestOnly: true, maxWaitMinutes: 5 };
    expect(describeStep(step, names)).toBe('Message pm, steer when busy, keep only the latest queued message, expire after 5 minutes queued');
    expect(describeAction({ trigger: { kind: 'event', event: 'app.started', source: { kind: 'app' } }, steps: [step], subscription: true }, names))
      .toContain('Tell pm, steer when busy, keep only the latest queued message, expire after 5 minutes queued');
  });
  const steps: ActionStep[] = [
    { kind: 'wake', agentId: 'a2', prompt: 'Post the plan' },
    { kind: 'notify', text: 'Done' },
  ];

  it('makes the list line', () => {
    expect(describeAction({ trigger: { kind: 'schedule', preset: 'weekdays', cron: '0 9 * * 1-5', missed: 'skip' }, steps }, names))
      .toBe('Weekdays at 9:00 AM → Wake pm with a prompt, then notify you');
  });

  it('suggests a name from the trigger and first step', () => {
    expect(suggestActionName({
      trigger: { kind: 'event', event: 'agent.slept', source: { kind: 'agent', agentId: 'a1' }, delayMinutes: 30 },
      steps: [{ kind: 'quick', projectId: 'p1', worktreeAgentId: 'a1', prompt: 'Tidy notes' }],
    }, names)).toBe('After release-lead goes to sleep, start a quick agent in release-lead’s worktree');
    expect(suggestActionName({ trigger: { kind: 'once', at: 1 }, steps }, names)).toBe('Once, wake pm with a prompt');
  });
});

it('describes a per-message queue threshold in minutes and seconds', () => {
  const trigger = { kind: 'event', event: 'agent.message_queued', source: { kind: 'agent', agentId: 'a1' }, delayMinutes: 5 } as const;
  expect(eventPhrase(trigger.event)).toBe('has a message still queued');
  expect(EVENT_LABELS[trigger.event]).toBe('A queued message is not picked up');
  expect(describeTrigger(trigger, names)).toBe('release-lead has a message queued for 5 minutes');
  expect(describeTrigger({ ...trigger, delayMinutes: undefined, delaySeconds: 30, source: { kind: 'project', projectId: 'p1' } }, names))
    .toBe('any agent in web has a message queued for 30 seconds');
});
