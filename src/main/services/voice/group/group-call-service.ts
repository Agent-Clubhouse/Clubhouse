/**
 * The app's one group call coordinator (#5189), with its production wiring.
 *
 * - Sources: this computer's Dispatcher, on the voice backend and voice this
 *   computer has selected, offered only while the Dispatcher is on and that
 *   backend's disclosure has been accepted. A paired computer's Dispatcher
 *   (a remote leg over the voice broker) comes in a later slice.
 * - Bridge: the existing Dispatcher bridge, run on the leg's gated session.
 *   A group leg never gets a consent arbiter (no spoken approvals), an end-call
 *   handler or the call log: approvals stay taps on host-backed cards, and the
 *   group transcript stays transient.
 * - Admission: the one voice call slot (shared with single calls, voice samples
 *   and paired-device calls). A voice sample still playing is stopped first.
 */
import type { VoiceBackendSession } from '../backend';
import { createDispatcherPort } from '../dispatcher-port';
import { VoiceDispatcherBridge } from '../dispatcher-bridge';
import { isVoiceDisclosureAccepted } from '../disclosure';
import { disclosureContextForBackend, selectedVoice, selectedVoiceBackend } from '../voice-backends';
import { isOtherVoiceBusy } from '../voice-busy';
import { voiceInstructions } from '../voice-instructions';
import { stopVoiceSample } from '../voice-preview';
import { reserveVoiceCall } from '../voice-reservation';
import { GroupCallCoordinator, type GroupCallDeps, type GroupLegBridge } from './group-call-coordinator';
import { isVoiceGroupCallsEnabled } from './group-call-flag';
import { localLegSource, type GroupLegSource } from './group-leg';

/** This computer, as a group call host. */
export const LOCAL_GROUP_HOST_ID = 'this-computer';

function localSources(): GroupLegSource[] {
  const port = createDispatcherPort();
  if (!port.available()) return [];
  const backend = selectedVoiceBackend();
  const context = disclosureContextForBackend(backend.info);
  // A provider whose endpoint isn't set (Azure without its resource) has nowhere to send audio.
  if (!context.intendedHost || !isVoiceDisclosureAccepted(context)) return [];
  return [localLegSource(backend, {
    hostId: LOCAL_GROUP_HOST_ID,
    label: port.displayName(),
    instructions: () => voiceInstructions(backend.info, port.displayName()),
    voice: () => selectedVoice(backend.info),
  })];
}

function localBridge(session: VoiceBackendSession): GroupLegBridge {
  const backend = selectedVoiceBackend();
  // No consent, endCall or call options: a group leg never answers an approval and keeps no call log.
  const bridge = new VoiceDispatcherBridge(session, createDispatcherPort(), {
    supportsAnnounce: backend.info.supportsAnnounce,
    supportsCancelSpeech: backend.info.supportsCancelSpeech,
  });
  return { stop: () => bridge.stop() };
}

export function productionGroupCallDeps(): GroupCallDeps {
  return {
    isEnabled: isVoiceGroupCallsEnabled,
    sources: localSources,
    bridge: (leg, session) => {
      if (leg.hostId !== LOCAL_GROUP_HOST_ID) throw new Error('remote legs are not wired yet');
      return localBridge(session);
    },
    reserve: () => {
      if (isOtherVoiceBusy()) return null;
      const release = reserveVoiceCall();
      // A call ends any voice test first: never two billed sessions at once.
      if (release) void stopVoiceSample();
      return release;
    },
  };
}

let coordinator: GroupCallCoordinator | null = null;
let depsOverride: GroupCallDeps | undefined;

export function groupCallCoordinator(): GroupCallCoordinator {
  coordinator ??= new GroupCallCoordinator(depsOverride ?? productionGroupCallDeps());
  return coordinator;
}

/** Experimental settings were saved: a group call ends if voice or group calls were turned off. */
export async function onGroupCallSettingsChanged(): Promise<void> {
  await coordinator?.settingsChanged();
}

/** Tests only. */
export function _setGroupCallDepsForTesting(deps?: GroupCallDeps): void {
  depsOverride = deps;
  coordinator = null;
}
