import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useUpdateStore } from '../../stores/updateStore';
import { WhatsNewDialog } from './WhatsNewDialog';

// Mock window.clubhouse
Object.defineProperty(globalThis, 'window', {
  value: {
    clubhouse: {
      app: {
        getUpdateSettings: vi.fn().mockResolvedValue({}),
        saveUpdateSettings: vi.fn().mockResolvedValue(undefined),
        checkForUpdates: vi.fn().mockResolvedValue({}),
        getUpdateStatus: vi.fn().mockResolvedValue({}),
        applyUpdate: vi.fn().mockResolvedValue(undefined),
        onUpdateStatusChanged: vi.fn().mockReturnValue(vi.fn()),
        getVersion: vi.fn().mockResolvedValue('0.27.0'),
        getPendingReleaseNotes: vi.fn().mockResolvedValue(null),
        clearPendingReleaseNotes: vi.fn().mockResolvedValue(undefined),
      },
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  },
  writable: true,
});

function resetStore() {
  useUpdateStore.setState({
    status: {
      state: 'idle',
      availableVersion: null,
      releaseNotes: null,
      releaseMessage: null,
      downloadProgress: 0,
      error: null,
      downloadPath: null,
      artifactUrl: null,
      applyAttempted: false,
    },
    settings: {
      autoUpdate: true,
      lastCheck: null,
      dismissedVersion: null,
      lastSeenVersion: null,
    },
    dismissed: false,
    whatsNew: null,
    showWhatsNew: false,
  });
}

describe('WhatsNewDialog', () => {
  beforeEach(resetStore);

  it('renders nothing when showWhatsNew is false', () => {
    const { container } = render(<WhatsNewDialog />);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when whatsNew is null', () => {
    useUpdateStore.setState({ showWhatsNew: true, whatsNew: null });
    const { container } = render(<WhatsNewDialog />);
    expect(container.innerHTML).toBe('');
  });

  it('renders the dialog with version and release notes', () => {
    useUpdateStore.setState({
      showWhatsNew: true,
      whatsNew: {
        version: '0.27.0',
        releaseNotes: '## Bug Fixes\n\n- Fixed crash on startup',
      },
    });

    render(<WhatsNewDialog />);

    expect(screen.getByTestId('whats-new-dialog')).toBeInTheDocument();
    expect(screen.getByText(/What's new in v0\.27\.0/)).toBeInTheDocument();
    expect(screen.getByText('Bug Fixes')).toBeInTheDocument();
    expect(screen.getByText(/Fixed crash on startup/)).toBeInTheDocument();
  });

  it('renders a cumulative beta log with its delta and known limits', () => {
    useUpdateStore.setState({ showWhatsNew: true, whatsNew: {
      version: '0.43.0-beta.9',
      releaseNotes: '## New in this beta\n- Remote editing\n\nCumulative changes since last stable (v0.42.0).\n\n# New Features\n- Managed agents\n# Known limits\n- Phone acceptance pending',
    } });
    render(<WhatsNewDialog />);
    const headings = screen.getByTestId('whats-new-dialog').querySelectorAll('.help-content h1, .help-content h2');
    expect(headings[0].textContent).toBe('New in this beta');
    expect(headings[1].textContent).toBe('New Features');
    for (const text of ['New in this beta', 'Cumulative changes since last stable (v0.42.0).', 'Remote editing', 'Managed agents', 'Known limits', 'Phone acceptance pending']) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
  });

  it('Got it button dismisses the dialog', () => {
    useUpdateStore.setState({
      showWhatsNew: true,
      whatsNew: {
        version: '0.27.0',
        releaseNotes: 'Some notes',
      },
    });

    render(<WhatsNewDialog />);

    fireEvent.click(screen.getByTestId('whats-new-got-it'));

    // Dialog should be removed from state
    const state = useUpdateStore.getState();
    expect(state.showWhatsNew).toBe(false);
    expect(state.whatsNew).toBeNull();
  });

  it('Escape key dismisses the dialog', () => {
    useUpdateStore.setState({
      showWhatsNew: true,
      whatsNew: {
        version: '0.27.0',
        releaseNotes: 'Some notes',
      },
    });

    render(<WhatsNewDialog />);

    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });

    const state = useUpdateStore.getState();
    expect(state.showWhatsNew).toBe(false);
  });

  it('clicking backdrop dismisses the dialog', () => {
    useUpdateStore.setState({
      showWhatsNew: true,
      whatsNew: {
        version: '0.27.0',
        releaseNotes: 'Some notes',
      },
    });

    render(<WhatsNewDialog />);

    fireEvent.click(screen.getByTestId('whats-new-backdrop'));

    const state = useUpdateStore.getState();
    expect(state.showWhatsNew).toBe(false);
  });

  it('sanitizes XSS payloads in release notes', () => {
    useUpdateStore.setState({
      showWhatsNew: true,
      whatsNew: {
        version: '0.27.0',
        releaseNotes:
          '## Notes\n\n<img src=x onerror="alert(1)"><script>alert(2)</script>',
      },
    });

    render(<WhatsNewDialog />);

    const content = screen.getByTestId('whats-new-dialog');
    const html = content.innerHTML;
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).toContain('Notes');
  });

  it('clicking inside the dialog does not dismiss', () => {
    useUpdateStore.setState({
      showWhatsNew: true,
      whatsNew: {
        version: '0.27.0',
        releaseNotes: 'Some notes',
      },
    });

    render(<WhatsNewDialog />);

    fireEvent.click(screen.getByTestId('whats-new-dialog'));

    const state = useUpdateStore.getState();
    expect(state.showWhatsNew).toBe(true);
    expect(screen.getByTestId('whats-new-dialog')).toBeInTheDocument();
  });
});
