import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useRemoteTerminalDrop } from './useRemoteTerminalDrop';
import type { TerminalDropReceipt } from '../../../shared/terminal-file-drop';
const fixture = vi.hoisted(() => ({ generation: 'original', upload: vi.fn(), report: vi.fn() }));
vi.mock('./remoteTerminalDrop', () => ({ uploadTerminalDrop: fixture.upload }));
vi.mock('../actions/remoteHumanLifetime', () => ({ remoteHumanLifetime: () => fixture.generation, useRemoteHumanLifetime: () => fixture.generation }));
vi.mock('../../chrome/telemetry', () => ({ reportChromeActionFailed: fixture.report }));
beforeEach(() => { fixture.report.mockClear(); });
const receipt = (operation: string, state: TerminalDropReceipt['state']): TerminalDropReceipt => ({ version: 1, operation, state, files: 1 });
it('keeps a lost result across remount and uses only status recovery without uploading again', async () => {
  fixture.generation = 'original'; fixture.upload.mockReset();
  fixture.upload.mockImplementation(async (_api, _host, _terminal, _files, _current, committing) => { committing('lost-operation'); throw new Error('lost response'); });
  const status = vi.fn(async () => receipt('lost-operation', 'inserted'));
  window.clubhouse.annexClient.terminalDropStatus = status;
  const first = renderHook(() => useRemoteTerminalDrop('remount-host', 'shell', 'owner'));
  await act(() => first.result.current.drop([])); expect(first.result.current.canCheck).toBe(true); first.unmount();
  const second = renderHook(() => useRemoteTerminalDrop('remount-host', 'shell', 'owner'));
  expect(second.result.current.canCheck).toBe(true); await act(() => second.result.current.checkStatus());
  expect(second.result.current.feedback).toContain('Files inserted'); expect(second.result.current.canCheck).toBe(false);
  expect(status).toHaveBeenCalledExactlyOnceWith('remount-host', 'lost-operation'); expect(fixture.upload).toHaveBeenCalledTimes(1); second.unmount();
});
it('an old status result cannot erase a newer lost operation through a connection ABA and remount', async () => {
  fixture.generation = 'first'; fixture.upload.mockReset(); let next = 0;
  fixture.upload.mockImplementation(async (_api, _host, _terminal, _files, _current, committing) => { committing(`operation-${++next}`); throw new Error('lost response'); });
  let finishOld!: (value: TerminalDropReceipt) => void;
  const status = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockResolvedValueOnce(receipt('operation-1', 'inserted')).mockResolvedValueOnce(receipt('operation-2', 'unknown'));
  window.clubhouse.annexClient.terminalDropStatus = status;
  const view = renderHook(() => useRemoteTerminalDrop('aba-host', 'shell', 'owner'));
  await act(() => view.result.current.drop([]));
  let old!: Promise<void>; act(() => { old = view.result.current.checkStatus(); });
  fixture.generation = 'second'; view.rerender();
  await act(() => view.result.current.checkStatus());
  await act(() => view.result.current.drop([])); expect(view.result.current.canCheck).toBe(true);
  await act(async () => { finishOld(receipt('operation-1', 'inserted')); await old; });
  expect(view.result.current.canCheck).toBe(true); view.unmount();
  const remount = renderHook(() => useRemoteTerminalDrop('aba-host', 'shell', 'owner'));
  await act(() => remount.result.current.checkStatus());
  expect(status.mock.calls.at(-1)).toEqual(['aba-host', 'operation-2']);
  expect(remount.result.current.canCheck).toBe(true); expect(fixture.upload).toHaveBeenCalledTimes(2); remount.unmount();
});
it('a view retired during hashing cannot start the old begin or publish feedback into its replacement', async () => {
  fixture.generation = 'before'; fixture.upload.mockReset(); let current!: () => boolean, finish!: (value: TerminalDropReceipt) => void;
  fixture.upload.mockImplementation((_api, _host, _terminal, _files, check) => { current = check; return new Promise(resolve => { finish = resolve; }); });
  const view = renderHook(() => useRemoteTerminalDrop('hash-host', 'shell', 'owner'));
  let pending!: Promise<void>; act(() => { pending = view.result.current.drop([]); });
  await waitFor(() => expect(fixture.upload).toHaveBeenCalled());
  expect(current()).toBe(true); fixture.generation = 'after'; view.rerender(); expect(current()).toBe(false);
  await act(async () => { finish(receipt('never-submitted', 'inserted')); await pending; });
  expect(view.result.current.feedback).toBe(''); expect(view.result.current.canCheck).toBe(false); view.unmount();
});

it('observes an adapter host switch even when a stable IO object has not rerendered', async () => {
  fixture.generation = 'same'; fixture.upload.mockReset(); let original = true, current!: () => boolean, finish!: (value: TerminalDropReceipt) => void;
  fixture.upload.mockImplementation((_api, _host, _terminal, _files, check) => { current = check; return new Promise(resolve => { finish = resolve; }); });
  const view = renderHook(() => useRemoteTerminalDrop('getter-host', 'shell', 'stable-io', () => original));
  let pending!: Promise<void>; act(() => { pending = view.result.current.drop([]); });
  expect(current()).toBe(true); original = false; expect(current()).toBe(false);
  await act(async () => { finish(receipt('never-submitted', 'inserted')); await pending; });
  expect(view.result.current.feedback).not.toContain('Files inserted'); view.unmount();
});

it.each(['receipt expiry', 'main prune', 'window retirement'] as const)('B1 clears only the unavailable pending outcome after %s and preserves honest uncertainty', async reason => {
  fixture.generation = 'same'; fixture.upload.mockReset(); let count = 0;
  fixture.upload.mockImplementation(async (_api, _host, _terminal, _files, _current, committing) => { committing(`expired-${++count}`); throw new Error('lost reply'); });
  const status = vi.fn(async () => { throw new Error('terminal_drop_outcome_unavailable'); }); window.clubhouse.annexClient.terminalDropStatus = status;
  const view = renderHook(() => useRemoteTerminalDrop(`unavailable-${reason}`, 'shell', 'owner'));
  await act(() => view.result.current.drop([])); expect(view.result.current.canCheck).toBe(true);
  await act(() => view.result.current.checkStatus()); expect(view.result.current.canCheck).toBe(false);
  expect(view.result.current.feedback).toContain('may have been inserted'); expect(fixture.upload).toHaveBeenCalledTimes(1);
  await act(() => view.result.current.drop([])); expect(fixture.upload).toHaveBeenCalledTimes(2); view.unmount();
});
it('B1 a stale unavailable reply cannot clear a newer uncertain operation', async () => {
  fixture.generation = 'same'; fixture.upload.mockReset(); let count = 0;
  fixture.upload.mockImplementation(async (_api, _host, _terminal, _files, _current, committing) => { committing(`newer-${++count}`); throw new Error('lost'); });
  let rejectOld!: (error: Error) => void;
  const status = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; })).mockRejectedValueOnce(new Error('terminal_drop_outcome_unavailable')).mockResolvedValueOnce(receipt('newer-2', 'unknown'));
  window.clubhouse.annexClient.terminalDropStatus = status;
  const view = renderHook(() => useRemoteTerminalDrop('unavailable-ABA', 'shell', 'owner'));
  await act(() => view.result.current.drop([])); let old!: Promise<void>; act(() => { old = view.result.current.checkStatus(); });
  fixture.generation = 'replacement'; view.rerender(); await act(() => view.result.current.checkStatus());
  await act(() => view.result.current.drop([]));
  await act(async () => { rejectOld(new Error('terminal_drop_outcome_unavailable')); await old; });
  expect(view.result.current.canCheck).toBe(true); await act(() => view.result.current.checkStatus());
  expect(status.mock.calls.at(-1)).toEqual(['unavailable-ABA', 'newer-2']); expect(fixture.upload).toHaveBeenCalledTimes(2); view.unmount();
});
it('B1 a missing legacy stream capability reports unsupported/unavailable without an upload retry', async () => {
  fixture.generation = 'legacy'; fixture.upload.mockReset().mockRejectedValueOnce(new Error('annex_stream_scope_unavailable'));
  const view = renderHook(() => useRemoteTerminalDrop('legacy-host', 'shell', 'owner'));
  await act(() => view.result.current.drop([])); expect(view.result.current.feedback).toContain('not supported or not currently available');
  expect(view.result.current.canCheck).toBe(false); expect(fixture.upload).toHaveBeenCalledTimes(1);
  expect(fixture.report).toHaveBeenCalledWith('terminal_drop_upload', expect.any(Error));
  view.unmount();
});

it('reports terminal_drop_status when checkStatus fails', async () => {
  fixture.generation = 'same'; fixture.upload.mockReset();
  fixture.upload.mockImplementation(async (_api, _host, _terminal, _files, _current, committing) => { committing('status-fail'); throw new Error('lost reply'); });
  const status = vi.fn(async () => { throw new Error('status_failed'); });
  window.clubhouse.annexClient.terminalDropStatus = status;
  const view = renderHook(() => useRemoteTerminalDrop('status-fail-host', 'shell', 'owner'));
  await act(() => view.result.current.drop([]));
  expect(fixture.report).toHaveBeenCalledWith('terminal_drop_upload', expect.any(Error));
  fixture.report.mockClear();
  await act(() => view.result.current.checkStatus());
  expect(fixture.report).toHaveBeenCalledWith('terminal_drop_status', expect.any(Error));
  view.unmount();
});

it('B1 clears an unavailable commit reply without classifying a possible insertion as refused', async () => {
  fixture.generation = 'same'; fixture.upload.mockReset();
  fixture.upload.mockImplementation(async (_api, _host, _terminal, _files, _current, committing) => { committing('expired-commit'); throw new Error('terminal_drop_outcome_unavailable'); });
  const view = renderHook(() => useRemoteTerminalDrop('unavailable-commit', 'shell', 'owner'));
  await act(() => view.result.current.drop([])); expect(view.result.current.canCheck).toBe(false);
  expect(view.result.current.feedback).toContain('may have been inserted'); expect(fixture.upload).toHaveBeenCalledTimes(1); view.unmount();
});
