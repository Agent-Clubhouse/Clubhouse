import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { AgentPaneToolbar } from './AgentPaneToolbar';
import * as ToolbarMod from './AgentPaneToolbar';
import { ChatHeader, chatActivity, chatUsage } from '../chat/ChatHeader';
import { useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { DISPATCHER_OFF } from '../../../../shared/dispatcher-types';
import { createChatViewState } from '../../../stores/chatStore';
import type { Agent } from '../../../../shared/types';

const agent = { id: 'a1', name: 'gallant-swift', status: 'running', kind: 'durable', projectId: 'p1', color: 'indigo', orchestrator: 'claude-code' } as Agent;

/** Drives useNarrow's ResizeObserver from the test. */
function installResizeObserver() {
  let cb: ResizeObserverCallback | null = null;
  const Orig = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(c: ResizeObserverCallback) { cb = c; }
    observe() {}
    disconnect() {}
    unobserve() {}
  } as unknown as typeof ResizeObserver;
  return {
    resize: (width: number) => act(() => cb?.([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver)),
    restore: () => { globalThis.ResizeObserver = Orig; },
  };
}

describe('AgentPaneToolbar', () => {
  it('names the remote computer and keeps a visible fallback when its name is unavailable', () => {
    useAnnexClientStore.setState({ satellites: [{ id: 'sat-1', alias: 'Studio' }] as never });
    const remote = { ...agent, id: 'remote||sat-1||a1' };
    const view = render(<AgentPaneToolbar agent={remote} dot="error" />);
    expect(screen.getByTestId('pane-computer')).toHaveTextContent('On Studio');
    expect(screen.getByTestId('pane-status')).toHaveTextContent('Error');
    act(() => useAnnexClientStore.setState({ satellites: [] }));
    expect(screen.getByTestId('pane-computer')).toHaveTextContent('On another computer');
    view.rerender(<AgentPaneToolbar agent={agent} dot="idle" />);
    expect(screen.queryByTestId('pane-computer')).not.toBeInTheDocument();
  });

  let ro: ReturnType<typeof installResizeObserver> | null = null;
  afterEach(() => { ro?.restore(); ro = null; });

  it('is one 32px bar with status, activity, model, the details toggle and the switch, without the agent name', () => {
    render(
      <AgentPaneToolbar
        agent={agent}
        dot="working"
        activity="3:12 · Edit AgentRow.tsx"
        model="opus"
        runtime={{ value: 'chat', onChange: vi.fn() }}
        detailsToggle={<button type="button" data-testid="details-slot">Details</button>}
      />,
    );
    const bar = screen.getByTestId('agent-pane-toolbar');
    expect(bar.className).toContain('h-8');
    expect(bar).not.toHaveTextContent('gallant-swift');
    expect(screen.getByTestId('pane-status')).toHaveTextContent('Working');
    expect(screen.getByTestId('pane-activity')).toHaveTextContent('3:12 · Edit AgentRow.tsx');
    expect(screen.getByTestId('pane-model')).toHaveTextContent('opus');
    expect(screen.getByTestId('pane-orchestrator')).toHaveTextContent('C');
    expect(screen.getByTestId('details-slot')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'true');
  });

  it('folds the switch and the model into icons below 640px', () => {
    ro = installResizeObserver();
    render(
      <AgentPaneToolbar agent={agent} dot="idle" model="opus" runtime={{ value: 'terminal', onChange: vi.fn() }} />,
    );
    ro.resize(400);
    expect(screen.getByTestId('agent-pane-toolbar')).toHaveAttribute('data-narrow', 'true');
    expect(screen.getByTestId('agent-pane-toolbar')).toHaveClass('gap-1', 'px-1.5');
    expect(screen.getByRole('radio', { name: 'Terminal' })).toHaveTextContent('');
    expect(screen.queryByTestId('pane-model')).not.toBeInTheDocument();
    expect(screen.getByTestId('pane-orchestrator').getAttribute('aria-label')).toContain('Model opus');
    ro.resize(800);
    expect(screen.getByTestId('pane-model')).toHaveTextContent('opus');
  });

  it('lets long model names yield to the actions while keeping the full name in the provider tooltip', () => {
    const model = 'some-provider/' + 'long-model-name-'.repeat(8);
    render(<AgentPaneToolbar agent={agent} dot="working" activity={'Reading file '.repeat(20)} model={model} showMenu runtime={{ value: 'chat', onChange: vi.fn() }} />);
    const label = screen.getByTestId('pane-model');
    expect(label).toHaveClass('truncate');
    expect(label.parentElement).toHaveClass('min-w-3.5');
    expect(label.parentElement).not.toHaveClass('flex-shrink-0');
    const actions = screen.getByTestId('pane-menu-button').parentElement!;
    expect(actions).toHaveClass('flex-shrink-0');
    expect(actions).toContainElement(screen.getByTestId('runtime-switch'));
    expect(actions).not.toContainElement(label);
    fireEvent.focus(screen.getByTestId('pane-orchestrator'));
    const tooltip = screen.getByRole('tooltip');
    expect(within(tooltip).getByText(`Model ${model}`).parentElement).toHaveClass('wrap-anywhere');
  });

  it('tabs through the runtime once and uses arrows to focus and select the other view', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const review = { active: false, onOpen: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<AgentPaneToolbar agent={agent} dot="idle" runtime={{ value: 'chat', onChange }} review={review} />);
    const chat = screen.getByRole('radio', { name: 'Chat' });
    chat.focus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Changes' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(chat).toHaveFocus();
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}');
    expect(onChange).not.toHaveBeenCalled();
    await user.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenCalledWith('terminal');
    expect(screen.getByRole('radio', { name: 'Terminal' })).toHaveFocus();
    rerender(<AgentPaneToolbar agent={agent} dot="idle" runtime={{ value: 'terminal', onChange }} review={{ ...review, active: true }} />);
    await user.keyboard('{ArrowDown}');
    expect(chat).toHaveFocus();
    expect(review.onClose).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenLastCalledWith('chat');
  });

  it('keeps the toolbar glyph focusable with a provider tooltip', () => {
    render(<AgentPaneToolbar agent={agent} dot="idle" model="opus" />);
    const glyph = screen.getByTestId('pane-orchestrator');
    expect(glyph).toHaveAttribute('tabindex', '0');
    expect(glyph).toHaveClass('bg-surface-0');
    fireEvent.focus(glyph);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Claude Code');
  });

  it('offers the agent menu only where asked', () => {
    const { rerender } = render(<AgentPaneToolbar agent={agent} dot="idle" />);
    expect(screen.queryByTestId('pane-menu-button')).not.toBeInTheDocument();
    rerender(<AgentPaneToolbar agent={agent} dot="idle" showMenu />);
    fireEvent.click(screen.getByTestId('pane-menu-button'));
    expect(screen.getByTestId('agent-context-menu')).toBeInTheDocument();
  });

  it('offers Changes as its own pressed button beside the Chat and CLI switch', () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const onChange = vi.fn();
    const { rerender } = render(<AgentPaneToolbar agent={agent} dot="idle" runtime={{ value: 'chat', onChange }} review={{ active: false, count: 6, onOpen, onClose }} />);
    const group = screen.getByRole('radiogroup', { name: 'View' });
    expect(within(group).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Chat', 'Terminal']);
    expect(group).not.toContainElement(screen.getByTestId('view-changes'));
    const changes = screen.getByRole('button', { name: /Changes/ });
    expect(changes).toBe(screen.getByTestId('view-changes'));
    expect(changes).toHaveTextContent('Changes6');
    expect(changes).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(changes);
    expect(onOpen).toHaveBeenCalledTimes(1);
    rerender(<AgentPaneToolbar agent={agent} dot="idle" runtime={{ value: 'chat', onChange }} review={{ active: true, count: 6, onOpen, onClose }} />);
    expect(screen.getByTestId('view-changes')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'false');
    // Pressing it again returns to the last view without opening anything.
    fireEvent.click(screen.getByTestId('view-changes'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);
    // Back to the current runtime closes the review; the other runtime also switches.
    fireEvent.click(screen.getByRole('radio', { name: 'Chat' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: 'Terminal' }));
    expect(onChange).toHaveBeenCalledWith('terminal');
  });

  it('keeps Changes as an icon button below 640px', () => {
    ro = installResizeObserver();
    render(<AgentPaneToolbar agent={agent} dot="idle" runtime={{ value: 'chat', onChange: vi.fn() }} review={{ active: true, count: 6, onOpen: vi.fn(), onClose: vi.fn() }} />);
    ro.resize(400);
    const changes = screen.getByRole('button', { name: 'Changes' });
    expect(changes).toHaveTextContent('');
    expect(changes).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows CLI and Changes for an agent that can\'t switch runtimes', () => {
    render(<AgentPaneToolbar agent={agent} dot="idle" runtime={{ value: 'terminal' }} review={{ active: false, onOpen: vi.fn(), onClose: vi.fn() }} />);
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['Terminal']);
    expect(screen.getByTestId('view-changes')).toHaveTextContent('Changes');
  });

  it('shows a focusable meter: blue context, amber limit, red when one runs out', () => {
    const lines = ['Context 34%: 68k of 200k tokens', '5-hour limit: 40%, resets Fri 3:00 PM'];
    const { rerender } = render(<AgentPaneToolbar agent={agent} dot="working" usage={{ fillPct: 34, text: '34%', label: 'Context 34%', tone: 'normal', lines }} />);
    const meter = screen.getByTestId('pane-usage');
    expect(meter).toHaveTextContent('34%');
    expect(meter).toHaveAttribute('tabindex', '0');
    // The label isn't repeated: the context line is dropped from the list.
    expect(meter.getAttribute('aria-label')).toBe(`Context 34%, ${lines[1]}`);
    expect(meter).not.toHaveAttribute('data-hot');
    expect(screen.getByTestId('pane-usage-fill').getAttribute('class')).toContain('stroke-ctp-info');
    rerender(<AgentPaneToolbar agent={agent} dot="working" usage={{ fillPct: 71, text: '71% wk', label: 'Weekly limit 71%', tone: 'warn', lines }} />);
    expect(screen.getByTestId('pane-usage')).toHaveTextContent('71% wk');
    expect(screen.getByTestId('pane-usage').className).toContain('text-ctp-warning');
    expect(screen.getByTestId('pane-usage-fill').getAttribute('class')).toContain('stroke-ctp-warning');
    rerender(<AgentPaneToolbar agent={agent} dot="working" usage={{ fillPct: 92, text: '92%', label: 'Context 92%', tone: 'hot', lines: [] }} />);
    expect(screen.getByTestId('pane-usage')).toHaveAttribute('data-hot', 'true');
    expect(screen.getByTestId('pane-usage').className).toContain('text-ctp-error');
    rerender(<AgentPaneToolbar agent={agent} dot="working" usage={{ fillPct: null, text: null, label: 'Usage limits', tone: 'normal', lines: [] }} />);
    expect(screen.queryByTestId('pane-usage-fill')).toBeNull();
  });
});

describe('chatActivity', () => {
  const base = createChatViewState('a1');
  it('shows elapsed time and the running tool', () => {
    const state = {
      ...base, state: 'running' as const, turnStartedAt: 0,
      items: [{ id: 't', sessionId: 's', seq: 1, ts: 0, kind: 'tool_call' as const, toolCallId: 't', toolKind: 'edit' as const, title: 'Edit AgentRow.tsx', status: 'in_progress' as const, content: [] }],
    };
    expect(chatActivity(state, 192_000)).toBe('3:12 · Edit AgentRow.tsx');
  });
  it('says when the context is compacting, in a turn or idle', () => {
    const row = { id: 'n', sessionId: 's', seq: 1, ts: 0, kind: 'notice' as const, level: 'info' as const, code: 'compaction_in_progress', message: 'Compacting context…', running: true };
    expect(chatActivity({ ...base, state: 'running', turnStartedAt: 0, items: [row], compactionItemId: 'n' }, 85_000)).toBe('1:25 · Compacting context');
    expect(chatActivity({ ...base, state: 'idle', items: [row], compactionItemId: 'n' }, 0)).toBe('Compacting context');
  });
  describe('chatUsage', () => {
    const caps = { usage: 'tokens', limits: true } as never;
    const at = (context: { used: number; size: number } | null, limits: unknown[]) =>
      chatUsage({ ...base, capabilities: caps, usage: { ...base.usage, context, limits } as never });

    it('shows context, red at 90%', () => {
      expect(at({ used: 42, size: 100 }, [{ window: 'week', utilization: 0.5 }])).toMatchObject({ fillPct: 42, text: '42%', tone: 'normal' });
      expect(at({ used: 95, size: 100 }, [])).toMatchObject({ fillPct: 95, tone: 'hot' });
    });

    it('fills from the most-used limit when there is no context', () => {
      const u = at(null, [{ window: '5h', utilization: 0.2 }, { window: 'week', utilization: 0.55 }]);
      expect(u).toMatchObject({ fillPct: 55, text: '55% wk', label: 'Weekly limit 55%', tone: 'normal' });
    });

    it('keeps showing context when a limit is at warning, tinted amber, with the limit in the tooltip', () => {
      const u = at({ used: 10, size: 100 }, [{ window: '5h', utilization: 0.3 }, { window: 'week', utilization: 0.71, status: 'warning', resetsAt: Date.parse('2026-10-21T09:00:00Z') }]);
      expect(u).toMatchObject({ fillPct: 10, text: '10%', tone: 'warn' });
      expect(u?.lines[0]).toBe('Context 10%: 10 of 100 tokens');
      expect(u?.lines[1]).toBe('5-hour limit: 30%');
      expect(u?.lines[2]).toMatch(/^Weekly limit: 71%, resets /);
      // 80% used counts as a warning when the provider reports only a fraction (Codex).
      expect(at({ used: 10, size: 100 }, [{ window: '5h', utilization: 0.85 }])).toMatchObject({ text: '10%', tone: 'warn' });
      // With no context to show, the warning limit takes the ring.
      expect(at(null, [{ window: 'week', utilization: 0.71, status: 'warning' }])).toMatchObject({ fillPct: 71, text: '71% wk', tone: 'warn' });
    });

    it('turns red when a limit is reached, and names a status-only limit', () => {
      const u = at({ used: 10, size: 100 }, [{ window: '5h', status: 'exceeded', resetsAt: Date.parse('2026-10-17T15:00:00Z') }]);
      expect(u).toMatchObject({ fillPct: 10, text: 'limit reached 5h', tone: 'hot' });
      expect(u?.lines[1]).toMatch(/^5-hour limit: limit reached, resets /);
      expect(at(null, [{ window: 'week_opus', status: 'ok' }])).toMatchObject({ fillPct: null, text: null, tone: 'normal' });
      expect(at(null, [{ window: 'week:Fable', utilization: 0.4 }])).toMatchObject({ text: '40% wk Fable', label: 'Weekly Fable limit 40%' });
      expect(chatUsage({ ...base, capabilities: { usage: 'none' } as never })).toBeNull();
    });

    it('keeps plan quota reachable when context is unsupported and renders context as unknown (#4705)', () => {
      const agyCaps = { usage: 'none', limits: true } as never;
      const limits = [
        { window: 'week', utilization: 0.04, resetsAt: Date.parse('2026-12-12T19:33:14Z') },
        { window: '5h', utilization: 0.02, resetsAt: Date.parse('2026-12-06T00:33:14Z') },
      ];
      const u = chatUsage({ ...base, capabilities: agyCaps, usage: { ...base.usage, context: null, limits } });
      expect(u).toMatchObject({ fillPct: 4, text: '4% wk', label: 'Weekly limit 4%', tone: 'normal' });
      expect(u?.lines[0]).toBe('Context: unknown');
      expect(u?.lines[1]).toMatch(/^Weekly limit: 4%, resets /);
      expect(u?.lines[2]).toMatch(/^5-hour limit: 2%, resets /);

      // Even at 0% quota used, the wheel stays reachable and context stays unknown (never 0%).
      const zero = chatUsage({ ...base, capabilities: agyCaps, usage: { ...base.usage, context: null, limits: [{ window: 'week', utilization: 0 }] } });
      expect(zero).toMatchObject({ fillPct: 0, text: '0% wk', label: 'Weekly limit 0%', tone: 'normal' });
      expect(zero?.lines[0]).toBe('Context: unknown');
      expect(zero?.lines[1]).toBe('Weekly limit: 0%');

      const agyAgent = { ...agent, orchestrator: 'antigravity-cli' } as Agent;
      render(<ChatHeader agent={agyAgent} state={{ ...base, provider: 'antigravity-cli', capabilities: agyCaps, usage: { ...base.usage, context: null, limits } }} />);
      const meter = screen.getByTestId('pane-usage');
      expect(meter).toHaveTextContent('4% wk');
      expect(meter.getAttribute('aria-label')).toContain('Context: unknown');
      expect(meter.getAttribute('aria-label')).toContain('Weekly limit: 4%');
      expect(meter.getAttribute('aria-label')).toContain('5-hour limit: 2%');
    });

    it('scopes Antigravity quota wheel and tooltip to the active model pool (#5906)', () => {
      const agyCaps = { usage: 'none', limits: true } as never;
      const mixedPools = [
        { window: 'week:Gemini Models', utilization: 0.56, resetsAt: Date.parse('2026-12-12T19:33:14Z') },
        { window: 'Gemini Models 5h', utilization: 0.2, resetsAt: Date.parse('2026-12-06T00:33:14Z') },
        { window: 'week:Claude and GPT models', utilization: 1, status: 'exceeded' as const, resetsAt: Date.parse('2026-12-12T19:33:14Z') },
        { window: 'Claude and GPT models 5h', utilization: 1, status: 'exceeded' as const, resetsAt: Date.parse('2026-12-06T00:33:14Z') },
      ];

      // Gemini Neon agent sees Gemini Models (56%, normal), NOT Claude/GPT 100% hot.
      for (const model of ['gemini-4-neon-high', 'gemini-3-pro']) {
        const u = chatUsage({ ...base, provider: 'antigravity-cli', model, capabilities: agyCaps, usage: { ...base.usage, context: null, limits: mixedPools } });
        expect(u).toMatchObject({ fillPct: 56, text: '56% wk Gemini Models', label: 'Weekly Gemini Models limit 56%', tone: 'normal' });
        expect(u?.lines.join('\n')).toContain('Weekly Gemini Models limit: 56%');
        expect(u?.lines.join('\n')).not.toContain('Claude and GPT models');
      }

      // Context fill is preserved when an unrelated pool is exhausted.
      const withContext = chatUsage({
        ...base,
        provider: 'antigravity-cli',
        model: 'gemini-4-neon-high',
        capabilities: caps,
        usage: { ...base.usage, context: { used: 42, size: 100 }, limits: mixedPools },
      });
      expect(withContext).toMatchObject({ fillPct: 42, text: '42%', tone: 'normal' });

      // Claude/GPT agent on Antigravity sees the exhausted Claude and GPT models pool as 100% hot.
      for (const model of ['claude-sonnet-4-6', 'gpt-5']) {
        const u = chatUsage({ ...base, provider: 'antigravity-cli', model, capabilities: agyCaps, usage: { ...base.usage, context: null, limits: mixedPools } });
        expect(u).toMatchObject({ fillPct: 100, tone: 'hot' });
        expect(u?.lines.join('\n')).toContain('Claude and GPT models');
        expect(u?.lines.join('\n')).not.toContain('Gemini Models');
      }

      // Gemini Models at warn (85%) or hot (100%) while Claude/GPT is healthy (10%) reflects Gemini Models.
      const geminiWarn = [
        { window: 'week:Gemini Models', utilization: 0.85 },
        { window: 'week:Claude and GPT models', utilization: 0.1 },
      ];
      expect(chatUsage({ ...base, provider: 'antigravity-cli', model: 'gemini-4-neon-high', capabilities: agyCaps, usage: { ...base.usage, context: null, limits: geminiWarn } }))
        .toMatchObject({ fillPct: 85, text: '85% wk Gemini Models', tone: 'warn' });

      const geminiHot = [
        { window: 'week:Gemini Models', utilization: 1, status: 'exceeded' as const },
        { window: 'week:Claude and GPT models', utilization: 0.1 },
      ];
      expect(chatUsage({ ...base, provider: 'antigravity-cli', model: 'gemini-4-neon-high', capabilities: agyCaps, usage: { ...base.usage, context: null, limits: geminiHot } }))
        .toMatchObject({ fillPct: 100, text: '100% wk Gemini Models', tone: 'hot' });

      // Unknown model falls back gracefully to evaluating all limits.
      const unknownModel = chatUsage({ ...base, provider: 'antigravity-cli', model: 'mystery-model', capabilities: agyCaps, usage: { ...base.usage, context: null, limits: mixedPools } });
      expect(unknownModel).toMatchObject({ fillPct: 100, tone: 'hot' });
      expect(unknownModel?.lines.join('\n')).toContain('Gemini Models');
      expect(unknownModel?.lines.join('\n')).toContain('Claude and GPT models');

      // ChatHeader falls back to agent.model when state.model is not yet populated.
      const agyAgent = { ...agent, orchestrator: 'antigravity-cli', model: 'gemini-4-neon-high' } as Agent;
      render(<ChatHeader agent={agyAgent} state={{ ...base, provider: 'antigravity-cli', model: null, capabilities: agyCaps, usage: { ...base.usage, context: null, limits: mixedPools } }} />);
      const meter = screen.getByTestId('pane-usage');
      expect(meter).toHaveTextContent('56% wk Gemini Models');
      expect(meter.getAttribute('data-tone')).toBe('normal');
      expect(meter.getAttribute('data-hot')).toBeNull();
    });

    it('excludes unrelated Claude model-specific windows when running Sonnet (#5906)', () => {
      const claudeLimits = [
        { window: '5h', utilization: 0.2 },
        { window: 'week', utilization: 0.4 },
        { window: 'week_opus', utilization: 1, status: 'exceeded' as const },
        { window: 'week_sonnet', utilization: 0.3 },
      ];
      const sonnet = chatUsage({
        ...base,
        provider: 'claude-code',
        model: 'claude-sonnet-4-6',
        capabilities: caps,
        usage: { ...base.usage, context: { used: 25, size: 100 }, limits: claudeLimits },
      });
      expect(sonnet).toMatchObject({ fillPct: 25, text: '25%', tone: 'normal' });
      expect(sonnet?.lines.join('\n')).toContain('Weekly Sonnet limit: 30%');
      expect(sonnet?.lines.join('\n')).not.toContain('Weekly Opus limit');

      // Opus agent still sees week_opus at 100% hot.
      const opus = chatUsage({
        ...base,
        provider: 'claude-code',
        model: 'claude-opus-4-6',
        capabilities: caps,
        usage: { ...base.usage, context: { used: 25, size: 100 }, limits: claudeLimits },
      });
      expect(opus).toMatchObject({ fillPct: 100, text: '100% wk Opus', tone: 'hot' });
    });
  });

  it('says what a waiting agent needs', () => {
    expect(chatActivity({ ...base, state: 'waiting_input' }, 0)).toBe('Has a question');
    expect(chatActivity({ ...base, state: 'idle' }, 0)).toBe('');
  });
});

describe('the Dispatcher\'s pane header (#3220)', () => {
  afterEach(() => useDispatcherStore.setState({ state: null }));

  function dotOf(): string | null {
    return document.querySelector('[data-dot]')?.getAttribute('data-dot') ?? null;
  }

  it('shows Working while a request is under way, though its chat is between turns', () => {
    useDispatcherStore.setState({ state: { ...DISPATCHER_OFF, chatAgentId: 'a1', requestsUnderWay: 1 } });
    render(<ChatHeader agent={agent} state={{ ...createChatViewState(), state: 'idle' }} />);
    expect(dotOf()).toBe('working');
    expect(screen.getByText('Working on your request')).toBeInTheDocument();
  });

  it('shows Idle once nothing is under way', () => {
    useDispatcherStore.setState({ state: { ...DISPATCHER_OFF, chatAgentId: 'a1', requestsUnderWay: 0 } });
    render(<ChatHeader agent={agent} state={{ ...createChatViewState(), state: 'idle' }} />);
    expect(dotOf()).toBe('idle');
  });

  it('leaves other agents\' headers alone', () => {
    useDispatcherStore.setState({ state: { ...DISPATCHER_OFF, chatAgentId: 'someone-else', requestsUnderWay: 1 } });
    render(<ChatHeader agent={agent} state={{ ...createChatViewState(), state: 'idle' }} />);
    expect(dotOf()).toBe('idle');
  });

  it('isolates 1-second turn elapsed ticks from re-rendering AgentPaneToolbar', () => {
    vi.useFakeTimers();
    const now = Date.now();
    const origToolbar = ToolbarMod.AgentPaneToolbar;
    let toolbarRenders = 0;
    const spy = vi.spyOn(ToolbarMod, 'AgentPaneToolbar').mockImplementation((props) => {
      toolbarRenders++;
      return origToolbar(props);
    });
    try {
      render(<ChatHeader agent={agent} state={{ ...createChatViewState('a1'), state: 'running', turnStartedAt: now - 5_000, provider: 'claude-code' }} />);
      expect(screen.getByTestId('pane-activity')).toHaveTextContent('0:05');
      toolbarRenders = 0;
      for (let i = 0; i < 5; i++) {
        act(() => { vi.advanceTimersByTime(1000); });
      }
      expect(toolbarRenders).toBe(0);
      expect(screen.getByTestId('pane-activity')).toHaveTextContent('0:10');
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});
