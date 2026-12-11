/** The group call screen and the add panel, wired to this window's group call (#5189). */
import type { ReactNode } from 'react';
import { useAgentStore } from '../../../../stores/agentStore';
import { useAnnexClientStore } from '../../../../stores/annexClientStore';
import { GROUP_CALL_MAX_PARTICIPANTS } from '../../../../../shared/voice-group';
import { useDispatcherAgentId } from '../../dispatcherStore';
import type { LevelMeterDeps } from '../useAudioLevel';
import { useVoiceCallStore, voiceCall } from '../voiceCallStore';
import { GroupCallConfirm } from './GroupCallConfirm';
import { GroupCallView } from './GroupCallView';
import { groupParticipantAgent } from './group-participant-agent';
import { groupCall, present, useGroupCallStore } from './groupCallStore';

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
  const muted = useVoiceCallStore((s) => s.call.muted);
  const agentId = useDispatcherAgentId();
  const agent = useAgentStore((s) => (agentId ? s.agents[agentId] : undefined)) ?? null;
  const satellites = useAnnexClientStore((s) => s.satellites);
  const addPanel = useGroupAddPanel(addOn);
  if (!snapshot) return null;
  const participantAgents = Object.fromEntries(snapshot.participants.map((p) => [p.id, groupParticipantAgent(p, agent, satellites)]));
  const room = snapshot.participants.filter(present).length < GROUP_CALL_MAX_PARTICIPANTS;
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
      onMute={(id, next) => { void groupCall.mute(id, next); }}
      onRemove={(id) => { void groupCall.remove(id); }}
      onInterrupt={() => { void groupCall.interrupt(); }}
      onAdd={addOn && room ? () => { void groupCall.toggleAdd(); } : undefined}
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
