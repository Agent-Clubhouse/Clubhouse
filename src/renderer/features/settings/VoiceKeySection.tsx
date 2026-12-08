import { settingsHelp } from './SettingsLayout';

const code = 'font-mono text-ctp-subtext1';

/**
 * How to set a voice provider's key variable on this computer, in the order
 * someone would do it. Shown in Dispatcher settings > Voice when the key is
 * missing. Clubhouse never stores a key and has no field to enter one.
 */
export function SetupSteps({ platform, name }: { platform: string; name: string }) {
  if (platform === 'win32') {
    return (
      <div className={`${settingsHelp} flex flex-col gap-1`} data-testid="voice-key-setup">
        <p>
          Add <span className={code}>{name}</span> as a user environment variable in System Properties &gt; Environment Variables,
          or run <span className={code}>setx {name} your-key</span> in a terminal.
        </p>
        <p>Then restart Clubhouse. It reads environment variables only when it starts.</p>
      </div>
    );
  }
  const launcher = platform === 'darwin' ? 'the Dock or Finder' : 'your app launcher';
  return (
    <div className={`${settingsHelp} flex flex-col gap-1`} data-testid="voice-key-setup">
      <p>
        Add this line to <span className={code}>~/.zprofile</span> or <span className={code}>~/.zshrc</span> (for bash,{' '}
        <span className={code}>~/.bash_profile</span>, or <span className={code}>~/.bashrc</span> if your{' '}
        <span className={code}>~/.bash_profile</span> loads it):
      </p>
      <p className={code}>export {name}=your-key</p>
      <p>
        Clubhouse reads your login shell even when it&apos;s opened from {launcher}. Choose Check again to pick up the change for voice
        without restarting. Other features keep the environment Clubhouse started with until you restart.
      </p>
    </div>
  );
}
