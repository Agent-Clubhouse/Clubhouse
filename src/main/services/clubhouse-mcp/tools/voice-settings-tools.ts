/**
 * Voice settings for the Dispatcher (#5312): get_voice_settings reads this
 * computer's effective voice settings, update_voice_settings changes the
 * provider, voice, voice on/off and "Allow calls from paired devices". Reads
 * use settings.app.read and changes settings.app.write, so a change goes
 * through the normal grant and Ask first path, like set_theme. The rules live
 * in voice-control-settings; nothing here starts a call, opens the microphone
 * or touches a key, token or endpoint.
 */
import { appLog } from '../../log-service';
import {
  VoiceControlError,
  applyVoiceControlChange,
  readVoiceControlSettings,
  validateVoiceControlChange,
} from '../../voice-control-settings';
import { askFirst, describeCallsForAsk } from '../ask-first';
import { checkToolGrant, type AskedAction } from '../grant-check';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';

const WRITE_GRANT = { actions: ['settings.app.write'], target: 'app', askHandledByTool: true } as const;
/** The write found the grant tightened to Ask first, with no approval for this call. */
class ApprovalNeeded extends Error {}
/** The grant as it stands now: Ask first is reported, not left out. */
const CURRENT_GRANT = { actions: ['settings.app.write'], target: 'app' } as const;
const text = (message: string, isError = false): McpToolResult => ({ content: [{ type: 'text', text: message }], ...(isError && { isError: true }) });

function describeChange(args: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof args.enabled === 'boolean') parts.push(args.enabled ? 'turn Voice on' : 'turn Voice off');
  if (typeof args.provider === 'string') parts.push(`use the ${args.provider} voice provider`);
  if (typeof args.voice === 'string') parts.push(`speak in the ${args.voice} voice`);
  if (typeof args.paired_calls === 'boolean') parts.push(args.paired_calls ? 'allow calls from paired devices' : 'stop allowing calls from paired devices');
  return `Change this computer's voice settings: ${parts.join(', ') || 'no change'}. No call is started and no key is read.`;
}

export function registerVoiceSettingsTools(): void {
  describeCallsForAsk('update_voice_settings', describeChange);

  registerGlobalTool('get_voice_settings', {
    description: 'Read this computer\'s effective voice settings: whether Voice is on, the selected provider and voice, the available providers and voices, whether calls from paired devices are allowed and whether the provider can take them, and the experimental flags. No keys, tokens or endpoints.',
    inputSchema: { type: 'object', properties: {} },
  }, async (agentId, args) => {
    if (Object.keys(args).length > 0) return text('get_voice_settings takes no arguments and reads this computer only.', true);
    try {
      return text(JSON.stringify(readVoiceControlSettings()));
    } catch (err) {
      // telemetry-exempt: logged; the Dispatcher gets a fixed message.
      appLog('core:mcp', 'warn', 'get_voice_settings failed', { meta: { agentId, error: err instanceof Error ? err.message : String(err) } });
      return text('Voice settings couldn\'t be read. Nothing about them can be confirmed.', true);
    }
  }, { grant: { actions: ['settings.app.read'], target: 'app' } });

  registerGlobalTool('update_voice_settings', {
    description: 'Change this computer\'s voice settings: turn Voice on or off, choose the provider and voice, and allow or stop calls from paired devices. Give only what to change; read choices with get_voice_settings first. An Ask first settings.app.write grant records the exact call in Needs you; retry with the same arguments after approval. Never starts a call, opens the microphone, answers an approval or touches keys, tokens or endpoints.',
    inputSchema: { type: 'object', properties: {
      enabled: { type: 'boolean', description: 'Turn Voice with the Dispatcher on or off.' },
      provider: { type: 'string', description: 'A provider id from get_voice_settings.' },
      voice: { type: 'string', description: 'A voice id of the provider (the new one if provider is also given).' },
      paired_calls: { type: 'boolean', description: 'Allow calls from paired devices. Needs Voice on and a provider that can take them.' },
    } },
  }, async (agentId, args) => {
    try {
      const change = validateVoiceControlChange(args);
      let approved = false;
      const check = checkToolGrant(agentId, CURRENT_GRANT, args);
      if (check.ok === false) {
        if (check.reason !== 'ask_first') return text(check.message, true);
        const approval = await askFirst(agentId, 'update_voice_settings', args, check.asks);
        if (approval.kind === 'asked') return text(approval.text);
        approved = true;
      }
      // The grant can tighten while this call waits behind another write, so
      // it is checked again when the write runs, with Ask first counted. It
      // passes only for an approval this call actually has; with none the
      // person is asked now, and the call applies once they answer.
      let asks: AskedAction[] = [];
      const assertAuthorized = () => {
        validateVoiceControlChange(args);
        const current = checkToolGrant(agentId, CURRENT_GRANT, args);
        if (current.ok === true) return;
        if (current.reason === 'ask_first') {
          if (approved) return;
          asks = current.asks;
          throw new ApprovalNeeded();
        }
        throw new VoiceControlError(current.message);
      };
      let result;
      try {
        result = await applyVoiceControlChange(agentId, change, assertAuthorized);
      } catch (err) {
        if (!(err instanceof ApprovalNeeded)) throw err;
        const approval = await askFirst(agentId, 'update_voice_settings', args, asks);
        if (approval.kind === 'asked') return text(approval.text);
        approved = true;
        result = await applyVoiceControlChange(agentId, change, assertAuthorized);
      }
      return text(JSON.stringify(result));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof VoiceControlError)) {
        // telemetry-exempt: logged; the message is returned to the caller.
        appLog('core:mcp', 'warn', 'update_voice_settings failed or was refused', { meta: { agentId, error: message } });
      }
      return text(message, true);
    }
  }, { grant: WRITE_GRANT });
}
