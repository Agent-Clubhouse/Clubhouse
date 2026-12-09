/**
 * What follows a saved experimental flag, however it was saved (the Settings
 * window, or an approved MCP tool): the Dispatcher follows its flag, voice ends
 * if it or the Dispatcher was turned off, paired-device calls are checked, and
 * open windows show or hide voice. The save is committed by then, so a
 * follow-up that fails is logged, not thrown, and doesn't stop the ones after it.
 */
import { IPC } from '../../shared/ipc-channels';
import { VOICE_DISPATCHER_FLAG } from '../../shared/voice';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import * as experimentalSettings from './experimental-settings';
import { appLog } from './log-service';

async function followUp(name: string, run: () => unknown): Promise<void> {
  try {
    await run();
  } catch (err) {
    // telemetry-exempt: logged with the error kind only; the save already happened.
    appLog('core:ipc', 'warn', 'Experimental settings were saved, but a follow-up failed', {
      meta: { followUp: name, errorType: err instanceof Error ? err.name : typeof err },
    });
  }
}

export async function runExperimentalSettingsFollowUps(): Promise<void> {
  // A saved `dispatcher` may have flipped: create it, or stop it (#2535).
  // Loaded on use: the service pulls in the agent system.
  await followUp('dispatcher', async () => (await import('./dispatcher/dispatcher-service')).onExperimentalSettingsChanged());
  // Voice ends if its flag or the Dispatcher was turned off, and open windows show or hide it.
  await followUp('voice', async () => (await import('./voice/voice-session-service')).onVoiceSettingsChanged());
  // Paired-device calls are checked now too: "Allow calls from paired devices" may have been turned off.
  await followUp('voice-paired', async () => (await import('./annex-voice-lifecycle')).recheckAnnexVoice());
  await followUp('voice-flag', () => broadcastToAllWindows(IPC.VOICE.FLAG_CHANGED, experimentalSettings.getSettings()[VOICE_DISPATCHER_FLAG] === true));
}
