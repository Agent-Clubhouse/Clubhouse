import type React from 'react';
import { act, fireEvent, render, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as themePairs from '../../../../shared/theme-pairs';
import { contrastRatio } from '../../../../shared/theme-colors';
import { PlanDocumentCard, ThoughtRow, TurnFooter } from '../../../features/agents/chat/MessageBlocks';
import { loadRichChatContentFlag, resetRichChatContentFlag } from '../../../features/agents/chat/rich/rich-flag';
import * as registry from '../../../themes';
import { PAIRED_DARK_PALETTES } from '../../../../shared/theme-palettes/paired-dark-palettes';
import { hexToRgbChannels, themeToStyleVars } from '../../../themes/apply-theme';
import { useThemeStore } from '../../../stores/themeStore';
import { useZoneTheme, ZoneThemeProvider } from './ZoneThemeProvider';

const { BUILTIN_THEMES, registerTheme, unregisterTheme } = registry;

describe('Canvas zone theme snapshots', () => {
  it.each([false, true])('retains a stable paired palette and one registry subscription (side override: %s)', (overridden) => {
    const seattle = BUILTIN_THEMES.seattle;
    const originalAccent = seattle.colors.accent;
    const resolveSide = themePairs.resolveThemeSide;
    const palette = vi.spyOn(themePairs, 'resolveThemeSide').mockImplementation((pairId, side) => {
      const reference = resolveSide(pairId, side);
      return overridden && reference && pairId === 'daffodil' && side === 'dark'
        ? { ...reference, colorOverrides: { accent: seattle.colors.text } }
        : reference;
    });
    const subscribe = registry.onRegistryChange;
    const dispose = vi.fn();
    const subscription = vi.spyOn(registry, 'onRegistryChange').mockImplementation((listener) => {
      const active = subscribe(listener);
      return { dispose: () => { dispose(); active.dispose(); } };
    });
    const previous = useThemeStore.getState().paired;
    useThemeStore.setState({ paired: { appearance: 'dark', side: 'dark' } });
    const view = renderHook(({ id }) => useZoneTheme(id), {
      initialProps: { id: 'daffodil', unrelatedUpdate: 0 },
    });

    try {
      const original = view.result.current;
      expect(original?.id).toBe('seattle');
      expect(original?.colors.accent).toBe(overridden ? seattle.colors.text : PAIRED_DARK_PALETTES.daffodil.colors.accent);
      expect(seattle.colors.accent).toBe(originalAccent);

      view.rerender({ id: 'daffodil', unrelatedUpdate: 1 });
      expect(view.result.current).toBe(original);
      expect(subscription).toHaveBeenCalledOnce();
      expect(dispose).not.toHaveBeenCalled();

      view.rerender({ id: 'golden-hour', unrelatedUpdate: 2 });
      expect(view.result.current).toEqual({ ...PAIRED_DARK_PALETTES['golden-hour'], id: 'seattle' });
      act(() => useThemeStore.setState({ paired: { appearance: 'light', side: 'light' } }));
      expect(view.result.current).toBe(BUILTIN_THEMES['golden-hour']);
      expect(subscription).toHaveBeenCalledOnce();
      expect(dispose).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      palette.mockRestore();
      subscription.mockRestore();
      useThemeStore.setState({ paired: previous });
    }
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe('zone chat colours', () => {
  it('binds visible chat metadata to the authored foreground and restores the original with the same nodes', () => {
    const previous = useThemeStore.getState().paired;
    useThemeStore.setState({ paired: { appearance: 'dark', side: 'dark' } });
    const view = render(
      <ZoneThemeProvider themeId="mist">
        <ThoughtRow item={{ id: 'thought', kind: 'thought', sessionId: 's', seq: 1, ts: 1, messageId: 'm', text: 'Sample', streaming: true }} />
        <TurnFooter item={{ id: 'turn', kind: 'turn_end', sessionId: 's', seq: 2, ts: 2, stopReason: 'end_turn' }}
          turnNumber={1} capabilities={null} />
      </ZoneThemeProvider>,
    );
    try {
      const thought = view.getByRole('button', { name: 'Thinking…' });
      const turn = view.getByTestId('chat-turn-footer');
      expect(view.getByText('Thinking…')).toHaveClass('text-ctp-muted-text');
      expect(turn).toHaveClass('text-ctp-muted-text');
      const zone = turn.parentElement!;
      expect(zone.style.getPropertyValue('--ctp-muted-text')).toBe(hexToRgbChannels(PAIRED_DARK_PALETTES.mist.colors.subtext0));
      expect(zone.style.getPropertyValue('--ctp-overlay0')).toBe(hexToRgbChannels(PAIRED_DARK_PALETTES.mist.colors.overlay0));
      expect(zone).toHaveAttribute('data-authored-zone-theme');
      act(() => useThemeStore.setState({ paired: undefined }));
      expect(zone.style.getPropertyValue('--ctp-muted-text')).toBe(hexToRgbChannels(BUILTIN_THEMES.mist.colors.overlay0));
      expect(zone).not.toHaveAttribute('data-authored-zone-theme');
      expect(view.getByRole('button', { name: 'Thinking…' })).toBe(thought);
      expect(view.getByTestId('chat-turn-footer')).toBe(turn);
    } finally {
      view.unmount();
      useThemeStore.setState({ paired: previous });
    }
  });

  it('keeps the window footer colours out of zones, through paired mode going off and on', () => {
    const id = 'plugin:zone:footer';
    const previous = useThemeStore.getState().paired;
    const paired = { appearance: 'light' as const, side: 'light' as const };
    useThemeStore.setState({ paired });
    registerTheme({ ...BUILTIN_THEMES['catppuccin-latte'], id });
    const view = render(
      <div style={{ '--turn-footer-text': '1 2 3', '--turn-stop-text': '1 2 3', '--turn-error-text': '1 2 3' } as React.CSSProperties}>
        <ZoneThemeProvider themeId="mist"><span>Paired</span></ZoneThemeProvider>
        <ZoneThemeProvider themeId={id}><span>Plugin</span></ZoneThemeProvider>
      </div>,
    );
    const zone = view.getByText('Paired').parentElement!;
    const plugin = view.getByText('Plugin').parentElement!;
    const footer = (node: HTMLElement) => ['--turn-footer-text', '--turn-stop-text', '--turn-error-text']
      .map((name) => node.style.getPropertyValue(name));
    const reset = ['initial', 'initial', 'initial'];
    const mist = themeToStyleVars(BUILTIN_THEMES.mist, { pairedSide: true });
    const own = [hexToRgbChannels(BUILTIN_THEMES.mist.colors.subtext1), mist['--turn-stop-text'], mist['--turn-error-text']];
    try {
      expect(footer(zone)).toEqual(own);
      expect(footer(plugin)).toEqual(reset);
      act(() => useThemeStore.setState({ paired: undefined }));
      expect(footer(zone)).toEqual(reset);
      expect(footer(plugin)).toEqual(reset);
      act(() => useThemeStore.setState({ paired }));
      expect(footer(zone)).toEqual(own);
      expect(view.getByText('Paired').parentElement).toBe(zone);
    } finally {
      view.unmount();
      unregisterTheme(id);
      useThemeStore.setState({ paired: previous });
    }
  });

  it('switches two zones to their distinct dark palettes without remounting their contents', () => {
    const view = render(
      <>
        <ZoneThemeProvider themeId="daffodil"><input aria-label="Daffodil draft" defaultValue="one" /></ZoneThemeProvider>
        <ZoneThemeProvider themeId="golden-hour"><input aria-label="Golden Hour draft" defaultValue="two" /></ZoneThemeProvider>
      </>,
    );
    const first = view.getByLabelText('Daffodil draft');
    const second = view.getByLabelText('Golden Hour draft');
    const background = (input: HTMLElement) => input.parentElement?.style.getPropertyValue('--ctp-base');
    try {
      fireEvent.change(first, { target: { value: 'edited' } });
      act(() => useThemeStore.setState({ paired: { appearance: 'dark', side: 'dark' } }));
      expect(background(first)).toBe(hexToRgbChannels(PAIRED_DARK_PALETTES.daffodil.colors.base));
      expect(background(second)).toBe(hexToRgbChannels(PAIRED_DARK_PALETTES['golden-hour'].colors.base));
      act(() => useThemeStore.setState({ paired: { appearance: 'light', side: 'light' } }));
      expect(background(first)).toBe(hexToRgbChannels(BUILTIN_THEMES.daffodil.colors.base));
      expect(background(second)).toBe(hexToRgbChannels(BUILTIN_THEMES['golden-hour'].colors.base));
      expect(view.getByLabelText('Daffodil draft')).toBe(first);
      expect(first).toHaveValue('edited');
    } finally {
      view.unmount();
      useThemeStore.setState({ paired: undefined });
    }
  });

  it.each([undefined, '', 'invalid'])('completes missing zone text (%s) locally and releases it on removal', text => {
    const id = 'plugin:zone:partial';
    const light = BUILTIN_THEMES['catppuccin-latte'];
    const { getByText, unmount } = render(
      <div className="text-ctp-subtext1">
        <ZoneThemeProvider themeId={id}>Draft</ZoneThemeProvider>
      </div>,
    );
    const zone = getByText('Draft');
    try {
      expect(zone).not.toHaveClass('text-ctp-text');
      // Old packs may lack required channels. A light pack must never borrow
      // the dark window's foreground while applying its own light background.
      const colors = { ...light.colors, text: text ?? '', emphasis: undefined };
      if (text === undefined) Reflect.deleteProperty(colors, 'text');
      act(() => registerTheme({ ...light, id, colors }));
      expect(zone).toHaveClass('text-ctp-text');
      expect(zone.style.getPropertyValue('--ctp-text')).toBe(hexToRgbChannels(light.colors.text));
      expect(zone.style.getPropertyValue('--ctp-emphasis')).toMatch(/^\d+ \d+ \d+$/);
      act(() => unregisterTheme(id));
      expect(getByText('Draft')).toBe(zone);
      expect(zone).not.toHaveClass('text-ctp-text');
      expect(zone.style.length).toBe(0);
    } finally {
      unmount();
      unregisterTheme(id);
    }
  });

  it.each([
    ['catppuccin-mocha', 'streaming'],
    ['catppuccin-latte', 'ready'],
    ['aurora', 'ready'],
    ['mist', 'streaming'],
  ] as const)('binds plan body text inside the zone in %s (%s)', async (outerId, status) => {
    const id = 'plugin:zone:plan';
    const outer = BUILTIN_THEMES[outerId];
    const light = BUILTIN_THEMES['catppuccin-latte'];
    const dark = BUILTIN_THEMES['catppuccin-mocha'];
    const [first, second] = outer.type === 'dark' ? [light, dark] : [dark, light];
    const gradient = !!outer.gradients?.background;
    const markdown = '## Steps\n\nCheck the **draft**.\n\n1. Read the [guide](https://example.com).\n\n- Check spelling.\n\n**Needs you:** Confirm.';
    await loadRichChatContentFlag();
    const { getByTestId, unmount } = render(
      <div className={gradient ? 'text-ctp-text theme-gradient-bg' : 'text-ctp-text'} style={themeToStyleVars(outer)}>
        <ZoneThemeProvider themeId={id}>
          <div className="absolute bg-ctp-base">
            <PlanDocumentCard item={{ kind: 'plan_document', id: 'p', planId: 'p', sessionId: 's', seq: 1, ts: 1, markdown, status }} />
          </div>
        </ZoneThemeProvider>
      </div>,
    );
    const plan = getByTestId('chat-plan-document');
    const paragraph = plan.querySelector<HTMLParagraphElement>('.chat-markdown p')!;
    const step = plan.querySelector<HTMLLIElement>('ol li')!;
    const bullet = plan.querySelector<HTMLLIElement>('ul li')!;
    const check = ({ colors }: typeof outer) => {
      expect(getByTestId('chat-plan-document')).toBe(plan);
      // Without a local text class, paragraphs and lists inherit the window's
      // computed colour even when the zone supplies a different --ctp-text.
      for (const node of [paragraph, step, bullet]) {
        expect(plan).toContainElement(node);
        const binding = node.closest<HTMLElement>('[class*="text-ctp-"]');
        expect(plan).toContainElement(binding);
        expect(binding).toHaveClass('text-ctp-text');
      }
      const scope = plan.closest<HTMLElement>('[style*="--ctp-text:"]')!;
      const background = gradient ? 'base' : 'mantle'; // Only the absolute card stays opaque under a gradient.
      expect(scope.style.getPropertyValue('--ctp-text')).toBe(hexToRgbChannels(colors.text));
      expect(scope.style.getPropertyValue('--ctp-emphasis')).toBe(hexToRgbChannels(colors.emphasis));
      expect(scope.style.getPropertyValue('--ctp-' + background)).toBe(hexToRgbChannels(colors[background]));
      expect(contrastRatio(colors.text, colors[background])).toBeGreaterThanOrEqual(4.5);
    };
    try {
      expect(plan).toHaveClass('bg-ctp-mantle');
      expect(plan.querySelector('.chat-markdown-block') !== null).toBe(status === 'streaming');
      expect(plan.querySelector('.chat-needs-you strong')).toHaveTextContent('Needs you');
      check(outer);
      for (const theme of [first, second, first]) {
        act(() => registerTheme({ ...theme, id }));
        check(theme);
      }
      act(() => unregisterTheme(id));
      check(outer);
    } finally {
      unmount();
      unregisterTheme(id);
      resetRichChatContentFlag();
    }
  });

  it('tracks late registration, same-ID updates and removal independently of the outer theme', () => {
    const id = 'plugin:zone:rose';
    const light = BUILTIN_THEMES['catppuccin-latte'];
    const plugin = { ...light, id, colors: { ...light.colors, accent: '#be5e77', emphasis: undefined } };
    const { getByText, getByRole, unmount } = render(
      <ZoneThemeProvider themeId="catppuccin-mocha">
        <span>Outside</span>
        <ZoneThemeProvider themeId={id}>
          <strong>Inside</strong>
          <textarea aria-label="Reply" />
        </ZoneThemeProvider>
      </ZoneThemeProvider>,
    );
    const draft = getByRole('textbox');
    const zone = getByText('Inside').parentElement!;
    const check = (override: string) => {
      expect(getByRole('textbox')).toBe(draft);
      expect(draft).toHaveFocus();
      expect(draft).toHaveValue('Unsent reply');
      expect(getByText('Inside').parentElement).toBe(zone);
      expect(zone.style.getPropertyValue('--ctp-emphasis')).toBe(override);
      expect(getByText('Outside').parentElement!.style.getPropertyValue('--ctp-emphasis')).toBe('203 166 247');
    };
    try {
      draft.focus();
      fireEvent.change(draft, { target: { value: 'Unsent reply' } });
      check(''); // Inherit from the outer theme until the pack is available.
      act(() => registerTheme(plugin));
      check('131 65 82');
      act(() => registerTheme({ ...plugin, colors: { ...plugin.colors, accent: '#000099', emphasis: 'invalid' } }));
      check('0 0 134');
      act(() => unregisterTheme(id));
      check('');
      expect(zone.style.length).toBe(0);
    } finally {
      unmount();
      unregisterTheme(id);
    }
  });
});
