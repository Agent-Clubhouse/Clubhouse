import { describe, it, expect, beforeEach, vi } from 'vitest';
import { attachClipboardHandlers, readClipboard, readClipboardImage, writeClipboard, pasteIntoTerminal } from './clipboard';

// --- Mocks ---

const mockReportChromeActionFailed = vi.hoisted(() => vi.fn());
vi.mock('../../chrome/telemetry', () => ({
  reportChromeActionFailed: mockReportChromeActionFailed,
}));

let mockPlatform = 'win32' as string;
const mockReadClipboardText = vi.fn<() => Promise<string>>(async () => '');
const mockReadClipboardImage = vi.fn<() => Promise<{ base64: string; mimeType: string } | null>>(async () => null);

// Override the default setup-renderer stub with a getter so tests can swap platform
// Installed per test: the renderer setup replaces the bridge before each one.
beforeEach(() => {
  mockReportChromeActionFailed.mockClear();
  Object.defineProperty(window, 'clubhouse', {
    configurable: true,
    get: () => ({
      platform: mockPlatform,
      pty: { write: vi.fn(), resize: vi.fn(), getBuffer: vi.fn(async () => ''), onData: () => vi.fn(), onExit: () => vi.fn() },
      app: { readClipboardText: mockReadClipboardText, readClipboardImage: mockReadClipboardImage },
    }),
  });
});

// navigator.clipboard is not available in jsdom — stub it
const clipboardReadText = vi.fn<() => Promise<string>>(async () => '');
const clipboardWriteText = vi.fn<(text: string) => Promise<void>>(async () => {});
const clipboardRead = vi.fn<() => Promise<ClipboardItem[]>>(async () => []);
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: { readText: clipboardReadText, writeText: clipboardWriteText, read: clipboardRead },
});

/** Create a minimal mock Terminal that captures the key handler and context menu behavior. */
function createMockTerminal(opts?: { bracketedPasteMode?: boolean; hasSelection?: boolean; selection?: string }) {
  let keyHandler: ((e: KeyboardEvent) => boolean) | null = null;

  return {
    modes: { bracketedPasteMode: opts?.bracketedPasteMode ?? false },
    hasSelection: vi.fn(() => opts?.hasSelection ?? false),
    getSelection: vi.fn(() => opts?.selection ?? ''),
    clearSelection: vi.fn(),
    attachCustomKeyEventHandler: vi.fn((handler: (e: KeyboardEvent) => boolean) => {
      keyHandler = handler;
    }),
    /** Call the registered key handler. Returns what the handler returns (false = consumed). */
    _fireKey(e: Partial<KeyboardEvent>): boolean {
      if (!keyHandler) throw new Error('No key handler attached');
      return keyHandler({ type: 'keydown', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, key: '', ...e } as KeyboardEvent);
    },
  };
}

function createContainer(): HTMLDivElement {
  return document.createElement('div');
}

// --- Helpers ---

/** Flush microtasks (await clipboard reads/writes). */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

describe('clipboard — keyboard shortcuts', () => {
  let writeToPty: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockPlatform = 'win32';
    writeToPty = vi.fn();
    clipboardReadText.mockReset().mockResolvedValue('pasted text');
    mockReadClipboardText.mockReset().mockResolvedValue('');
    clipboardWriteText.mockReset().mockResolvedValue(undefined);
  });

  // ---------- PASTE ----------

  describe('paste (Ctrl+V on Windows/Linux)', () => {
    it('intercepts Ctrl+V and writes clipboard text to PTY', async () => {
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ ctrlKey: true, key: 'v' });
      expect(consumed).toBe(false); // handler consumed the event

      await flush();
      expect(clipboardReadText).toHaveBeenCalled();
      expect(writeToPty).toHaveBeenCalledWith('pasted text');
    });

    it('intercepts Ctrl+Shift+V (Linux alternate)', async () => {
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ ctrlKey: true, shiftKey: true, key: 'v' });
      expect(consumed).toBe(false);

      await flush();
      expect(writeToPty).toHaveBeenCalledWith('pasted text');
    });

    it('wraps pasted text in bracketed paste sequences when mode is active', async () => {
      const term = createMockTerminal({ bracketedPasteMode: true });
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      term._fireKey({ ctrlKey: true, key: 'v' });
      await flush();

      expect(writeToPty).toHaveBeenCalledWith('\x1b[200~pasted text\x1b[201~');
    });

    it('does not write to PTY when clipboard is empty', async () => {
      clipboardReadText.mockResolvedValue('');
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      term._fireKey({ ctrlKey: true, key: 'v' });
      await flush();

      expect(writeToPty).not.toHaveBeenCalled();
    });

    it('does not write to PTY when clipboard read fails', async () => {
      clipboardReadText.mockRejectedValue(new Error('denied'));
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      term._fireKey({ ctrlKey: true, key: 'v' });
      await flush();

      expect(writeToPty).not.toHaveBeenCalled();
    });
  });

  describe('paste (Cmd+V on macOS)', () => {
    beforeEach(() => { mockPlatform = 'darwin'; });

    it('intercepts Cmd+V on macOS', async () => {
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ metaKey: true, key: 'v' });
      expect(consumed).toBe(false);

      await flush();
      expect(writeToPty).toHaveBeenCalledWith('pasted text');
    });

    it('does NOT intercept Ctrl+V on macOS (Ctrl+V is ^V in terminal)', () => {
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ ctrlKey: true, key: 'v' });
      expect(consumed).toBe(true); // not consumed — passes through
    });
  });

  // ---------- COPY ----------

  describe('copy (Ctrl+Shift+C on Windows/Linux)', () => {
    it('copies selection to clipboard when text is selected', async () => {
      const term = createMockTerminal({ hasSelection: true, selection: 'selected text' });
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ ctrlKey: true, shiftKey: true, key: 'c' });
      expect(consumed).toBe(false);

      await flush();
      expect(clipboardWriteText).toHaveBeenCalledWith('selected text');
      expect(term.clearSelection).toHaveBeenCalled();
    });

    it('does nothing when there is no selection', async () => {
      const term = createMockTerminal({ hasSelection: false });
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ ctrlKey: true, shiftKey: true, key: 'c' });
      expect(consumed).toBe(false); // still consumed (it's the copy shortcut)

      await flush();
      expect(clipboardWriteText).not.toHaveBeenCalled();
    });
  });

  describe('Ctrl+C (no shift) on Windows/Linux', () => {
    it('copies selection when text is selected', async () => {
      const term = createMockTerminal({ hasSelection: true, selection: 'some text' });
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ ctrlKey: true, key: 'c' });
      expect(consumed).toBe(false);

      await flush();
      expect(clipboardWriteText).toHaveBeenCalledWith('some text');
      expect(term.clearSelection).toHaveBeenCalled();
    });

    it('passes through as SIGINT when no selection', () => {
      const term = createMockTerminal({ hasSelection: false });
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ ctrlKey: true, key: 'c' });
      expect(consumed).toBe(true); // passes through to terminal
    });
  });

  describe('copy (Cmd+C on macOS)', () => {
    beforeEach(() => { mockPlatform = 'darwin'; });

    it('copies selection to clipboard', async () => {
      const term = createMockTerminal({ hasSelection: true, selection: 'mac selected' });
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ metaKey: true, key: 'c' });
      expect(consumed).toBe(false);

      await flush();
      expect(clipboardWriteText).toHaveBeenCalledWith('mac selected');
    });

    it('does NOT intercept Ctrl+C on macOS (SIGINT)', () => {
      const term = createMockTerminal({ hasSelection: true, selection: 'text' });
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ ctrlKey: true, key: 'c' });
      expect(consumed).toBe(true); // passes through
    });
  });

  // ---------- KEY REPEAT (Windows hold-key) ----------

  describe('key repeat suppression', () => {
    it('does not paste on repeated Ctrl+V keydown (Windows key-hold)', async () => {
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      // First keydown (repeat=false) — should paste
      term._fireKey({ ctrlKey: true, key: 'v', repeat: false });
      await flush();
      expect(writeToPty).toHaveBeenCalledTimes(1);

      writeToPty.mockClear();
      clipboardReadText.mockClear();

      // Repeated keydowns (repeat=true) — should NOT paste
      term._fireKey({ ctrlKey: true, key: 'v', repeat: true });
      term._fireKey({ ctrlKey: true, key: 'v', repeat: true });
      term._fireKey({ ctrlKey: true, key: 'v', repeat: true });
      await flush();
      expect(writeToPty).not.toHaveBeenCalled();
      expect(clipboardReadText).not.toHaveBeenCalled();
    });

    it('still consumes repeated Ctrl+V events (returns false)', () => {
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      const consumed = term._fireKey({ ctrlKey: true, key: 'v', repeat: true });
      expect(consumed).toBe(false); // consumed but no paste triggered
    });

    it('suppresses repeat for Ctrl+Shift+V as well', async () => {
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      term._fireKey({ ctrlKey: true, shiftKey: true, key: 'v', repeat: true });
      await flush();
      expect(writeToPty).not.toHaveBeenCalled();
    });

    it('suppresses repeat for Cmd+V on macOS', async () => {
      mockPlatform = 'darwin';
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      term._fireKey({ metaKey: true, key: 'v', repeat: true });
      await flush();
      expect(writeToPty).not.toHaveBeenCalled();
    });
  });

  // ---------- UNRELATED KEYS ----------

  describe('unrelated keys pass through', () => {
    it('lets regular keys pass through', () => {
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      expect(term._fireKey({ key: 'a' })).toBe(true);
      expect(term._fireKey({ key: 'Enter' })).toBe(true);
      expect(term._fireKey({ ctrlKey: true, key: 'l' })).toBe(true);
    });

    it('ignores keyup events', () => {
      const term = createMockTerminal();
      attachClipboardHandlers(term as any, createContainer(), writeToPty);

      // keyup for Ctrl+V should pass through
      const result = term._fireKey({ type: 'keyup' as any, ctrlKey: true, key: 'v' });
      expect(result).toBe(true);
    });
  });
});

describe('clipboard — right-click context menu', () => {
  let writeToPty: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockPlatform = 'win32';
    writeToPty = vi.fn();
    clipboardReadText.mockReset().mockResolvedValue('right-click paste');
    mockReadClipboardText.mockReset().mockResolvedValue('');
    clipboardWriteText.mockReset().mockResolvedValue(undefined);
  });

  it('pastes from clipboard on right-click when no selection', async () => {
    const term = createMockTerminal({ hasSelection: false });
    const container = createContainer();
    attachClipboardHandlers(term as any, container, writeToPty);

    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    container.dispatchEvent(event);

    await flush();
    expect(event.defaultPrevented).toBe(true);
    expect(writeToPty).toHaveBeenCalledWith('right-click paste');
  });

  it('stops propagation to prevent xterm double-paste (issue #760)', async () => {
    const term = createMockTerminal({ hasSelection: false });
    const container = createContainer();
    attachClipboardHandlers(term as any, container, writeToPty);

    // Simulate a child element (like xterm's internal element) that would
    // also handle the contextmenu event and trigger a second paste.
    const child = document.createElement('div');
    container.appendChild(child);
    const childHandler = vi.fn();
    child.addEventListener('contextmenu', childHandler);

    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    child.dispatchEvent(event);

    await flush();
    // Our capture-phase handler should have stopped propagation,
    // preventing the child's own bubble-phase handler from firing.
    expect(childHandler).not.toHaveBeenCalled();
    expect(writeToPty).toHaveBeenCalledTimes(1);
  });

  it('copies selection on right-click when text is selected', async () => {
    const term = createMockTerminal({ hasSelection: true, selection: 'right-click copy' });
    const container = createContainer();
    attachClipboardHandlers(term as any, container, writeToPty);

    container.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));

    await flush();
    expect(clipboardWriteText).toHaveBeenCalledWith('right-click copy');
    expect(term.clearSelection).toHaveBeenCalled();
    expect(writeToPty).not.toHaveBeenCalled();
  });

  it('cleanup function removes the context-menu listener', async () => {
    const term = createMockTerminal({ hasSelection: false });
    const container = createContainer();
    const cleanup = attachClipboardHandlers(term as any, container, writeToPty);

    cleanup();

    container.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await flush();

    expect(writeToPty).not.toHaveBeenCalled();
  });
});

describe('clipboard — native paste event suppression', () => {
  let writeToPty: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockPlatform = 'win32';
    writeToPty = vi.fn();
    clipboardReadText.mockReset().mockResolvedValue('pasted text');
    mockReadClipboardText.mockReset().mockResolvedValue('');
    clipboardWriteText.mockReset().mockResolvedValue(undefined);
  });

  it('suppresses native paste events on the container to prevent double-paste', () => {
    const term = createMockTerminal();
    const container = createContainer();
    attachClipboardHandlers(term as any, container, writeToPty);

    const event = new Event('paste', { bubbles: true, cancelable: true });
    container.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
  });

  it('prevents native paste from reaching child elements (xterm textarea)', () => {
    const term = createMockTerminal();
    const container = createContainer();
    attachClipboardHandlers(term as any, container, writeToPty);

    // Simulate xterm's internal textarea that would normally receive the paste
    const textarea = document.createElement('textarea');
    container.appendChild(textarea);
    const childPasteHandler = vi.fn();
    textarea.addEventListener('paste', childPasteHandler);

    const event = new Event('paste', { bubbles: true, cancelable: true });
    textarea.dispatchEvent(event);

    // Our capture-phase handler should have stopped propagation
    expect(childPasteHandler).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it('ensures only one PTY write occurs for a Ctrl+V that fires both keydown and paste', async () => {
    const term = createMockTerminal();
    const container = createContainer();
    attachClipboardHandlers(term as any, container, writeToPty);

    // Simulate the Windows/Electron sequence: keydown fires first, then paste
    term._fireKey({ ctrlKey: true, key: 'v' });
    container.dispatchEvent(new Event('paste', { bubbles: true, cancelable: true }));

    await flush();

    // Should only have one PTY write (from our keyboard handler), not two
    expect(writeToPty).toHaveBeenCalledTimes(1);
    expect(writeToPty).toHaveBeenCalledWith('pasted text');
  });

  it('cleanup function removes the paste listener', () => {
    const term = createMockTerminal();
    const container = createContainer();
    const cleanup = attachClipboardHandlers(term as any, container, writeToPty);

    cleanup();

    const event = new Event('paste', { bubbles: true, cancelable: true });
    container.dispatchEvent(event);

    // After cleanup, the paste event should NOT be suppressed
    expect(event.defaultPrevented).toBe(false);
  });

  it('suppresses paste events on macOS as well when compat is active', () => {
    mockPlatform = 'darwin';
    const term = createMockTerminal();
    const container = createContainer();
    attachClipboardHandlers(term as any, container, writeToPty);

    const event = new Event('paste', { bubbles: true, cancelable: true });
    container.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
  });
});

// ─── Exported utility functions ──────────────────────────────────────────────

describe('readClipboardImage', () => {
  beforeEach(() => {
    mockReadClipboardImage.mockReset().mockResolvedValue(null);
    clipboardRead.mockReset();
  });

  it('uses Electron native API as primary path', async () => {
    mockReadClipboardImage.mockResolvedValue({ base64: 'abc123', mimeType: 'image/png' });

    const result = await readClipboardImage();
    expect(result).toEqual({ base64: 'abc123', mimeType: 'image/png' });
    expect(mockReadClipboardImage).toHaveBeenCalledTimes(1);
    // Web API should NOT be called when native succeeds
    expect(clipboardRead).not.toHaveBeenCalled();
  });

  it('falls back to web Clipboard API when native returns null', async () => {
    mockReadClipboardImage.mockResolvedValue(null);
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47]);
    const blob = new Blob([pngBytes], { type: 'image/png' });
    const item = { types: ['image/png'], getType: vi.fn(async () => blob) } as unknown as ClipboardItem;
    clipboardRead.mockResolvedValue([item]);

    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result!.mimeType).toBe('image/png');
    expect(result!.base64).toBeTruthy();
  });

  it('falls back to web Clipboard API when native throws', async () => {
    mockReadClipboardImage.mockRejectedValue(new Error('IPC unavailable'));
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47]);
    const blob = new Blob([pngBytes], { type: 'image/png' });
    const item = { types: ['image/png'], getType: vi.fn(async () => blob) } as unknown as ClipboardItem;
    clipboardRead.mockResolvedValue([item]);

    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result!.mimeType).toBe('image/png');
  });

  it('returns null when no image types found in web API fallback', async () => {
    mockReadClipboardImage.mockResolvedValue(null);
    const item = { types: ['text/plain'], getType: vi.fn() } as unknown as ClipboardItem;
    clipboardRead.mockResolvedValue([item]);

    const result = await readClipboardImage();
    expect(result).toBeNull();
  });

  it('returns null when both native and web API fail', async () => {
    mockReadClipboardImage.mockRejectedValue(new Error('IPC unavailable'));
    clipboardRead.mockRejectedValue(new Error('denied'));
    const result = await readClipboardImage();
    expect(result).toBeNull();
    expect(mockReportChromeActionFailed).not.toHaveBeenCalled();
  });

  it('returns null when clipboard is empty', async () => {
    mockReadClipboardImage.mockResolvedValue(null);
    clipboardRead.mockResolvedValue([]);
    const result = await readClipboardImage();
    expect(result).toBeNull();
  });
});

describe('readClipboard', () => {
  beforeEach(() => {
    clipboardReadText.mockReset();
    mockReadClipboardText.mockReset().mockResolvedValue('');
  });

  it('returns clipboard text on success', async () => {
    clipboardReadText.mockResolvedValue('hello');
    expect(await readClipboard()).toBe('hello');
    expect(mockReadClipboardText).not.toHaveBeenCalled();
  });

  it('falls back to Electron native text when browser clipboard is empty', async () => {
    const largeTextEditPlaintext = 'TextEdit plaintext block\n'.repeat(10_000);
    clipboardReadText.mockResolvedValue('');
    mockReadClipboardText.mockResolvedValue(largeTextEditPlaintext);

    expect(await readClipboard()).toBe(largeTextEditPlaintext);
    expect(mockReadClipboardText).toHaveBeenCalledTimes(1);
  });

  it('falls back to Electron native text when browser clipboard read fails', async () => {
    clipboardReadText.mockRejectedValue(new Error('denied'));
    mockReadClipboardText.mockResolvedValue('native text');

    expect(await readClipboard()).toBe('native text');
  });

  it('returns empty string when both browser and native reads fail', async () => {
    clipboardReadText.mockRejectedValue(new Error('denied'));
    mockReadClipboardText.mockRejectedValue(new Error('pasteboard unavailable'));
    expect(await readClipboard()).toBe('');
    expect(mockReportChromeActionFailed).toHaveBeenCalledWith('terminal_clipboard_read', expect.any(Error));
  });
});

describe('writeClipboard', () => {
  beforeEach(() => {
    clipboardWriteText.mockReset();
  });

  it('writes text to clipboard', async () => {
    await writeClipboard('test');
    expect(clipboardWriteText).toHaveBeenCalledWith('test');
  });

  it('silently ignores write failures', async () => {
    clipboardWriteText.mockRejectedValue(new Error('denied'));
    await expect(writeClipboard('test')).resolves.toBeUndefined();
    expect(mockReportChromeActionFailed).toHaveBeenCalledWith('terminal_clipboard_write', expect.any(Error));
  });
});

describe('pasteIntoTerminal', () => {
  beforeEach(() => {
    clipboardReadText.mockReset().mockResolvedValue('paste me');
    mockReadClipboardText.mockReset().mockResolvedValue('');
  });

  it('reads clipboard and calls writeToPty', async () => {
    const term = createMockTerminal();
    const writeToPty = vi.fn();
    await pasteIntoTerminal(term as any, writeToPty);
    expect(writeToPty).toHaveBeenCalledWith('paste me');
  });

  it('wraps in bracketed paste when mode is active', async () => {
    const term = createMockTerminal({ bracketedPasteMode: true });
    const writeToPty = vi.fn();
    await pasteIntoTerminal(term as any, writeToPty);
    expect(writeToPty).toHaveBeenCalledWith('\x1b[200~paste me\x1b[201~');
  });

  it('does not call writeToPty when clipboard is empty', async () => {
    clipboardReadText.mockResolvedValue('');
    mockReadClipboardText.mockResolvedValue('');
    const term = createMockTerminal();
    const writeToPty = vi.fn();
    await pasteIntoTerminal(term as any, writeToPty);
    expect(writeToPty).not.toHaveBeenCalled();
  });

  it('calls onImagePaste when clipboard has image but no text', async () => {
    clipboardReadText.mockResolvedValue('');
    mockReadClipboardText.mockResolvedValue('');
    // Mock the native Electron clipboard to return an image
    mockReadClipboardImage.mockResolvedValue({ base64: 'abc123', mimeType: 'image/png' });

    const term = createMockTerminal();
    const writeToPty = vi.fn();
    const onImagePaste = vi.fn();
    await pasteIntoTerminal(term as any, writeToPty, onImagePaste);

    expect(writeToPty).not.toHaveBeenCalled();
    expect(onImagePaste).toHaveBeenCalledTimes(1);
    expect(onImagePaste.mock.calls[0][0].mimeType).toBe('image/png');
    expect(onImagePaste.mock.calls[0][0].base64).toBe('abc123');
  });

  it('does not call onImagePaste when text is available', async () => {
    clipboardReadText.mockResolvedValue('some text');
    const term = createMockTerminal();
    const writeToPty = vi.fn();
    const onImagePaste = vi.fn();
    await pasteIntoTerminal(term as any, writeToPty, onImagePaste);

    expect(writeToPty).toHaveBeenCalledWith('some text');
    expect(onImagePaste).not.toHaveBeenCalled();
  });
});
