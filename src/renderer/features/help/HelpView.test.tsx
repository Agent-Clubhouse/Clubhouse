import { render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useUIStore } from '../../stores/uiStore';
import { usePluginStore } from '../../plugins/plugin-store';
import { HelpView } from './HelpView';

vi.mock('./HelpContentPane', () => ({
  HelpContentPane: ({ markdown }: { markdown: string | null }) => (
    <div data-testid="help-content-pane">{markdown?.split(/\r?\n/)[0]}</div>
  ),
}));

function resetStores() {
  useUIStore.setState({
    helpSectionId: 'general',
    helpTopicId: null,
    helpSearchQuery: '',
  });
  usePluginStore.setState({
    plugins: {},
    appEnabled: [],
    projectEnabled: {},
  });
}

describe('HelpView', () => {
  beforeEach(() => {
    resetStores();
    vi.clearAllMocks();
    window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ assistant: true });
  });

  it('never shows the removed "Ask Assistant" button, even with a stale flag', () => {
    render(<HelpView />);
    expect(screen.queryByTestId('ask-assistant-button')).not.toBeInTheDocument();
  });

  it('is only the article, opening the first topic by default', () => {
    render(<HelpView />);
    expect(screen.getByTestId('help-content-pane').textContent).toBe('# Getting started');
  });

  it('shows the selected topic', () => {
    useUIStore.setState({ helpSectionId: 'general', helpTopicId: 'keyboard-shortcuts' });
    render(<HelpView />);
    expect(screen.getByTestId('help-content-pane').textContent).toBe('# Keyboard shortcuts');
  });
});
