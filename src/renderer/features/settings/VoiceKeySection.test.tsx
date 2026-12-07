import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { VoiceKeySection } from './VoiceKeySection';
import { ExperimentalSettingsView } from './ExperimentalSettingsView';
import { VOICE_DISPATCHER_FLAG, type VoiceKeyStatus } from '../../../shared/voice';

const getKeyStatus = vi.fn<() => Promise<VoiceKeyStatus>>();
const checkKeyAgain = vi.fn<() => Promise<VoiceKeyStatus>>();

const SOURCE = { source: 'env' as const, name: 'OPENAI_API_KEY' };
const FOUND: VoiceKeyStatus = { enabled: true, key: 'found', keySource: SOURCE };
const MISSING: VoiceKeyStatus = { enabled: true, key: 'missing', keySource: SOURCE };

function setPlatform(platform: 'darwin' | 'win32' | 'linux') {
  const w = window as unknown as { clubhouse?: { app?: object } };
  w.clubhouse = {
    ...w.clubhouse,
    platform,
    voice: { getKeyStatus, checkKeyAgain },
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

describe('VoiceKeySection', () => {
  it('shows nothing when main says voice is off', async () => {
    getKeyStatus.mockResolvedValue({ enabled: false, key: 'missing', keySource: SOURCE });
    const { container } = render(<VoiceKeySection />);
    await waitFor(() => expect(getKeyStatus).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('says found, with no setup steps and no key entry of any kind', async () => {
    getKeyStatus.mockResolvedValue(FOUND);
    render(<VoiceKeySection />);
    expect(await screen.findByTestId('voice-key-status')).toHaveTextContent('OPENAI_API_KEY found.');
    expect(screen.queryByTestId('voice-key-setup')).toBeNull();
    expect(screen.getByText(/stays found until you restart Clubhouse/)).toBeInTheDocument();
    expect(document.querySelector('input')).toBeNull();
  });

  it('on macOS, when missing, explains the shell profile and that Check again needs no restart', async () => {
    getKeyStatus.mockResolvedValue(MISSING);
    render(<VoiceKeySection />);
    expect(await screen.findByTestId('voice-key-status')).toHaveTextContent('OPENAI_API_KEY not found.');
    const setup = screen.getByTestId('voice-key-setup');
    expect(setup).toHaveTextContent('~/.zprofile or ~/.zshrc');
    expect(setup).toHaveTextContent('~/.bash_profile, or ~/.bashrc if your ~/.bash_profile loads it');
    expect(setup).toHaveTextContent('export OPENAI_API_KEY=your-key');
    expect(setup).toHaveTextContent('opened from the Dock or Finder');
    expect(setup).toHaveTextContent('without restarting');
    expect(document.querySelector('input')).toBeNull();
  });

  it('Check again re-reads and shows the new answer', async () => {
    getKeyStatus.mockResolvedValue(MISSING);
    checkKeyAgain.mockResolvedValue(FOUND);
    render(<VoiceKeySection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.getByTestId('voice-key-status')).toHaveTextContent('OPENAI_API_KEY found.'));
    expect(checkKeyAgain).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('voice-key-setup')).toBeNull();
  });

  it('keeps the shown status when Check again fails', async () => {
    getKeyStatus.mockResolvedValue(MISSING);
    checkKeyAgain.mockRejectedValue(new Error('ipc failed'));
    render(<VoiceKeySection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).not.toBeDisabled());
    expect(screen.getByTestId('voice-key-status')).toHaveTextContent('OPENAI_API_KEY not found.');
  });

  it('on Linux, names the app launcher instead of the Dock', async () => {
    setPlatform('linux');
    getKeyStatus.mockResolvedValue(MISSING);
    render(<VoiceKeySection />);
    expect(await screen.findByTestId('voice-key-setup')).toHaveTextContent('opened from your app launcher');
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  it('on Windows, gives System Properties or setx and a restart, with no Check again', async () => {
    setPlatform('win32');
    getKeyStatus.mockResolvedValue(MISSING);
    render(<VoiceKeySection />);
    const setup = await screen.findByTestId('voice-key-setup');
    expect(setup).toHaveTextContent('System Properties > Environment Variables');
    expect(setup).toHaveTextContent('setx OPENAI_API_KEY your-key');
    expect(setup).toHaveTextContent('Then restart Clubhouse');
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
  });

  it('names the variable main reports, not one built into the view', async () => {
    getKeyStatus.mockResolvedValue({ enabled: true, key: 'missing', keySource: { source: 'env', name: 'OTHER_VOICE_KEY' } });
    render(<VoiceKeySection />);
    expect(await screen.findByTestId('voice-key-status')).toHaveTextContent('OTHER_VOICE_KEY not found.');
    expect(screen.getByTestId('voice-key-setup')).toHaveTextContent('export OTHER_VOICE_KEY=your-key');
  });

  it.each([
    ['an extra field', { enabled: true, key: 'found', keySource: SOURCE, value: 'sk-test-RENDERERSENTINEL' }],
    ['no key source', { enabled: true, key: 'found', value: 'sk-test-RENDERERSENTINEL' }],
    ['a key source carrying a value', { enabled: true, key: 'found', keySource: { ...SOURCE, value: 'sk-test-RENDERERSENTINEL' } }],
    ['a key source that is not a variable name', { enabled: true, key: 'found', keySource: { source: 'env', name: 'sk-test-RENDERERSENTINEL' } }],
  ])('ignores an answer with %s, so nothing else can be shown', async (_name, answer) => {
    getKeyStatus.mockResolvedValue(answer as never);
    const { container } = render(<VoiceKeySection />);
    await waitFor(() => expect(getKeyStatus).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});

describe('the Experimental page', () => {
  it('shows the voice section only while the flag is on', async () => {
    getKeyStatus.mockResolvedValue(MISSING);
    render(<ExperimentalSettingsView />);
    expect(await screen.findByTestId('voice-key-status')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Voice with the Dispatcher'));
    await waitFor(() => expect(screen.queryByTestId('voice-key-status')).toBeNull());
  });
});
