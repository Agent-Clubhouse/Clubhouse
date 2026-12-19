import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockSerialize = vi.fn().mockReturnValue('');
const mockTerminalDispose = vi.fn();
const mockSerializerDispose = vi.fn();
const mockWrite = vi.fn();
const mockResize = vi.fn();
const mockLoadAddon = vi.fn();
const mockTerminalCtor = vi.fn();
const mockDetectWindowsPty = vi.fn();

vi.mock('@xterm/headless', () => {
  return {
    Terminal: class MockTerminal {
      constructor(opts: unknown) { mockTerminalCtor(opts); }
      write = mockWrite;
      resize = mockResize;
      loadAddon = mockLoadAddon;
      dispose = mockTerminalDispose;
    },
  };
});

vi.mock('@xterm/addon-serialize', () => {
  return {
    SerializeAddon: class MockSerializeAddon {
      serialize = mockSerialize;
      dispose = mockSerializerDispose;
    },
  };
});

vi.mock('../util/windows-pty', () => ({
  detectWindowsPty: () => mockDetectWindowsPty(),
}));

import { ensure, feedData, resize, serialize, dispose, disposeAll } from './pty-headless-terminal';

describe('pty-headless-terminal', () => {
  beforeEach(() => {
    mockSerialize.mockClear().mockReturnValue('');
    mockTerminalDispose.mockClear();
    mockSerializerDispose.mockClear();
    mockWrite.mockClear();
    mockResize.mockClear();
    mockLoadAddon.mockClear();
    mockTerminalCtor.mockClear();
    mockDetectWindowsPty.mockReset();
    // Clean up any sessions from previous tests
    disposeAll();
  });

  describe('feedData', () => {
    it('creates a headless terminal on first data feed', () => {
      feedData('agent-1', 'hello');
      expect(mockLoadAddon).toHaveBeenCalled();
      expect(mockWrite).toHaveBeenCalledWith('hello');
    });

    it('tells the mirror the Windows pty backend so it resizes like the live xterm', () => {
      ensure('agent-1', { windowsPty: { backend: 'conpty', buildNumber: 22631 } });
      feedData('agent-1', 'hello');
      expect(mockTerminalCtor.mock.calls[0][0]).toMatchObject({ windowsPty: { backend: 'conpty', buildNumber: 22631 } });
    });

    it("does not give a mirror this machine's backend unless asked (remote caches, #2352)", () => {
      mockDetectWindowsPty.mockReturnValue({ backend: 'conpty', buildNumber: 22631 });
      feedData('agent-1', 'hello');
      expect(mockTerminalCtor.mock.calls[0][0]).not.toHaveProperty('windowsPty');
    });

    it('reuses existing terminal on subsequent feeds', () => {
      feedData('agent-1', 'a');
      feedData('agent-1', 'b');
      // loadAddon called only once (on creation)
      expect(mockLoadAddon).toHaveBeenCalledTimes(1);
      expect(mockWrite).toHaveBeenCalledTimes(2);
    });
  });

  describe('resize', () => {
    it('resizes existing terminal once what was written before it is parsed (#2381)', () => {
      feedData('agent-r', 'data');
      resize('agent-r', 100, 50);
      expect(mockResize).not.toHaveBeenCalled();
      const [data, parsed] = mockWrite.mock.calls.at(-1)!;
      expect(data).toBe('');
      parsed();
      expect(mockResize).toHaveBeenCalledWith(100, 50);
    });

    it('does nothing for unknown agent', () => {
      resize('unknown', 100, 50);
      expect(mockResize).not.toHaveBeenCalled();
    });
  });

  describe('serialize', () => {
    it('returns serialized content for existing terminal', () => {
      feedData('agent-s', 'data');
      mockSerialize.mockReturnValue('serialized content');
      const result = serialize('agent-s');
      expect(result).toBe('serialized content');
    });

    it('returns empty string for unknown agent', () => {
      expect(serialize('unknown')).toBe('');
    });
  });

  describe('dispose', () => {
    it('disposes terminal and serializer and removes session', () => {
      feedData('agent-d', 'data');
      dispose('agent-d');
      expect(mockTerminalDispose).toHaveBeenCalled();
      expect(mockSerializerDispose).toHaveBeenCalled();
      // After dispose, serialize should return empty
      expect(serialize('agent-d')).toBe('');
    });

    it('does nothing for unknown agent', () => {
      dispose('unknown');
      expect(mockTerminalDispose).not.toHaveBeenCalled();
    });
  });
});
