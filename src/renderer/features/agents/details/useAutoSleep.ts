import type { Agent } from '../../../../shared/types';
import { normalizeIdleSleep, type AgentIdleSleep } from '../../../../shared/idle-sleep';
import { reportChromeActionFailed } from '../../../chrome/telemetry';
import type { ChatSessionView } from '../../../stores/chatStore';
import { isRemoteProjectId } from '../../../stores/remoteProjectStore';
import { useReadFor } from '../../../hooks/useRead';
import { useChatFlag } from '../chat/chat-flag';
import { useEffectiveOrchestrator } from '../effective-orchestrator';
import { autoSleepSummary, useAppIdleMinutes } from './AutoSleepRow';
import { useDurableConfig } from './useDurableConfig';

export function useAutoSleep(agent: Agent, chat: ChatSessionView | undefined, projectPath: string | undefined) {
  const local = agent.kind === 'durable' && !isRemoteProjectId(agent.projectId) && !!projectPath;
  const { config, loaded, update } = useDurableConfig(local ? projectPath : undefined, agent.id);
  const asleep = agent.status === 'sleeping' || agent.status === 'error';
  const orchestrator = useEffectiveOrchestrator(agent);
  const chatFlag = useChatFlag();
  const appMinutes = useAppIdleMinutes();
  const runtimeMode = config?.runtimeMode;
  // Null leaves the runtime unknown and its control hidden.
  const nextRuntime = useReadFor(
    asleep && local && chatFlag === true, [agent.id, orchestrator],
    () => window.clubhouse.chat.getAgentRuntime(agent.id, orchestrator, { projectPath, starting: true }), null,
    { again: [projectPath, runtimeMode] },
  );
  const runsIn: 'Chat' | 'Terminal' | null = !asleep ? (chat ? 'Chat' : 'Terminal')
    : !local ? null
      : chatFlag === false ? 'Terminal'
        : nextRuntime ? (nextRuntime.chat ? 'Chat' : 'Terminal')
          : runtimeMode === 'chat' ? 'Chat' : runtimeMode === 'terminal' ? 'Terminal' : null;
  const showAutoSleep = local && (asleep ? runsIn === 'Chat' : !!chat);
  const idle = loaded ? normalizeIdleSleep(config?.idleSleep) : null;
  return {
    config, loaded, update, runsIn, showAutoSleep, idle, chatFlag, nextRuntime,
    summary: showAutoSleep && idle !== null ? autoSleepSummary(idle, appMinutes) : null,
    onChange: async (next: AgentIdleSleep) => {
      try {
        await update({ idleSleep: next === 'inherit' ? null : next });
      } catch (err) {
        if (local) {
          reportChromeActionFailed('agent_settings_save', err);
        }
        throw err;
      }
    },
  };
}
