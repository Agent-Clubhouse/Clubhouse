import { useEffect, useState } from 'react';
import { SettingsSection, SettingsField, settingsHelp } from './SettingsLayout';
import { Button } from '../../components/Button';
import { VOICE_BACKEND, isVoiceKeyStatus, type VoiceKeyStatus } from '../../../shared/voice';

const code = 'font-mono text-ctp-subtext1';

/** How to set the variable on this computer, in the order someone would do it. */
function SetupSteps({ platform, name }: { platform: string; name: string }) {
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

/**
 * Experimental voice: whether the voice backend's key variable (named by
 * main's status) was found in the environment. Shows found or missing only,
 * never any part of the key. Clubhouse never stores a key, so when it's
 * missing this explains how to set the variable.
 */
export function VoiceKeySection() {
  const [status, setStatus] = useState<VoiceKeyStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const platform = window.clubhouse.platform;

  useEffect(() => {
    let live = true;
    window.clubhouse.voice.getKeyStatus().then((s) => {
      if (live && isVoiceKeyStatus(s)) setStatus(s);
    }).catch(() => {
      // telemetry-exempt: the section stays hidden; there is nothing to act on.
    });
    return () => { live = false; };
  }, []);

  if (!status?.enabled) return null;

  const checkAgain = async () => {
    setChecking(true);
    try {
      const next = await window.clubhouse.voice.checkKeyAgain();
      if (isVoiceKeyStatus(next)) setStatus(next);
    } catch {
      // telemetry-exempt: the status shown stays as it was; the user can check again.
    } finally {
      setChecking(false);
    }
  };

  const found = status.key === 'found';
  const name = status.keySource.name;
  const b = VOICE_BACKEND;
  return (
    <SettingsSection title="Voice">
      <SettingsField
        label={`${b.provider} key`}
        help={`Voice uses ${name} from your environment, and sends your audio and conversation to ${b.audioRecipient}. Clubhouse never stores the key.`}
      >
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-3">
            <span className="text-xs text-ctp-subtext1" data-testid="voice-key-status" aria-live="polite">
              {found ? `${name} found.` : `${name} not found.`}
            </span>
            {platform !== 'win32' && (
              <Button kind="ghost" disabled={checking} onClick={() => void checkAgain()}>
                {checking ? 'Checking…' : 'Check again'}
              </Button>
            )}
          </div>
          {!found && <SetupSteps platform={platform} name={name} />}
          {found && platform !== 'win32' && (
            <p className={settingsHelp}>
              If you started Clubhouse from a terminal that exports {name}, it stays found until you restart Clubhouse,
              even after you remove it from your shell profile.
            </p>
          )}
        </div>
      </SettingsField>
    </SettingsSection>
  );
}
