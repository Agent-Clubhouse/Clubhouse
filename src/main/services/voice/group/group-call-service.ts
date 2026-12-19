/**
 * The app's one group call coordinator (#5189), with its production wiring.
 *
 * - Sources: this computer's Dispatcher, on the voice backend and voice this
 *   computer has selected, offered only while the Dispatcher is on and that
 *   backend's disclosure has been accepted; and each paired computer's
 *   Dispatcher whose catalog said, at the last hosts() read, that it would
 *   take a group leg (group-remote-leg.ts). That computer checks again at the
 *   start, with its own switches.
 * - Add: the live 1:1 call with this computer's Dispatcher is handed over in
 *   place (voice-session-service handOverVoiceSession), only after the new leg
 *   has answered.
 * - Bridge: the existing Dispatcher bridge, run on the leg's gated session.
 *   A group leg never gets a consent arbiter (no spoken approvals), an end-call
 *   handler or the call log: approvals stay taps on host-backed cards, and the
 *   group transcript stays transient.
 * - Admission: the one voice call slot (shared with single calls, voice samples
 *   and paired-device calls). A voice sample still playing is stopped first.
 */
import {
  GROUP_LOCAL_HOST_ID, groupPeerHostId, groupPeerMachine, type GroupCallHosts, type GroupCallUnavailable, type GroupCallUnavailableReason,
} from '../../../../shared/voice-group';
import type { RemoteVoiceAvailabilityResult, RemoteVoiceErrorCode, RemoteVoiceEvent, RemoteVoiceStartResult } from '../../../../shared/voice-remote';
import type { VoiceBrokerGroupCue, VoiceBrokerGroupRelay, VoiceBrokerGroupStart } from '../../../../shared/voice-broker';
import type { VoiceBackend, VoiceBackendSession } from '../backend';
import { redactLiveText } from '../live-redaction';
import { handOverVoiceSession, handoverProviderId, handoverRemainingS, handoverTurns, handoverableVoiceSessionId } from '../voice-handover';
import { createDispatcherPort } from '../dispatcher-port';
import { VoiceDispatcherBridge } from '../dispatcher-bridge';
import { isVoiceDisclosureAccepted } from '../disclosure';
import { availableVoiceBackends, disclosureContextForBackend, selectedVoice, selectedVoiceBackend } from '../voice-backends';
import { isOtherVoiceBusy, notifyVoiceBusyChanged, setGroupVoiceBusy } from '../voice-busy';
import { voiceInstructions } from '../voice-instructions';
import { stopVoiceSample } from '../voice-preview';
import { appLog } from '../../log-service';
import { reserveVoiceCall } from '../voice-reservation';
import { VoiceUsageMeter, type VoiceUsageDeps } from '../usage';
import { AZURE_VOICE_LIVE_PROVIDER_ID, resolveVoicePricingMode } from '../../../../shared/voice';
import { isVoiceAzureEnabled } from '../voice-credentials';
import { registerGroupDispatcherCheck } from './group-call-lifecycle';
import { GroupCallCoordinator, type GroupCallDeps, type GroupDelegationScreen, type GroupLegBridge } from './group-call-coordinator';
import { isVoiceGroupCallsEnabled } from './group-call-flag';
import { localLegSource, type GroupLegSource } from './group-leg';
import { installGroupRemoteTransport, installedGroupRemoteTransport, onGroupRemoteTransportChanged } from './group-remote-transport';
import { remoteCandidate, remoteLegSource, unavailableReasonOf, type RemoteLegPort } from './group-remote-leg';
import { setGroupOfferSource } from './group-offer';

/** This computer, as a group call host. */
export const LOCAL_GROUP_HOST_ID = GROUP_LOCAL_HOST_ID;

/**
 * The paired-call transport, as group calls use it: the one paired-call
 * caller (shared with windows), the owner its group legs go under, and the
 * paired computers. Set by the IPC layer at registration; tests stand in.
 */
export interface GroupRemoteTransport {
  start(owner: number, machine: string, offerSdp: string, resumeOf: undefined, group: VoiceBrokerGroupStart): Promise<RemoteVoiceStartResult>;
  stop(owner: number, sessionId: string): Promise<void>;
  availability(machine: string, capabilities: readonly ('provider_reason' | 'group_call')[]): Promise<RemoteVoiceAvailabilityResult>;
  onEvent(listener: (owner: number, machine: string, event: RemoteVoiceEvent) => void): () => void;
  /** Ruling 6: the verdict on a remote leg's delegation (POST …/group/delegation). Never throws. */
  answerDelegation(owner: number, sessionId: string, delegationId: string, proceed: boolean): Promise<void>;
  /** Phase 3 (#5640): the other Dispatcher's words for a remote leg (POST …/group/relay). Never throws. */
  relay?(owner: number, sessionId: string, relay: VoiceBrokerGroupRelay): Promise<boolean>;
  /** #5640 D2 hand-off: the offer-the-floor cue for a remote leg (POST …/group/cue). Never throws. */
  cue?(owner: number, sessionId: string, cue: VoiceBrokerGroupCue): Promise<boolean>;
  owner: number;
  /** Paired computers: machine key, the name the person gave it, and whether it can be reached now. */
  computers(): Array<{ machine: string; label: string; state: 'connected' | 'offline' | 'unpaired' }>;
}

let remotePortMade: { transport: GroupRemoteTransport; port: RemoteLegPort } | null = null;
/** Paired computers' sources, from the last hosts() read: only those that said they'd take a group leg. */
let remoteSources: GroupLegSource[] = [];

// A new transport: nothing read from the previous one is kept.
onGroupRemoteTransportChanged(() => {
  remotePortMade = null;
  remoteSources = [];
});

/** Install the paired-call transport (group-remote-transport.ts; main does it at startup). */
export function setGroupRemoteTransport(provider: (() => Promise<GroupRemoteTransport>) | null): void {
  installGroupRemoteTransport(provider);
}

function portFor(transport: GroupRemoteTransport): RemoteLegPort {
  if (remotePortMade?.transport === transport) return remotePortMade.port;
  const relayTo = transport.relay?.bind(transport);
  const cueTo = transport.cue?.bind(transport);
  const port: RemoteLegPort = {
    start: (machine, offerSdp, group) => transport.start(transport.owner, machine, offerSdp, undefined, group),
    stop: (sessionId) => transport.stop(transport.owner, sessionId),
    onEvent: (listener) => transport.onEvent((owner, machine, event) => { if (owner === transport.owner) listener(machine, event); }),
    answerDelegation: (sessionId, delegationId, proceed) => transport.answerDelegation(transport.owner, sessionId, delegationId, proceed),
    ...(relayTo && { relay: (sessionId: string, relay: VoiceBrokerGroupRelay) => relayTo(transport.owner, sessionId, relay) }),
    ...(cueTo && { cue: (sessionId: string, cue: VoiceBrokerGroupCue) => cueTo(transport.owner, sessionId, cue) }),
  };
  remotePortMade = { transport, port };
  return port;
}

/** The Add list's reason for a paired computer whose catalog couldn't be read. */
function unreadableReason(code: RemoteVoiceErrorCode): GroupCallUnavailableReason {
  switch (code) {
    case 'not_paired': return 'not_paired';
    case 'not_allowed': return 'not_allowed';
    case 'bad_answer': return 'host_outdated';
    case 'off': return 'voice_not_configured';
    default: return 'host_offline';
  }
}

/**
 * Who can be added now, and who can't and why: this computer's Dispatcher and
 * every paired computer's, each read fresh. Paired computers that would take
 * a group leg become the sources prepare/prepareAdd pick from.
 */
export async function groupCallHosts(): Promise<GroupCallHosts> {
  const coordinator = groupCallCoordinator();
  if (!isVoiceGroupCallsEnabled()) { remoteSources = []; return { eligible: [], unavailable: [] }; }
  const inCall = coordinator.hostsInCall();
  // The live 1:1 call's Dispatcher is this computer's: it is on the call already.
  if (!coordinator.active && handoverableVoiceSessionId() !== null) inCall.add(GROUP_LOCAL_HOST_ID);
  const eligible: GroupCallHosts['eligible'] = [];
  const unavailable: GroupCallUnavailable[] = [];
  const local = localSources()[0];
  if (local && inCall.has(GROUP_LOCAL_HOST_ID)) unavailable.push({ hostId: GROUP_LOCAL_HOST_ID, label: local.candidate.label, reason: 'already_in_call' });
  else if (local) eligible.push({ ...local.candidate });
  else unavailable.push({ hostId: GROUP_LOCAL_HOST_ID, label: localLabel(), reason: inCall.has(GROUP_LOCAL_HOST_ID) ? 'already_in_call' : 'voice_not_configured' });

  const remoteTransport = installedGroupRemoteTransport();
  const transport = remoteTransport ? await remoteTransport().catch((err: unknown): null => {
    // telemetry-exempt: logged by kind; with no transport, only this computer's Dispatcher is listed.
    appLog('voice:group', 'warn', 'group call hosts: paired computers unreadable', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    return null;
  }) : null;
  const found: GroupLegSource[] = [];
  if (transport) {
    const port = portFor(transport);
    const rows = await Promise.all(transport.computers().map(async (computer) => {
      const hostId = groupPeerHostId(computer.machine);
      if (inCall.has(hostId)) return { unavailable: { hostId, label: computer.label, reason: 'already_in_call' as const } };
      if (computer.state === 'unpaired') return { unavailable: { hostId, label: computer.label, reason: 'not_paired' as const } };
      if (computer.state === 'offline') return { unavailable: { hostId, label: computer.label, reason: 'host_offline' as const } };
      const read = await transport.availability(computer.machine, ['provider_reason', 'group_call']).catch((err: unknown): RemoteVoiceAvailabilityResult => {
        // telemetry-exempt: logged by kind; the computer is listed as offline.
        appLog('voice:group', 'warn', 'group call hosts: a catalog read failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
        return { ok: false, code: 'unreachable' };
      });
      if (read.ok === false) return { unavailable: { hostId, label: computer.label, reason: unreadableReason(read.code) } };
      const reason = unavailableReasonOf(read.group);
      if (reason || !read.group) return { unavailable: { hostId, label: read.group?.label ?? computer.label, reason: reason ?? 'host_outdated' } };
      return { source: remoteLegSource(computer.machine, remoteCandidate(computer.machine, computer.label, read.group), port, read.group.relay === true, read.group.offerFloor === true) };
    }));
    for (const row of rows) {
      if ('source' in row && row.source) { found.push(row.source); eligible.push({ ...row.source.candidate }); } else if ('unavailable' in row && row.unavailable) unavailable.push(row.unavailable);
    }
  }
  remoteSources = found;
  return { eligible, unavailable };
}

/**
 * Read one paired computer's catalog again, just before an Add (review of
 * #5405, nit 9): its listed destination is replaced by what it says now, or
 * dropped when it would refuse, so the confirmation is checked against it.
 */
async function refreshRemoteSource(hostId: string): Promise<void> {
  const machine = groupPeerMachine(hostId);
  const remoteTransport = installedGroupRemoteTransport();
  if (machine === null || !remoteTransport) return;
  const transport = await remoteTransport();
  const computer = transport.computers().find((c) => c.machine === machine);
  const keep = (source: GroupLegSource | null): void => {
    remoteSources = [...remoteSources.filter((s) => s.candidate.hostId !== hostId), ...(source ? [source] : [])];
  };
  if (!computer || computer.state !== 'connected') { keep(null); return; }
  const read = await transport.availability(machine, ['provider_reason', 'group_call']);
  if (read.ok === false || !read.group || unavailableReasonOf(read.group)) { keep(null); return; }
  keep(remoteLegSource(machine, remoteCandidate(machine, computer.label, read.group), portFor(transport), read.group.relay === true, read.group.offerFloor === true));
}

function localLabel(): string {
  try {
    return createDispatcherPort().displayName() || 'This computer';
  } catch {
    // telemetry-exempt: a label only; the Dispatcher being off is the reason shown.
    return 'This computer';
  }
}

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
    // No greeting and no spoken hang-up on a group leg: the group rules say what it may do.
    instructions: () => voiceInstructions(backend.info, port.displayName(), { greeting: false, hangUp: false }),
    voice: () => selectedVoice(backend.info),
    agentId: () => port.chatAgentId?.() ?? null,
  })];
}

let localBridgeCount = 0;
let adoptingLocalBridge = false;
setGroupVoiceBusy(() => localBridgeCount > 0 || adoptingLocalBridge);

function localBridge(session: VoiceBackendSession, screen?: GroupDelegationScreen): GroupLegBridge {
  const backend = selectedVoiceBackend();
  // No consent, endCall or call options: a group leg never answers an approval and keeps no call log.
  // The screen (ruling 6) judges each delegation on the words the bridge took when it arrived.
  const bridge = new VoiceDispatcherBridge(session, createDispatcherPort(), {
    supportsAnnounce: backend.info.supportsAnnounce,
    supportsCancelSpeech: backend.info.supportsCancelSpeech,
    ...(screen ? { screen } : {}),
  });
  localBridgeCount++;
  adoptingLocalBridge = false;
  notifyVoiceBusyChanged();
  let stopped = false;
  // #5640 D2 hand-off: voice_offer_floor binds through this bridge to the Dispatcher's one open turn.
  return {
    stop: async () => {
      try {
        await bridge.stop();
      } finally {
        if (!stopped) {
          stopped = true;
          localBridgeCount = Math.max(0, localBridgeCount - 1);
          notifyVoiceBusyChanged();
        }
      }
    },
    offerFloor: () => bridge.offerFloor(),
  };
}

/** The backend a leg runs on, by its provider id (the selected one when the id is unknown here). */
function backendInfoOf(providerId: string): VoiceBackend['info'] {
  const found = availableVoiceBackends().find((b) => b.info.id === providerId);
  if (found) return found.info;
  appLog('voice:group', 'warn', 'group call meter: the leg\'s provider is not known here; metered as the selected one');
  return selectedVoiceBackend().info;
}

export function localMeter(providerId: string, onStandbyEnd: () => void, usage: VoiceUsageDeps = {}): VoiceUsageMeter {
  const info = backendInfoOf(providerId);
  // Same provider, pricing and rates as a 1:1 call on the leg's own provider. The group call's quiet end replaces
  // its Clubhouse-side inactivity end, and its standby end too: this leg in standby while the person talks to
  // another participant must not end the whole call. The call-wide quiet end (and the cap) bound it.
  const meter = new VoiceUsageMeter(onStandbyEnd, {
    ...usage,
    providerId: info.id,
    pricingMode: resolveVoicePricingMode(info),
    activePerMin: info.activePerMin,
    standbyPerMin: info.standbyPerMin,
    standbyEndMinutes: Infinity,
  });
  meter.start();
  return meter;
}

export function productionGroupCallDeps(): GroupCallDeps {
  return {
    isEnabled: isVoiceGroupCallsEnabled,
    localDispatcherAvailable: () => createDispatcherPort().available(),
    // Azure Voice Live has its own switch: turning it off ends a call with this computer's Azure leg.
    localProviderEnabled: (providerId) => providerId !== AZURE_VOICE_LIVE_PROVIDER_ID || isVoiceAzureEnabled(),
    // This computer's own leg is metered as a 1:1 call is, so its minutes count in "Voice used today".
    meter: (leg, onStandbyEnd) => (leg.hostId === LOCAL_GROUP_HOST_ID ? localMeter(leg.providerId, onStandbyEnd) : null),
    sources: () => [...localSources(), ...remoteSources],
    refresh: (hostId) => refreshRemoteSource(hostId),
    // A paired computer's leg runs its own Dispatcher bridge there: nothing runs here for it.
    bridge: (leg, session, screen) => (leg.hostId === LOCAL_GROUP_HOST_ID ? localBridge(session, screen) : { stop: async (): Promise<void> => undefined }),
    upgradable: () => {
      const sessionId = handoverableVoiceSessionId();
      return sessionId === null ? null : {
        sessionId, providerId: handoverProviderId(sessionId), turns: () => handoverTurns(sessionId), remainingS: () => handoverRemainingS(sessionId),
      };
    },
    adopt: async (sessionId) => {
      adoptingLocalBridge = true;
      notifyVoiceBusyChanged();
      try {
        const handed = await handOverVoiceSession(sessionId);
        if (!handed) {
          adoptingLocalBridge = false;
          notifyVoiceBusyChanged();
          return null;
        }
        let releasedAdoption = false;
        return {
          session: handed.session,
          turns: handed.turns,
          background: handed.background,
          release: (reason) => {
            if (!releasedAdoption && adoptingLocalBridge) {
              releasedAdoption = true;
              adoptingLocalBridge = false;
              notifyVoiceBusyChanged();
            }
            handed.release(reason);
          },
        };
      } catch (err) {
        // telemetry-exempt: GroupCallCoordinator logs handover failures; clear the adoption guard before rethrowing.
        adoptingLocalBridge = false;
        notifyVoiceBusyChanged();
        throw err;
      }
    },
    redact: (text) => redactLiveText(text),
    reserve: () => (isOtherVoiceBusy() ? null : reserveVoiceCall()),
    // A call ends any voice test first, and opens nothing until it has drained: never two billed sessions at once.
    drainBeforeOpen: () => stopVoiceSample(),
  };
}

let coordinator: GroupCallCoordinator | null = null;
registerGroupDispatcherCheck(onGroupCallDispatcherChanged);
let depsOverride: GroupCallDeps | undefined;

// #5640 D2 hand-off: voice_offer_floor finds this computer's own live leg with the offer on here (none while no call).
setGroupOfferSource('group', () => coordinator?.offerLegs(() => {
  try {
    return createDispatcherPort().chatAgentId?.() ?? null;
  } catch {
    // telemetry-exempt: no Dispatcher chat to name; the tool answers with its one refusal.
    return null;
  }
}) ?? []);

export function groupCallCoordinator(): GroupCallCoordinator {
  coordinator ??= new GroupCallCoordinator(depsOverride ?? productionGroupCallDeps());
  return coordinator;
}

/** Experimental settings were saved: a group call ends if voice or group calls were turned off. */
export async function onGroupCallSettingsChanged(): Promise<void> {
  await coordinator?.settingsChanged();
}

/**
 * This computer's Dispatcher was turned off, its state changed, or an agent
 * exited (its chat may have stopped): a group call with this computer's leg
 * in it ends if the Dispatcher is no longer there to answer it.
 */
export async function onGroupCallDispatcherChanged(): Promise<void> {
  await coordinator?.dispatcherChanged();
}

/** Tests only. */
export function _setGroupCallDepsForTesting(deps?: GroupCallDeps): void {
  depsOverride = deps;
  coordinator = null;
  remoteSources = [];
  remotePortMade = null;
  localBridgeCount = 0;
  adoptingLocalBridge = false;
  notifyVoiceBusyChanged();
}
