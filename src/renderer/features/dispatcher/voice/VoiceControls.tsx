import { useEffect, useMemo, type ReactNode } from 'react';
import { useAgentStore } from '../../../stores/agentStore';
import { useChatStore } from '../../../stores/chatStore';
import { CHAT_TRANSCRIPT_TAIL, useChatTranscript } from '../../agents/chat/useChatSession';
import { dispatcherAgentDisplayName, useDispatcherAgentId, useDispatcherStore } from '../dispatcherStore';
import { VoiceCallOverlay, type VoiceCallOverlayProps } from './VoiceCallOverlay';
import type { LevelMeterDeps } from './useAudioLevel';
import { voiceTranscript } from './voice-transcript';
import { useVoiceCallStore, voiceCall } from './voiceCallStore';
import { GroupCallScreen, useGroupAddPanel } from './group/GroupCallScreen';
import { groupCall, useGroupCallStore } from './group/groupCallStore';
import { useVoiceGroupCallsFlag } from './group/useVoiceGroupCallsFlag';

interface Props {
  /**
   * What waits on the person, shown under the avatar on the call screen. The
   * Dispatcher view gives its own approval cards; nothing in voice answers
   * them. `showChat` hides the call screen (the call goes on, in the pill).
   */
  approvals?: (showChat: () => void) => ReactNode;
  /** Told when the call screen comes up or goes, so the view can make what is behind it inert. Keep it stable. */
  onScreenChange?: (up: boolean) => void;
  /** Tests only: the call screen's level meter and Reduce Motion. */
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

/**
 * The Dispatcher view's call screen slot (experimental voice). The call itself
 * belongs to the window (VoiceCallHost, voiceCallStore), not to this view, so
 * leaving the view never ends it (#5158): the call goes on in the pill, and
 * Expand brings this screen back. A call starts from the chat composer's call
 * button (VoiceCallButton, #5161).
 *
 * With group calls on (#5189), a live call has an Add control; once it is a
 * group call this slot shows the group screen instead.
 */
export function VoiceControls({ approvals, onScreenChange, levelDeps, reducedMotion }: Props) {
  useEffect(() => voiceCall.attachView(), []);
  const screen = useVoiceCallStore((s) => s.screen);
  const phase = useVoiceCallStore((s) => s.call.phase);
  const mode = useVoiceCallStore((s) => s.call.mode);
  const remote = useVoiceCallStore((s) => s.call.remote);
  const micLive = useVoiceCallStore((s) => s.call.micLive);
  const muted = useVoiceCallStore((s) => s.call.muted);
  const error = useVoiceCallStore((s) => s.call.error);
  const since = useVoiceCallStore((s) => s.since);
  const ready = useVoiceCallStore((s) => s.ready);
  const chime = useVoiceCallStore((s) => s.chime);
  // Until the group call's first picture arrives, the call screen stays as it was.
  const grouped = useVoiceCallStore((s) => s.grouped);
  const pictured = useGroupCallStore((s) => s.snapshot !== null);
  const groupOn = useVoiceGroupCallsFlag();
  const addPanel = useGroupAddPanel(groupOn && phase === 'live');
  // While the call screen is up, everything behind it is inert: Tab stays on the screen.
  const screenUp = screen === 'shown' || screen === 'ended';
  useEffect(() => { onScreenChange?.(screenUp); }, [screenUp, onScreenChange]);
  // Going away with the screen up (another view opened): what was behind it comes back.
  useEffect(() => () => onScreenChange?.(false), [onScreenChange]);
  if (!screenUp) return null;
  if (grouped && pictured && screen === 'shown') {
    return <GroupCallScreen addOn={groupOn} approvals={approvals?.(voiceCall.hide)} levelDeps={levelDeps} reducedMotion={reducedMotion} />;
  }
  return (
    <CallScreen
      status={screen === 'ended' ? 'ended' : phase === 'starting' ? 'connecting' : mode === 'standby' ? 'standby' : 'active'}
      remote={remote}
      gettingReady={phase === 'live' && !ready && mode !== 'standby'}
      chime={chime}
      onToggleChime={() => voiceCall.setChime(!chime)}
      micLive={micLive}
      muted={muted}
      onToggleMute={() => voiceCall.setMuted(!muted)}
      since={since}
      endedMessage={screen === 'ended' ? error : null}
      approvals={screen === 'shown' ? approvals?.(voiceCall.hide) : undefined}
      onAdd={groupOn && phase === 'live' && screen === 'shown' ? () => { void groupCall.toggleAdd(); } : undefined}
      addPanel={screen === 'shown' ? addPanel : undefined}
      onHangUp={voiceCall.hangUp}
      onHide={voiceCall.hide}
      onClose={voiceCall.close}
      levelDeps={levelDeps}
      reducedMotion={reducedMotion}
    />
  );
}

type CallScreenProps = Omit<VoiceCallOverlayProps, 'agent' | 'name' | 'transcript'> & { since: number };

/** The call screen for this computer's Dispatcher: its avatar and colour, and this call's transcript. */
function CallScreen(props: CallScreenProps) {
  const agentId = useDispatcherAgentId();
  return agentId ? <DispatcherCallScreen agentId={agentId} {...props} /> : <VoiceCallOverlay agent={null} name="Dispatcher" transcript={[]} {...props} />;
}

function DispatcherCallScreen({ agentId, since, ...props }: CallScreenProps & { agentId: string }) {
  const agent = useAgentStore((s) => s.agents[agentId]) ?? null;
  const dispatcher = useDispatcherStore((s) => s.state);
  // The same part of the chat the chat view reads, so showing the call never reloads it.
  useChatTranscript(agentId, CHAT_TRANSCRIPT_TAIL);
  const items = useChatStore((s) => s.agents[agentId]?.items);
  const heard = useVoiceCallStore((s) => s.call.heard);
  const transcript = useMemo(() => voiceTranscript(items, since, heard), [items, since, heard]);
  const name = agent ? dispatcherAgentDisplayName(agent.id, agent.name, dispatcher) : dispatcher?.config?.name || 'Dispatcher';
  return <VoiceCallOverlay agent={agent} name={name} transcript={transcript} {...props} />;
}
