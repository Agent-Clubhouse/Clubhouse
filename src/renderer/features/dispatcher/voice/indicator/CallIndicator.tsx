/**
 * The cosmic indicator as a call surface mounts it (#5173): the call screen
 * and the pill pass what they already know, and this maps it to the
 * contract's input.
 *
 * State: the Dispatcher's voice heard → speak; a live call otherwise →
 * listen (standby included: it is listening for the person); connecting → gathering;
 * ended → idle. Nothing on a call surface says "thinking" yet, so think is
 * not used here. The level is the Dispatcher's voice, read per frame; the
 * person's microphone level isn't metered on these surfaces, so listening
 * shows a calm inward orbital drift, and a dimmed corona with a rim mic-off
 * badge while muted.
 *
 * The picture is the agent's own cached icon, only if it is a local data or
 * blob URL; otherwise its initials on its colour.
 */
import type { Agent } from '../../../../../shared/types';
import { getAgentColorHex } from '../../../../../shared/name-generator';
import { agentInitials } from '../../../../../shared/agent-avatar';
import { useAgentStore } from '../../../../stores/agentStore';
import { useRemoteProjectStore } from '../../../../stores/remoteProjectStore';
import { lazyView } from '../../../../components/lazy-view';
import type { IndicatorState } from './indicator-state';

/** The drawing code loads with the first call (#4515). Its place stays empty until then, or if it can't load: the call says its state in words. */
export const CosmicIndicatorV3 = lazyView('the call indicator', async () => (await import('../indicator-v3/CosmicIndicatorV3')).CosmicIndicatorV3, null, () => null);

export type CallIndicatorStatus = 'connecting' | 'active' | 'standby' | 'ended';

export function callIndicatorState(status: CallIndicatorStatus, speaking: boolean): IndicatorState {
  if (status === 'connecting') return 'connecting';
  if (status === 'ended') return 'idle';
  return speaking ? 'speak' : 'listen';
}

interface Props {
  agent: Agent | null;
  name: string;
  status: CallIndicatorStatus;
  /** The Dispatcher's voice is heard now. */
  speaking: boolean;
  muted: boolean;
  reducedMotion: boolean;
  /** The Dispatcher's voice level, 0..1, read each frame. */
  getLevel: () => number;
  approvalPending?: boolean;
  className?: string;
}

export function CallIndicator({ agent, name, status, speaking, muted, reducedMotion, getLevel, approvalPending, className }: Props) {
  const storeIcon = useAgentStore((s) => (agent ? s.agentIcons[agent.id] : undefined));
  const remoteIcon = useRemoteProjectStore((s) => (agent ? s.remoteAgentIcons[agent.id] : undefined));
  return (
    <CosmicIndicatorV3
      state={callIndicatorState(status, speaking)}
      muted={muted}
      level={0}
      inputLevel={0}
      getLevel={getLevel}
      reducedMotion={reducedMotion}
      approvalPending={approvalPending}
      picture={storeIcon ?? remoteIcon ?? null}
      initials={agentInitials(name)}
      fallbackColor={getAgentColorHex(agent?.color)}
      className={className}
    />
  );
}
