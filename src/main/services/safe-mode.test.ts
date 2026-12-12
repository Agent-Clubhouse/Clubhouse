import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';

vi.mock('fs', () => ({
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => path.join(os.tmpdir(), 'clubhouse-test-home')),
  },
  dialog: {
    showMessageBoxSync: vi.fn(),
    showMessageBox: vi.fn(),
  },
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

const telEvent = vi.hoisted(() => vi.fn());
vi.mock('../telemetry', () => ({
  tel: { event: telEvent },
  ATTR: { safeModeTrigger: (v: string) => ({ key: 'clubhouse.safe_mode.trigger', kind: 'enum', value: v }) },
}));

import * as fs from 'fs';
import { dialog } from 'electron';
import { handleSafeModeStartupAsync } from './safe-mode';
import { appLog } from './log-service';
import {
  readMarker,
  writeMarker,
  clearMarker,
  shouldShowSafeModeDialog,
  incrementAttempt,
  handleSafeModeDialog,
  handleSafeModeStartup,
  isSafeModeActive,
} from './safe-mode';

const MARKER_PATH = path.join(os.tmpdir(), 'clubhouse-test-home', '.clubhouse', '.startup-marker');

describe('safe-mode', () => {
  const originalSafeModeEnv = process.env.CLUBHOUSE_SAFE_MODE;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CLUBHOUSE_SAFE_MODE;
  });

  afterEach(() => {
    if (originalSafeModeEnv === undefined) {
      delete process.env.CLUBHOUSE_SAFE_MODE;
    } else {
      process.env.CLUBHOUSE_SAFE_MODE = originalSafeModeEnv;
    }
  });

  describe('readMarker', () => {
    it('returns parsed marker when file exists', () => {
      const marker = { timestamp: 1000, attempt: 2, lastEnabledPlugins: ['a'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      expect(readMarker()).toEqual(marker);
    });

    it('returns null when file does not exist', () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      expect(readMarker()).toBeNull();
    });

    it('returns null on corrupt JSON', () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{{invalid');
      expect(readMarker()).toBeNull();
    });
  });

  describe('writeMarker', () => {
    it('creates marker with attempt=1 when no existing marker', () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      writeMarker(['plugin-a']);
      expect(fs.mkdirSync).toHaveBeenCalled();
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        MARKER_PATH,
        expect.any(String),
        expect.anything(),
      );
      const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
      expect(written.attempt).toBe(1);
      expect(written.lastEnabledPlugins).toEqual(['plugin-a']);
      expect(typeof written.timestamp).toBe('number');
    });

    it('increments attempt when existing marker exists', () => {
      const existing = { timestamp: 1000, attempt: 1, lastEnabledPlugins: ['old'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(existing));
      writeMarker(['new-plugin']);
      const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
      expect(written.attempt).toBe(2);
      expect(written.lastEnabledPlugins).toEqual(['new-plugin']);
    });
  });

  describe('clearMarker', () => {
    it('deletes the marker file', () => {
      clearMarker();
      expect(fs.unlinkSync).toHaveBeenCalledWith(MARKER_PATH);
    });

    it('stays silent and does not throw when the marker is already gone', () => {
      vi.mocked(fs.unlinkSync).mockImplementationOnce(() => { throw Object.assign(new Error(`ENOENT: ${MARKER_PATH}`), { code: 'ENOENT' }); });
      expect(() => clearMarker()).not.toThrow();
      expect(appLog).not.toHaveBeenCalled();
      expect(telEvent).not.toHaveBeenCalled();
    });

    it.each(['EPERM', 'EBUSY', 'EACCES'])('logs one diagnostic with only the %s code and does not throw', (code) => {
      vi.mocked(fs.unlinkSync).mockImplementationOnce(() => { throw Object.assign(new Error(`${code}: ${MARKER_PATH}`), { code }); });
      expect(() => clearMarker()).not.toThrow();
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:safe-mode', 'warn', 'Could not remove the startup marker', { meta: { code } });
      expect(telEvent).not.toHaveBeenCalled();
    });

    it('logs an unrecognised or missing code as unknown, never the raw message or path', () => {
      vi.mocked(fs.unlinkSync).mockImplementationOnce(() => { throw Object.assign(new Error(`secret ${MARKER_PATH}`), { code: `E_${MARKER_PATH}` }); });
      expect(() => clearMarker()).not.toThrow();
      vi.mocked(fs.unlinkSync).mockImplementationOnce(() => { throw new Error(`secret ${MARKER_PATH}`); });
      expect(() => clearMarker()).not.toThrow();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['core:safe-mode', 'warn', 'Could not remove the startup marker', { meta: { code: 'unknown' } }],
        ['core:safe-mode', 'warn', 'Could not remove the startup marker', { meta: { code: 'unknown' } }],
      ]);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(MARKER_PATH);
    });
  });

  describe('shouldShowSafeModeDialog', () => {
    it('returns false when no marker exists', () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      expect(shouldShowSafeModeDialog()).toBe(false);
    });

    it('returns false when attempt is 1', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ timestamp: 1000, attempt: 1, lastEnabledPlugins: [] }),
      );
      expect(shouldShowSafeModeDialog()).toBe(false);
    });

    it('returns true when attempt is 2', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ timestamp: 1000, attempt: 2, lastEnabledPlugins: ['a'] }),
      );
      expect(shouldShowSafeModeDialog()).toBe(true);
    });

    it('returns true when attempt is greater than 2', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ timestamp: 1000, attempt: 5, lastEnabledPlugins: [] }),
      );
      expect(shouldShowSafeModeDialog()).toBe(true);
    });
  });

  describe('incrementAttempt', () => {
    it('calls writeMarker (alias)', () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      incrementAttempt(['plugin-a']);
      expect(fs.writeFileSync).toHaveBeenCalled();
      const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls[0][1] as string);
      expect(written.attempt).toBe(1);
    });
  });

  describe('handleSafeModeDialog', () => {
    it('returns false when no marker exists (below-threshold case)', () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      const result = handleSafeModeDialog();
      expect(result).toBe(false);
      expect(dialog.showMessageBoxSync).not.toHaveBeenCalled();
      expect(fs.unlinkSync).not.toHaveBeenCalled();
    });

    it('shows dialog and returns true when user chooses safe mode', () => {
      const marker = { timestamp: 1000, attempt: 2, lastEnabledPlugins: ['plugin-a', 'plugin-b'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      vi.mocked(dialog.showMessageBoxSync).mockReturnValue(0);

      const result = handleSafeModeDialog();

      expect(result).toBe(true);
      expect(dialog.showMessageBoxSync).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'warning',
          title: 'Clubhouse — Safe Mode',
          message: 'Clubhouse failed to start properly on the last attempt.',
          buttons: ['Start in Safe Mode', 'Try Again Normally'],
        }),
      );
      expect(fs.unlinkSync).toHaveBeenCalledWith(MARKER_PATH);
      expect(appLog).toHaveBeenNthCalledWith(
        2,
        'core:safe-mode',
        'warn',
        'User chose safe mode — disabling all plugins',
      );
    });

    it('shows dialog, returns false and clears the marker when user chooses to try again normally', () => {
      const marker = { timestamp: 1000, attempt: 2, lastEnabledPlugins: ['plugin-a'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      vi.mocked(dialog.showMessageBoxSync).mockReturnValue(1);

      const result = handleSafeModeDialog();

      expect(result).toBe(false);
      expect(dialog.showMessageBoxSync).toHaveBeenCalled();
      // A stale marker would otherwise survive into this launch (#1575).
      expect(fs.unlinkSync).toHaveBeenCalledWith(MARKER_PATH);
    });

    it('treats a dismissed dialog (cancelId) as try again normally', () => {
      const marker = { timestamp: 1000, attempt: 4, lastEnabledPlugins: ['plugin-a'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      const cancelId = 1;
      vi.mocked(dialog.showMessageBoxSync).mockReturnValue(cancelId);

      expect(handleSafeModeDialog()).toBe(false);
      expect(vi.mocked(dialog.showMessageBoxSync).mock.calls[0][0].cancelId).toBe(cancelId);
      expect(fs.unlinkSync).toHaveBeenCalledWith(MARKER_PATH);
    });

    it('logs crash loop detection with marker details', () => {
      const marker = { timestamp: 1000, attempt: 3, lastEnabledPlugins: ['plugin-a', 'plugin-b', 'plugin-c'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      vi.mocked(dialog.showMessageBoxSync).mockReturnValue(1);

      handleSafeModeDialog();

      expect(appLog).toHaveBeenCalledWith(
        'core:safe-mode',
        'warn',
        'Startup crash loop detected, prompting safe mode',
        expect.objectContaining({
          meta: { attempt: 3, lastEnabledPlugins: ['plugin-a', 'plugin-b', 'plugin-c'] },
        }),
      );
    });

    it('includes plugin list in dialog message', () => {
      const marker = { timestamp: 1000, attempt: 2, lastEnabledPlugins: ['plugin-a', 'plugin-b'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      vi.mocked(dialog.showMessageBoxSync).mockReturnValue(1);

      handleSafeModeDialog();

      const dialogCall = vi.mocked(dialog.showMessageBoxSync).mock.calls[0][0];
      expect(dialogCall.detail).toContain('plugin-a, plugin-b');
    });

    it('uses "unknown" when lastEnabledPlugins is missing', () => {
      const marker = { timestamp: 1000, attempt: 2, lastEnabledPlugins: undefined };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      vi.mocked(dialog.showMessageBoxSync).mockReturnValue(1);

      handleSafeModeDialog();

      const dialogCall = vi.mocked(dialog.showMessageBoxSync).mock.calls[0][0];
      expect(dialogCall.detail).toContain('unknown');
    });

    it('clears the marker after the dialog returns, on both choices', () => {
      const marker = { timestamp: 1000, attempt: 2, lastEnabledPlugins: ['plugin-a'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      for (const response of [0, 1]) {
        vi.clearAllMocks();
        vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
        vi.mocked(dialog.showMessageBoxSync).mockReturnValue(response);

        handleSafeModeDialog();

        expect(fs.unlinkSync).toHaveBeenCalledTimes(1);
        expect(vi.mocked(dialog.showMessageBoxSync).mock.invocationCallOrder[0])
          .toBeLessThan(vi.mocked(fs.unlinkSync).mock.invocationCallOrder[0]);
      }
    });
  });

  describe('handleSafeModeStartup', () => {
    const originalArgv = process.argv;

    beforeEach(() => {
      process.argv = [...originalArgv];
    });

    it('returns false without prompting when the marker is below threshold', () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      expect(handleSafeModeStartup()).toBe(false);
      expect(dialog.showMessageBoxSync).not.toHaveBeenCalled();
      expect(fs.unlinkSync).not.toHaveBeenCalled();
      expect(isSafeModeActive()).toBe(false);
      expect(process.env.CLUBHOUSE_SAFE_MODE).toBeUndefined();
    });

    it('does not prompt when attempt is 1', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ timestamp: 1000, attempt: 1, lastEnabledPlugins: [] }),
      );
      expect(handleSafeModeStartup()).toBe(false);
      expect(dialog.showMessageBoxSync).not.toHaveBeenCalled();
      expect(fs.unlinkSync).not.toHaveBeenCalled();
      expect(isSafeModeActive()).toBe(false);
    });

    it('stays out of safe mode and clears the marker when the user tries again normally', () => {
      const marker = { timestamp: 1000, attempt: 2, lastEnabledPlugins: ['plugin-a'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      vi.mocked(dialog.showMessageBoxSync).mockReturnValue(1);

      const result = handleSafeModeStartup();

      expect(result).toBe(false);
      expect(isSafeModeActive()).toBe(false);
      expect(process.env.CLUBHOUSE_SAFE_MODE).toBeUndefined();
      expect(fs.unlinkSync).toHaveBeenCalledWith(MARKER_PATH);
    });

    it('reads --safe-mode from process.argv by default', () => {
      process.argv = [...originalArgv, '--safe-mode'];
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });

      expect(handleSafeModeStartup()).toBe(true);
      expect(isSafeModeActive()).toBe(true);
    });

    it('skips the dialog for --safe-mode even when a crash-loop marker exists', () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ timestamp: 1000, attempt: 3, lastEnabledPlugins: ['plugin-a'] }),
      );

      expect(handleSafeModeStartup(true)).toBe(true);
      expect(dialog.showMessageBoxSync).not.toHaveBeenCalled();
      expect(fs.unlinkSync).toHaveBeenCalledWith(MARKER_PATH);
      expect(isSafeModeActive()).toBe(true);
      expect(process.env.CLUBHOUSE_SAFE_MODE).toBe('1');
    });

    it('resets the active flag on a later normal decision', () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      handleSafeModeStartup(true);
      expect(isSafeModeActive()).toBe(true);

      handleSafeModeStartup(false);
      expect(isSafeModeActive()).toBe(false);
    });

    it('activates safe mode when the CLI force flag is set', () => {
      process.argv = [...originalArgv, '--safe-mode'];
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });

      const result = handleSafeModeStartup();

      expect(result).toBe(true);
      expect(fs.unlinkSync).toHaveBeenCalledWith(MARKER_PATH);
      expect(process.env.CLUBHOUSE_SAFE_MODE).toBe('1');
      expect(isSafeModeActive()).toBe(true);
      expect(dialog.showMessageBoxSync).not.toHaveBeenCalled();
    });

    it('activates safe mode when the user chooses it from the dialog', () => {
      const marker = { timestamp: 1000, attempt: 2, lastEnabledPlugins: ['plugin-a'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      vi.mocked(dialog.showMessageBoxSync).mockReturnValue(0);

      const result = handleSafeModeStartup();

      expect(result).toBe(true);
      expect(dialog.showMessageBoxSync).toHaveBeenCalled();
      expect(fs.unlinkSync).toHaveBeenCalledWith(MARKER_PATH);
      expect(process.env.CLUBHOUSE_SAFE_MODE).toBe('1');
      // The renderer reads this flag; the marker is gone so it can't rely on it.
      expect(isSafeModeActive()).toBe(true);
    });
  });

  describe('safe-mode decision threshold (demonstrates regression test)', () => {
    it('demonstrates red test when threshold is inverted: threshold should be >= 2, not > 2', () => {
      const marker = { timestamp: 1000, attempt: 2, lastEnabledPlugins: ['a'] };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(marker));
      expect(shouldShowSafeModeDialog()).toBe(true);
    });
  });
});


describe('asynchronous local safe-mode choice', () => {
  it('never enters the synchronous dialog from the asynchronous no-loop path', async () => {
    vi.mocked(fs.readFileSync).mockReturnValueOnce(JSON.stringify({ attempt: 1 })).mockReturnValue(JSON.stringify({ attempt: 3 }));
    expect(await handleSafeModeStartupAsync(() => {}, new AbortController().signal)).toBe(false);
    expect(dialog.showMessageBox).not.toHaveBeenCalled(); expect(dialog.showMessageBoxSync).not.toHaveBeenCalled();
  });
  it.each([0, 1])('commits only the real local response %s after authority recheck', async response => {
    let finish!: (value: Electron.MessageBoxReturnValue) => void;
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ attempt: 2, lastEnabledPlugins: ['fixture-plugin'] }));
    vi.mocked(dialog.showMessageBox).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const current = vi.fn(), signal = new AbortController().signal;
    const pending = handleSafeModeStartupAsync(current, signal);
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(dialog.showMessageBoxSync).not.toHaveBeenCalled();
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ defaultId: 0, cancelId: 1, signal }));
    finish({ response, checkboxChecked: false });
    expect(await pending).toBe(response === 0);
    expect(current).toHaveBeenCalledTimes(2); expect(fs.unlinkSync).toHaveBeenCalledOnce();
  });
  it('does not clear the marker or select normal mode when cancellation closes the prompt', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ attempt: 2, lastEnabledPlugins: [] }));
    const controller = new AbortController();
    vi.mocked(dialog.showMessageBox).mockImplementationOnce(async () => { controller.abort(); return { response: 1, checkboxChecked: false }; });
    await expect(handleSafeModeStartupAsync(() => {}, controller.signal)).rejects.toThrow('startup_decision_retired');
    expect(fs.unlinkSync).not.toHaveBeenCalled();
  });
  it('leaves the marker intact when the original launch retires or the dialog fails', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ attempt: 2, lastEnabledPlugins: [] }));
    const current = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('retired launch'); });
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    await expect(handleSafeModeStartupAsync(current, new AbortController().signal)).rejects.toThrow('retired launch');
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    vi.mocked(dialog.showMessageBox).mockRejectedValueOnce(new Error('dialog unavailable'));
    await expect(handleSafeModeStartupAsync(() => {}, new AbortController().signal)).rejects.toThrow('dialog unavailable');
    expect(fs.unlinkSync).not.toHaveBeenCalled();
  });
});

describe('safe-mode telemetry', () => {
  beforeEach(() => telEvent.mockClear());

  it('reports a forced safe mode as cli_flag', () => {
    handleSafeModeStartup(true);
    expect(telEvent).toHaveBeenCalledWith('clubhouse.app.safe_mode', [
      { key: 'clubhouse.safe_mode.trigger', kind: 'enum', value: 'cli_flag' },
    ]);
  });

  it('reports the user choice after a crash loop', () => {
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ timestamp: 1, attempt: 3, lastEnabledPlugins: [] }));
    vi.mocked(dialog.showMessageBoxSync).mockReturnValue(1);
    handleSafeModeStartup(false);
    expect(telEvent).toHaveBeenCalledWith('clubhouse.app.safe_mode', [
      { key: 'clubhouse.safe_mode.trigger', kind: 'enum', value: 'user_declined' },
    ]);
  });

  it('sends nothing on a normal start', () => {
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error('ENOENT');
    });
    handleSafeModeStartup(false);
    expect(telEvent).not.toHaveBeenCalled();
  });
});
