import { useEffect, useState } from 'react';
import { VOICE_DISPATCHER_FLAG } from '../../../../../shared/voice';
import { isGraduatedFlagOn } from '../../../../../shared/graduated-flags';
import { VOICE_GROUP_CALLS_FLAG } from '../../../../../shared/voice-group';
import { useVoiceFlag } from '../useVoiceCall';

/**
 * Whether group calls show at all: voice on (graduated: unless saved off) AND the
 * preview-only group calls flag. False
 * until read. Main's voice flag notice is sent on every experimental settings
 * save, so it is also when the group flag is read again.
 */
export function useVoiceGroupCallsFlag(): boolean {
  const voice = useVoiceFlag();
  const [group, setGroup] = useState(false);
  useEffect(() => {
    let live = true;
    let latest = 0;
    const read = () => {
      const mine = ++latest;
      Promise.resolve()
        .then(() => window.clubhouse.app.getExperimentalSettings())
        .then((s) => { if (live && mine === latest) setGroup(isGraduatedFlagOn(s, VOICE_DISPATCHER_FLAG) && s?.[VOICE_GROUP_CALLS_FLAG] === true); })
        .catch(() => { if (live && mine === latest) setGroup(false); });
    };
    let off: (() => void) | undefined;
    try {
      off = window.clubhouse.voice.onFlagChanged(read);
    } catch {
      // telemetry-exempt: an older preload without the notice; the flag is read once below.
    }
    read();
    return () => { live = false; off?.(); };
  }, []);
  return voice === true && group;
}
