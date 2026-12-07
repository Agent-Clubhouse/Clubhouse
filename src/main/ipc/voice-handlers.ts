/**
 * IPC for experimental voice chat with the Dispatcher, slice 1: whether an
 * OpenAI key is in the environment. Both answers are a VoiceKeyStatus (found
 * or missing). No channel takes or returns a key.
 */
import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { checkVoiceKeyAgain, getVoiceKeyStatus } from '../services/voice/voice-credentials';
import { withHostSender } from './validation';

export function registerVoiceHandlers(): void {
  ipcMain.handle(IPC.VOICE.GET_KEY_STATUS, withHostSender(
    () => getVoiceKeyStatus(),
    IPC.VOICE.GET_KEY_STATUS,
  ));
  ipcMain.handle(IPC.VOICE.CHECK_KEY_AGAIN, withHostSender(
    () => checkVoiceKeyAgain(),
    IPC.VOICE.CHECK_KEY_AGAIN,
  ));
}
