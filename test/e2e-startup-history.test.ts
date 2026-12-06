import { expect, it, vi } from 'vitest';
import { replayCompleteStartupHistory } from '../e2e/startup-history';

it('replays complete raw histories without filtering or changing their order', () => {
  const messages = Array.from({ length: 180 }, (_, i) => `console-${i}`);
  const errors = Array.from({ length: 180 }, (_, i) => new Error(`page-${i}`));
  const observed: unknown[] = [];
  replayCompleteStartupHistory(messages, errors, message => observed.push(message), error => observed.push(error));
  expect(observed).toEqual([...messages, ...errors]);
});

it('refuses every ambiguous retained length for either raw channel before any replay', () => {
  for (let length = 181; length <= 200; length++) {
    for (const channel of ['console', 'page-error']) {
      const onMessage = vi.fn(), onError = vi.fn();
      expect(() => replayCompleteStartupHistory(
        Array.from({ length: channel === 'console' ? length : 1 }, () => 'message'),
        Array.from({ length: channel === 'page-error' ? length : 1 }, () => new Error('page failure')),
        onMessage, onError,
      )).toThrow(`Startup ${channel} history may be truncated`);
      expect(onMessage).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    }
  }
});

it('cannot pass an early critical error followed by 200 info entries after locked eviction loses the error', () => {
  const history = [{ type: 'error', text: 'early critical startup error' }];
  // Model the locked implementation: overflow at 201 drops the oldest 20.
  for (let i = 0; i < 200; i++) {
    history.push({ type: 'info', text: `info-${i}` });
    if (history.length > 200) history.splice(0, 20);
  }
  expect(history).toHaveLength(181);
  expect(history.every(message => message.type === 'info')).toBe(true);
  const critical: string[] = [];
  const record = vi.fn((message: typeof history[number]) => {
    if (message.type === 'error') critical.push(message.text);
  });
  expect(() => replayCompleteStartupHistory(history, [], record, vi.fn())).toThrow('Startup console history may be truncated');
  expect(record).not.toHaveBeenCalled();
  expect(critical).toEqual([]); // Empty filtered errors must not become a clean-startup claim.
});

it('checks a truncated page-error history before replaying even a complete console history', () => {
  const onMessage = vi.fn(), onError = vi.fn();
  expect(() => replayCompleteStartupHistory(['critical console error'], Array.from({ length: 201 }, () => new Error('page error')), onMessage, onError))
    .toThrow('Startup page-error history may be truncated');
  expect(onMessage).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});
