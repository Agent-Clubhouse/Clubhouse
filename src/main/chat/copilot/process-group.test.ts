/**
 * The Copilot server's process group is signalled only while a member is known
 * to hold it, and gets at most one SIGTERM and one SIGKILL (#4697). Every
 * process.kill is stubbed; no real process is signalled.
 */
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ownProcessGroup } from './process-group';

const PID = 4242;

function fakeChild(pid: number | null = PID) {
  // null stands for a spawn that produced no pid.
  return Object.assign(new EventEmitter(), { pid: pid ?? undefined, stdout: new EventEmitter(), stderr: new EventEmitter() });
}
type Fake = ReturnType<typeof fakeChild>;
const own = (child: Fake, escalateMs = 2_000) => ownProcessGroup(child as unknown as ChildProcess, { escalateMs });
const pipesEof = (child: Fake) => { child.stdout.emit('end'); child.stderr.emit('end'); };

let kill: ReturnType<typeof vi.fn>;
const groupSignals = () => kill.mock.calls.filter(([target]) => target === -PID).map(([, sig]) => sig);

beforeEach(() => {
  vi.useFakeTimers();
  // Succeeds as a reused id would: only the witness can keep it unsignalled.
  kill = vi.fn(() => true);
  vi.spyOn(process, 'kill').mockImplementation(kill as unknown as typeof process.kill);
});
afterEach(() => { vi.useRealTimers(); });

describe('Copilot process group ownership', () => {
  it('sends nothing once the leader is reaped and the pipes are at EOF, even if the id is reused', async () => {
    const child = fakeChild();
    const group = own(child);
    pipesEof(child);
    child.emit('exit', 0, null);
    await group.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kill).not.toHaveBeenCalled();
  });

  it('sends nothing after close', async () => {
    const child = fakeChild();
    const group = own(child);
    child.emit('exit', 0, null);
    expect(groupSignals()).toEqual(['SIGKILL']); // the pipes were still held at exit
    pipesEof(child);
    child.emit('close', 0, null);
    await group.stop();
    await group.stop();
    expect(groupSignals()).toEqual(['SIGKILL']);
  });

  it('stop then exit: one SIGTERM and exactly one final SIGKILL', async () => {
    const child = fakeChild();
    const group = own(child);
    const first = group.stop();
    const second = group.stop();
    expect(second).toBe(first);
    expect(groupSignals()).toEqual(['SIGTERM']);
    child.emit('exit', null, 'SIGTERM'); // a member still holds the pipes
    await first;
    await vi.advanceTimersByTimeAsync(10_000);
    pipesEof(child);
    child.emit('close', null, 'SIGTERM');
    await group.stop();
    expect(groupSignals()).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('escalates once after the grace, and exit afterwards adds no second SIGKILL', async () => {
    const child = fakeChild();
    const group = own(child, 2_000);
    const stopping = group.stop();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(groupSignals()).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(groupSignals()).toEqual(['SIGTERM', 'SIGKILL']);
    child.emit('exit', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(groupSignals()).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('stops without escalation when the group closes in the grace', async () => {
    const child = fakeChild();
    const group = own(child);
    const stopping = group.stop();
    pipesEof(child);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    await stopping;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(groupSignals()).toEqual(['SIGTERM']);
  });

  it('stops signalling after ESRCH or EPERM', async () => {
    for (const code of ['ESRCH', 'EPERM']) {
      kill.mockReset().mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
      const child = fakeChild();
      await own(child).stop();
      child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(groupSignals()).toEqual(['SIGTERM']);
    }
  });

  it('never signals when the spawn produced no pid', async () => {
    const child = fakeChild(null);
    await own(child).stop();
    child.emit('exit', 1, null);
    expect(kill).not.toHaveBeenCalled();
  });
});
