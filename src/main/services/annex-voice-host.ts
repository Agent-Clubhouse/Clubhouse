/**
 * This host's one voice broker (docs/contracts/voice-broker-v1.md). Phone and
 * desktop callers share it, and with it the desktop's busy rule and host
 * grant. The Annex server loads this module on a caller's first voice route or
 * heartbeat, so nothing of the voice stack loads before; the app's quit, sleep
 * and settings hooks reach it through annex-voice-lifecycle.
 */
import { appLog } from './log-service';
import { createAnnexVoiceBroker, type AnnexVoiceBroker, type AnnexVoiceBrokerDeps } from './annex-voice-broker';
import { registerAnnexVoiceLifecycle } from './annex-voice-lifecycle';
import { createBrokerCallLog } from './dispatcher/voice-broker-call-log';
import { dispatcherDisplayName, getDispatcherAgentId, getDispatcherChatAgentId } from './dispatcher/dispatcher-service';
import { redactLiveText } from './voice/live-redaction';
import { groupCallCoordinator, groupCallHosts } from './voice/group/group-call-service';
import { groupPhonePort, type GroupPhonePort } from './voice/group/group-phone';

/** What the Annex server gives the broker: who is paired now, and where that device's events go. */
export type AnnexVoiceHostDeps = Pick<AnnexVoiceBrokerDeps, 'authorize' | 'emit'> & Partial<AnnexVoiceBrokerDeps>;

let broker: AnnexVoiceBroker | null = null;
let phoneGroup: GroupPhonePort | null = null;

/** The host's broker, made on first use, with the production call log, redaction and Dispatcher identity. */
export function annexVoiceBroker(deps: AnnexVoiceHostDeps): AnnexVoiceBroker {
  if (!broker) {
    const made = createAnnexVoiceBroker({
      callLog: createBrokerCallLog(),
      redact: (text) => redactLiveText(text),
      dispatcherName: () => dispatcherDisplayName(),
      dispatcherId: getDispatcherAgentId,
      dispatcherChatId: getDispatcherChatAgentId,
      // A phone adds a Dispatcher to its call through this computer's one group call (voice-group-v1 §6).
      group: () => (phoneGroup ??= groupPhonePort(groupCallCoordinator, groupCallHosts)),
      ...deps,
    });
    broker = made;
    registerAnnexVoiceLifecycle({
      onSuspend: () => guarded('suspend', () => made.onSuspend()),
      recheck: () => guarded('recheck', () => made.recheck()),
      dispose: () => guarded('dispose', () => made.dispose()),
    });
  }
  return broker;
}

/** The broker if a caller has used voice since launch; null before. */
export function existingAnnexVoiceBroker(): AnnexVoiceBroker | null {
  return broker;
}

/** A device's pairing ended (unpair, revoke, re-pair): its calls end now and can't be resumed. */
export function voiceDeviceRevoked(deviceId: string): Promise<void> {
  const current = broker;
  return current ? guarded('revoke', () => current.onDeviceRevoked(deviceId)) : Promise.resolve();
}

async function guarded(what: string, run: () => Promise<void>): Promise<void> {
  try { await run(); } catch (error) {
    // Kinds only, as the broker logs: an error's text could carry call content.
    appLog('core:annex', 'warn', `Voice broker ${what} failed`, { meta: { errorType: error instanceof Error ? error.name : typeof error } });
  }
}

/** Tests only. */
export function _resetAnnexVoiceHostForTesting(): void {
  broker = null;
}
