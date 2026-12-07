import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useMcpBindingStore, initMcpBindingListener } from './mcpBindingStore';
import type { McpBindingEntry } from './mcpBindingStore';
import { useToastStore } from './toastStore';

// The setup-renderer.ts mock provides plain functions, not vi.fn(). We need to
// replace them with vi.fn() for our tests.
function installMocks() {
  const origMcp = window.clubhouse.mcpBinding;
  const mocks = {
    getBindings: vi.fn(origMcp.getBindings),
    bind: vi.fn(origMcp.bind),
    unbind: vi.fn(origMcp.unbind),
    registerWebview: vi.fn(origMcp.registerWebview),
    unregisterWebview: vi.fn(origMcp.unregisterWebview),
    onBindingsChanged: vi.fn(origMcp.onBindingsChanged),
    setDisabledTools: vi.fn(async () => {}),
  };
  (window.clubhouse as any).mcpBinding = mocks;
  return mocks;
}

describe('mcpBindingStore', () => {
  let mocks: ReturnType<typeof installMocks>;

  beforeEach(() => {
    useMcpBindingStore.setState({ bindings: [] });
    mocks = installMocks();
  });

  it('starts with empty bindings', () => {
    expect(useMcpBindingStore.getState().bindings).toEqual([]);
  });

  describe('setDisabledTools', () => {
    it('passes start on for a wire just drawn, so main turns wake on too (#3214), and nothing extra for an edit', async () => {
      await useMcpBindingStore.getState().setDisabledTools('a1', 'a2', ['clear_agent', 'compact_agent'], { start: true });
      expect(mocks.setDisabledTools).toHaveBeenLastCalledWith('a1', 'a2', ['clear_agent', 'compact_agent'], { start: true });
      await useMcpBindingStore.getState().setDisabledTools('a1', 'a2', ['send_file']);
      expect(mocks.setDisabledTools).toHaveBeenLastCalledWith('a1', 'a2', ['send_file']);
    });

    it('shows what is live for a group project member, whose turn-on may still wait for the host (#5096)', async () => {
      const member: McpBindingEntry = { agentId: 'a1', targetId: 'gp_1', targetKind: 'group-project', label: 'Release', disabledTools: ['read_topic'] };
      useMcpBindingStore.setState({ bindings: [member] });
      mocks.getBindings.mockResolvedValue([member]);
      await useMcpBindingStore.getState().setDisabledTools('a1', 'gp_1', []);
      expect(useMcpBindingStore.getState().bindings[0].disabledTools).toEqual(['read_topic']);
    });
  });

  describe('loadBindings', () => {
    it('loads bindings from IPC', async () => {
      const mockBindings: McpBindingEntry[] = [
        { agentId: 'a1', targetId: 'w1', targetKind: 'browser', label: 'Browser' },
        { agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'Agent' },
      ];
      mocks.getBindings.mockResolvedValue(mockBindings);

      await useMcpBindingStore.getState().loadBindings();
      expect(useMcpBindingStore.getState().bindings).toEqual(mockBindings);
    });

    it('handles IPC failure gracefully', async () => {
      mocks.getBindings.mockRejectedValue(new Error('IPC error'));

      await useMcpBindingStore.getState().loadBindings();
      expect(useMcpBindingStore.getState().bindings).toEqual([]);
    });

    it('handles null response', async () => {
      mocks.getBindings.mockResolvedValue(null);

      await useMcpBindingStore.getState().loadBindings();
      expect(useMcpBindingStore.getState().bindings).toEqual([]);
    });
  });

  describe('bind', () => {
    it('optimistically adds binding to store', async () => {
      mocks.bind.mockResolvedValue(undefined);

      await useMcpBindingStore.getState().bind('agent-1', {
        targetId: 'widget-1',
        targetKind: 'browser',
        label: 'My Browser',
      });

      const bindings = useMcpBindingStore.getState().bindings;
      expect(bindings).toHaveLength(1);
      expect(bindings[0].agentId).toBe('agent-1');
      expect(bindings[0].targetId).toBe('widget-1');
    });

    it('calls IPC bind', async () => {
      mocks.bind.mockResolvedValue(undefined);

      const target = { targetId: 'w1', targetKind: 'browser', label: 'B' };
      await useMcpBindingStore.getState().bind('a1', target);

      expect(mocks.bind).toHaveBeenCalledWith('a1', target);
    });
  });

  describe('unbind', () => {
    it('optimistically removes binding from store', async () => {
      useMcpBindingStore.setState({
        bindings: [
          { agentId: 'a1', targetId: 'w1', targetKind: 'browser', label: 'B1' },
          { agentId: 'a1', targetId: 'w2', targetKind: 'browser', label: 'B2' },
        ],
      });
      mocks.unbind.mockResolvedValue(undefined);

      await useMcpBindingStore.getState().unbind('a1', 'w1');

      const bindings = useMcpBindingStore.getState().bindings;
      expect(bindings).toHaveLength(1);
      expect(bindings[0].targetId).toBe('w2');
    });

    it('calls IPC unbind', async () => {
      mocks.unbind.mockResolvedValue(undefined);

      await useMcpBindingStore.getState().unbind('a1', 'w1');

      expect(mocks.unbind).toHaveBeenCalledWith('a1', 'w1');
    });

    it('tells the user when a Dispatcher link\'s removal could not be saved (#2661)', async () => {
      useToastStore.setState({ toasts: [] });
      useMcpBindingStore.setState({ bindings: [{ agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'x' }] });
      mocks.unbind.mockResolvedValue({ kept: false, removalNotSaved: true });

      await useMcpBindingStore.getState().unbind('a1', 'a2');

      expect(useMcpBindingStore.getState().bindings).toEqual([]);
      expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ type: 'error', message: expect.stringContaining('could come back') })]);
    });

    it('keeps the binding when main kept it on canvas cleanup (#2225)', async () => {
      useMcpBindingStore.setState({
        bindings: [{ agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'helper' }],
      });
      mocks.unbind.mockResolvedValue({ kept: true });

      await useMcpBindingStore.getState().unbind('a1', 'a2', 'canvas-cleanup');

      expect(mocks.unbind).toHaveBeenCalledWith('a1', 'a2', 'canvas-cleanup');
      expect(useMcpBindingStore.getState().bindings).toHaveLength(1);
    });
  });

  describe('initMcpBindingListener', () => {
    it('registers and returns unsubscribe function', () => {
      const unsub = initMcpBindingListener();
      expect(typeof unsub).toBe('function');
      unsub();
    });

    it('validates incoming bindings and filters invalid entries', () => {
      let capturedCallback: ((bindings: unknown[]) => void) | null = null;
      mocks.onBindingsChanged.mockImplementation(
        (cb: (bindings: unknown[]) => void) => {
          capturedCallback = cb;
          return () => {};
        },
      );

      initMcpBindingListener();
      expect(capturedCallback).toBeTruthy();

      const plugin: McpBindingEntry = {
        agentId: 'a1', targetId: 'plugin-1', targetKind: 'plugin', label: 'Plugin tools',
        instructions: { '*': 'Saved plugin guidance' },
      };
      // Simulate receiving mixed valid and invalid bindings
      capturedCallback!([
        { agentId: 'a1', targetId: 'w1', targetKind: 'browser', label: 'Valid' },
        { agentId: 'a1', targetId: 'w2', targetKind: 'invalid_kind', label: 'Bad Kind' },
        null,
        { agentId: 'a1' }, // Missing fields
        { agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'Also Valid' },
        plugin,
      ]);

      const bindings = useMcpBindingStore.getState().bindings;
      expect(bindings).toHaveLength(3);
      expect(bindings[0].targetKind).toBe('browser');
      expect(bindings[1].targetKind).toBe('agent');
      expect(bindings[2]).toEqual(plugin);
    });

    it('handles empty bindings array', () => {
      let capturedCallback: ((bindings: unknown[]) => void) | null = null;
      mocks.onBindingsChanged.mockImplementation(
        (cb: (bindings: unknown[]) => void) => {
          capturedCallback = cb;
          return () => {};
        },
      );

      initMcpBindingListener();
      capturedCallback!([]);

      expect(useMcpBindingStore.getState().bindings).toEqual([]);
    });

    it('handles null bindings payload', () => {
      let capturedCallback: ((bindings: unknown) => void) | null = null;
      mocks.onBindingsChanged.mockImplementation(
        (cb: (bindings: unknown) => void) => {
          capturedCallback = cb;
          return () => {};
        },
      );

      initMcpBindingListener();
      capturedCallback!(null);

      expect(useMcpBindingStore.getState().bindings).toEqual([]);
    });

    describe('onProjectNameChanged callback', () => {
      it('fires when a group-project binding has a new projectName', () => {
        let capturedCallback: ((bindings: unknown[]) => void) | null = null;
        mocks.onBindingsChanged.mockImplementation(
          (cb: (bindings: unknown[]) => void) => { capturedCallback = cb; return () => {}; },
        );

        const onProjectNameChanged = vi.fn();
        useMcpBindingStore.setState({
          bindings: [{ agentId: 'a1', targetId: 'gp1', targetKind: 'group-project', label: 'GP', projectName: 'OldName' }],
        });

        initMcpBindingListener(onProjectNameChanged);
        capturedCallback!([
          { agentId: 'a1', targetId: 'gp1', targetKind: 'group-project', label: 'GP', projectName: 'NewName' },
        ]);

        expect(onProjectNameChanged).toHaveBeenCalledWith('a1', 'gp1', 'NewName');
      });

      it('does not fire when projectName is unchanged', () => {
        let capturedCallback: ((bindings: unknown[]) => void) | null = null;
        mocks.onBindingsChanged.mockImplementation(
          (cb: (bindings: unknown[]) => void) => { capturedCallback = cb; return () => {}; },
        );

        const onProjectNameChanged = vi.fn();
        useMcpBindingStore.setState({
          bindings: [{ agentId: 'a1', targetId: 'gp1', targetKind: 'group-project', label: 'GP', projectName: 'SameName' }],
        });

        initMcpBindingListener(onProjectNameChanged);
        capturedCallback!([
          { agentId: 'a1', targetId: 'gp1', targetKind: 'group-project', label: 'GP', projectName: 'SameName' },
        ]);

        expect(onProjectNameChanged).not.toHaveBeenCalled();
      });

      it('does not fire for new bindings with no previous entry', () => {
        let capturedCallback: ((bindings: unknown[]) => void) | null = null;
        mocks.onBindingsChanged.mockImplementation(
          (cb: (bindings: unknown[]) => void) => { capturedCallback = cb; return () => {}; },
        );

        const onProjectNameChanged = vi.fn();
        useMcpBindingStore.setState({ bindings: [] });

        initMcpBindingListener(onProjectNameChanged);
        capturedCallback!([
          { agentId: 'a1', targetId: 'gp1', targetKind: 'group-project', label: 'GP', projectName: 'SomeName' },
        ]);

        expect(onProjectNameChanged).not.toHaveBeenCalled();
      });
    });

    it('accepts all valid targetKind values', () => {
      let capturedCallback: ((bindings: unknown[]) => void) | null = null;
      mocks.onBindingsChanged.mockImplementation(
        (cb: (bindings: unknown[]) => void) => {
          capturedCallback = cb;
          return () => {};
        },
      );

      initMcpBindingListener();
      capturedCallback!([
        { agentId: 'a1', targetId: 'b1', targetKind: 'browser', label: 'Browser' },
        { agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'Agent' },
        { agentId: 'a1', targetId: 't1', targetKind: 'terminal', label: 'Terminal' },
      ]);

      expect(useMcpBindingStore.getState().bindings).toHaveLength(3);
    });
  });
});
