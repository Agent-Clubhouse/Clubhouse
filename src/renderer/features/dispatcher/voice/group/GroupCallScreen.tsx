/** The group call screen and the add panel, wired to this window's group call (#5189). */
import type { ReactNode } from 'react';
import { useAgentStore } from '../../../../stores/agentStore';
import { useAnnexClientStore } from '../../../../stores/annexClientStore';
import { GROUP_CALL_MAX_PARTICIPANTS } from '../../../../../shared/voice-group';
import { useDispatcherAgentId } from '../../dispatcherStore';
import type { LevelMeterDeps } from '../useAudioLevel';
import { VoiceCallOverlay } from '../VoiceCallOverlay';
import { TRANSCRIPT_MAX_LINES, type TranscriptLine } from '../voice-transcript';
import { useVoiceCallStore, voiceCall } from '../voiceCallStore';
import { GroupCallConfirm } from './GroupCallConfirm';
import { GroupCallView } from './GroupCallView';
import { groupParticipantAgent } from './group-participant-agent';
import { groupCall, present, useGroupCallStore } from './groupCallStore';
import { CALL_NOT_UPDATING } from './group-words';

/** The add list or confirmation, while one is open. Undefined otherwise, so the screen shows as usual. */
export function useGroupAddPanel(on: boolean): ReactNode | undefined {
  const add = useGroupCallStore((s) => s.add);
  if (!on || add.step === 'closed') return undefined;
  return (
    <GroupCallConfirm
      add={add}
      onPick={(hostId) => { void groupCall.pick(hostId); }}
      onConfirm={() => { void groupCall.confirmAdd(); }}
      onCancel={groupCall.cancelAdd}
    />
  );
}

export function GroupCallScreen({ addOn, approvals, levelDeps, reducedMotion }: {
  /** Group calls are on, so more may be added. */
  addOn: boolean;
  approvals?: ReactNode;
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}) {
  const snapshot = useGroupCallStore((s) => s.snapshot);
  const stale = useGroupCallStore((s) => s.stale);
  const notices = useGroupCallStore((s) => s.notices);
  const streams = useGroupCallStore((s) => s.streams);
  const dropped = useGroupCallStore((s) => s.dropped);
  const adding = useGroupCallStore((s) => s.add.step === 'confirm' && (s.add.busy || !!s.add.sent || !!s.add.cancelling));
  const muted = useVoiceCallStore((s) => s.call.muted);
  const micLive = useVoiceCallStore((s) => s.call.micLive);
  const agentId = useDispatcherAgentId();
  const agent = useAgentStore((s) => (agentId ? s.agents[agentId] : undefined)) ?? null;
  const satellites = useAnnexClientStore((s) => s.satellites);
  const addPanel = useGroupAddPanel(addOn);
  if (!snapshot) return null;
  const participantAgents = Object.fromEntries(snapshot.participants.map((p) => [p.id, groupParticipantAgent(p, agent, satellites)]));
  const room = snapshot.participants.filter(present).length < GROUP_CALL_MAX_PARTICIPANTS;
  const onAdd = addOn && room ? () => { void groupCall.toggleAdd(); } : undefined;
  // One Dispatcher left (#5648): the normal call screen, with its one timer and Add, until another joins.
  // Not while an add is in flight, while main still lists a leg backed out of here (it is still being ended),
  // or while a joined/left notice shows (it expires on its own): the group screen says why first.
  // Only while it is live: a paused or connecting one keeps the group screen, so Hang up is never shown as Cancel.
  const onCall = snapshot.participants.filter(present);
  const live = (p: (typeof onCall)[number]) => p.status === 'listening' || p.status === 'waiting' || p.status === 'speaking' || p.status === 'muted';
  if (snapshot.state === 'active' && onCall.length === 1 && live(onCall[0]) && !adding && notices.length === 0) {
    const only = onCall[0];
    const transcript: TranscriptLine[] = snapshot.transcript.slice(-TRANSCRIPT_MAX_LINES)
      .map((line) => ({ id: line.id, speaker: line.participantId === null ? 'person' : 'voice', text: line.text }));
    return (
      <VoiceCallOverlay
        status="active"
        liveAlert={stale ? CALL_NOT_UPDATING : null}
        agent={only.primary ? agent : null}
        name={only.label}
        remote={streams[only.id] ?? null}
        transcript={transcript}
        approvals={approvals}
        micLive={micLive}
        muted={muted}
        onToggleMute={() => voiceCall.setMuted(!muted)}
        onAdd={onAdd}
        addPanel={addPanel}
        onHangUp={voiceCall.hangUp}
        onHide={voiceCall.hide}
        onClose={voiceCall.close}
        levelDeps={levelDeps}
        reducedMotion={reducedMotion}
      />
    );
  }
  return (
    <GroupCallView
      snapshot={{ ...snapshot, participants: snapshot.participants.filter((p) => !dropped.includes(p.id)) }}
      stale={stale}
      notices={notices}
      muted={muted}
      onToggleMute={() => voiceCall.setMuted(!muted)}
      onHangUp={voiceCall.hangUp}
      onHide={voiceCall.hide}
      onTalkTo={(id) => { void groupCall.talkTo(id); }}
      onKeepAsking={(id) => { void groupCall.keepAsking(id); }}
      onAuto={() => { void groupCall.auto(); }}
      onMute={(id, next) => { void groupCall.mute(id, next); }}
      onRemove={(id) => { void groupCall.remove(id); }}
      onInterrupt={() => { void groupCall.interrupt(); }}
      onAdd={onAdd}
      addPanel={addPanel}
      approvals={approvals}
      primaryAgent={agent}
      participantAgents={participantAgents}
      streams={streams}
      levelDeps={levelDeps}
      reducedMotion={reducedMotion}
    />
  );
}
