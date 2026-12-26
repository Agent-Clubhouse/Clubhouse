import { afterEach, expect, it, vi } from 'vitest';
import {
  _resetOrchestrationGateForTesting, closeCrossProject, isCrossProjectEnabled, isOrchestrationEnabled,
  notifyToolGateChange, onOrchestrationGateChange, orchestrationControl, setOrchestrationEnabled,
} from './orchestration-gate';

afterEach(_resetOrchestrationGateForTesting);

it('fails closed and revokes both gates for only the named agent', ({ onTestFinished }) => {
  const changed = vi.fn();
  onTestFinished(onOrchestrationGateChange(changed));
  closeCrossProject('unknown');
  expect(isOrchestrationEnabled('unknown')).toBe(false);
  expect(isCrossProjectEnabled('unknown')).toBe(false);

  setOrchestrationEnabled('local', true);
  expect(isCrossProjectEnabled('local')).toBe(false);
  setOrchestrationEnabled('other', true, { crossProject: true, control: 'ask-everything' });
  expect(orchestrationControl('other')).toBe('ask-everything');
  setOrchestrationEnabled('other', false, { crossProject: true });
  setOrchestrationEnabled('other', false);
  expect(isOrchestrationEnabled('other')).toBe(false);
  expect(isCrossProjectEnabled('other')).toBe(false);
  expect(orchestrationControl('other')).toBeUndefined();
  expect(isOrchestrationEnabled('local')).toBe(true);
  expect(changed.mock.calls).toEqual([['local'], ['other'], ['other']]);
});

it('updates approval silently and preserves it across a cross-project close', ({ onTestFinished }) => {
  const changes: boolean[] = [];
  onTestFinished(onOrchestrationGateChange(id => changes.push(isCrossProjectEnabled(id))));
  setOrchestrationEnabled('a', true);
  setOrchestrationEnabled('a', true, { crossProject: true, control: 'hands-off' });
  setOrchestrationEnabled('a', true, { crossProject: true, control: 'ask-before-start' });
  setOrchestrationEnabled('a', true, { crossProject: true });
  expect(orchestrationControl('a')).toBe('ask-before-start');
  closeCrossProject('a');
  closeCrossProject('a');
  expect(isOrchestrationEnabled('a')).toBe(true);
  expect(orchestrationControl('a')).toBe('ask-before-start');
  expect(changes).toEqual([false, true, false]);
});

it('resets agent state but keeps subscribers for external tool changes until they unsubscribe', () => {
  setOrchestrationEnabled('a', true);
  const changed = vi.fn();
  const stop = onOrchestrationGateChange(changed);
  _resetOrchestrationGateForTesting();
  notifyToolGateChange('dispatcher');
  stop();
  notifyToolGateChange('dispatcher');
  expect(isOrchestrationEnabled('a')).toBe(false);
  expect(isOrchestrationEnabled('dispatcher')).toBe(false);
  expect(changed.mock.calls).toEqual([['dispatcher']]);
});
