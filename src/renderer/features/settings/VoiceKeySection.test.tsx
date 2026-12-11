import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SetupSteps } from './VoiceKeySection';
import { ExperimentalSettingsView } from './ExperimentalSettingsView';
import { VOICE_DISPATCHER_FLAG } from '../../../shared/voice';

function setPlatform(platform: 'darwin' | 'win32' | 'linux') {
  const w = window as unknown as { clubhouse?: { app?: object } };
  w.clubhouse = {
    ...w.clubhouse,
    platform,
    app: {
      ...w.clubhouse?.app,
      getExperimentalSettings: vi.fn().mockResolvedValue({ [VOICE_DISPATCHER_FLAG]: true }),
      saveExperimentalSettings: vi.fn().mockResolvedValue(undefined),
      restart: vi.fn(),
    },
  } as typeof w.clubhouse;
}

beforeEach(() => {
  vi.clearAllMocks();
  setPlatform('darwin');
});

describe('SetupSteps (the missing-key steps in Dispatcher settings > Voice)', () => {
  it('on macOS, explains the shell profile and that Check again needs no restart, with no key entry', () => {
    render(<SetupSteps platform="darwin" name="OPENAI_API_KEY" />);
    const setup = screen.getByTestId('voice-key-setup');
    expect(setup).toHaveTextContent('~/.zprofile or ~/.zshrc');
    expect(setup).toHaveTextContent('~/.bash_profile, or ~/.bashrc if your ~/.bash_profile loads it');
    expect(setup).toHaveTextContent('export OPENAI_API_KEY=your-key');
    expect(setup).toHaveTextContent('opened from the Dock or Finder');
    expect(setup).toHaveTextContent('without restarting');
    expect(document.querySelector('input')).toBeNull();
  });

  it('on Linux, names the app launcher instead of the Dock', () => {
    render(<SetupSteps platform="linux" name="OPENAI_API_KEY" />);
    expect(screen.getByTestId('voice-key-setup')).toHaveTextContent('opened from your app launcher');
  });

  it('on Windows, gives System Properties or setx and a restart', () => {
    render(<SetupSteps platform="win32" name="OPENAI_API_KEY" />);
    const setup = screen.getByTestId('voice-key-setup');
    expect(setup).toHaveTextContent('System Properties > Environment Variables');
    expect(setup).toHaveTextContent('setx OPENAI_API_KEY your-key');
    expect(setup).toHaveTextContent('Then restart Clubhouse');
  });

  it('names the variable it is given, not one built into the view', () => {
    render(<SetupSteps platform="darwin" name="OTHER_VOICE_KEY" />);
    expect(screen.getByTestId('voice-key-setup')).toHaveTextContent('export OTHER_VOICE_KEY=your-key');
  });
});

describe('the Experimental page', () => {
  it('has no voice key status, and points to Dispatcher settings only when group calls need voice turned on there', async () => {
    vi.mocked(window.clubhouse.app.getExperimentalSettings).mockResolvedValue({ [VOICE_DISPATCHER_FLAG]: false, voiceGroupCalls: true });
    render(<ExperimentalSettingsView />);
    expect(await screen.findByTestId('voice-settings-pointer')).toHaveTextContent('Dispatcher settings');
    expect(screen.queryByTestId('voice-key-status')).toBeNull();
    expect(screen.queryByTestId('voice-key-setup')).toBeNull();
    fireEvent.click(screen.getByLabelText('Group voice calls'));
    await waitFor(() => expect(screen.queryByTestId('voice-settings-pointer')).toBeNull());
  });
});
