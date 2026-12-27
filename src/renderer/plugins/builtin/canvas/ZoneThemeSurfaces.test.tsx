import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { contrastRatio } from '../../../../shared/theme-colors';
import * as bridge from '../../../chrome/agentPanelChatBridge';
import { Composer } from '../../../features/agents/chat/Composer';
import { DurablePermissionPrompt } from '../../../features/agents/DurablePermissionPrompt';
import { ZoomableImagePreview } from '../../../features/files/ZoomableImagePreview';
import { RemoteDropStatus } from '../../../features/terminal/usePtyTerminal';
import { usePendingPermissionStore } from '../../../stores/pendingPermissionStore';
import { BUILTIN_THEMES, registerTheme, unregisterTheme } from '../../../themes';
import { hexToRgbChannels, themeToStyleVars } from '../../../themes/apply-theme';
import { MarkdownPreview } from '../files/MarkdownPreview';
import { ZoneThemeProvider } from './ZoneThemeProvider';

const id = 'plugin:zone:surface';
const dark = BUILTIN_THEMES['catppuccin-mocha'];
const light = BUILTIN_THEMES['catppuccin-latte'];

afterEach(() => {
  vi.restoreAllMocks();
  usePendingPermissionStore.setState({ byRequestId: {} });
});

// These controls inherit color rather than setting a foreground of their own.
// Rebinding just the surface variables leaves the original window ink in place.
it.each([
  ['file reference and remove button', () => {
    vi.spyOn(bridge, 'usePanelChatReferences').mockReturnValue({
      references: [{ id: 'ref', path: 'notes.md', startLine: 2, endLine: 4 }], remove: vi.fn(),
    });
    return <Composer agentName="test" capabilities={null} running={false} model={null} effort={null}
      commands={[]} text="Unsent" onTextChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} />;
  }, () => [screen.getByText('notes.md:L2-L4'), screen.getByLabelText('Remove notes.md:L2-L4')]],
  ['permission input toggle', () => {
    const agentId = 'remote||sat||agent';
    const request = {
      agentId, requestId: 'remote||sat||request', toolName: 'Read', createdAt: Date.now(),
      timeoutMs: 110_000, toolInputTruncated: { originalBytes: 2_000_000 },
    };
    vi.spyOn(window.clubhouse.annexClient, 'chatPage').mockResolvedValue({
      request: { ...request, agentId: 'agent', requestId: 'request', toolInput: { file_path: 'notes.md' } },
      digest: 'sha256:preview',
    });
    usePendingPermissionStore.getState().addPending(request);
    return <DurablePermissionPrompt agentId={agentId} />;
  }, async () => [await screen.findByText('Show complete input')]],
  ['terminal drop feedback', () => <RemoteDropStatus drop={{
    feedback: 'Outcome unknown', busy: false, canCheck: true, drop: vi.fn(), checkStatus: vi.fn(),
  }} />, () => [screen.getByText('Outcome unknown'), screen.getByText('Check status')]],
  ['Files fenced code', () => <MarkdownPreview content={'~~~\nplain sample\n~~~'} />,
    () => [screen.getByText('plain sample', { selector: 'pre code' })]],
  ['image preview zoom level', () => <ZoomableImagePreview src="data:image/png;base64,AQID" alt="Sample" />,
    () => [screen.getByLabelText('Zoom level')]],
] as const)('binds zone text for %s as a pack loads, changes and disappears', async (_, fixture, controls) => {
  const content = fixture();
  const { getByTestId, unmount } = render(
    <div className="text-ctp-text" style={themeToStyleVars(dark)}>
      <ZoneThemeProvider themeId={id}>
        <div data-testid="card" className="absolute bg-ctp-base">{content}</div>
      </ZoneThemeProvider>
    </div>,
  );
  try {
    const zone = getByTestId('card').parentElement!;
    const windowTheme = zone.parentElement!;
    const nodes = await controls();
    const draft = screen.queryByTestId('chat-file-reference') && screen.getByLabelText('Message');
    draft?.focus();
    for (const palette of [undefined, light, dark, light, undefined]) {
      act(() => palette ? registerTheme({ ...palette, id }) : unregisterTheme(id));
      const scope = palette ? zone : windowTheme;
      const { colors } = palette ?? dark;
      for (const node of nodes) {
        expect(node).toBeInTheDocument();
        expect(node.closest('[class*="text-ctp-"]')).toBe(scope);
      }
      expect(scope).toHaveClass('text-ctp-text');
      expect(scope.style.getPropertyValue('--ctp-text')).toBe(hexToRgbChannels(colors.text));
      expect(scope.style.getPropertyValue('--ctp-base')).toBe(hexToRgbChannels(colors.base));
      expect(scope.style.getPropertyValue('--ctp-surface0')).toBe(hexToRgbChannels(colors.surface0));
      expect(contrastRatio(colors.text, colors.base)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(colors.text, colors.surface0)).toBeGreaterThanOrEqual(4.5);
      if (draft) {
        expect(draft).toHaveFocus();
        expect(draft).toHaveTextContent('Unsent');
      }
    }
  } finally {
    unmount();
    unregisterTheme(id);
  }
});
