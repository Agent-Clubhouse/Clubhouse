// The .qa.ts suffix excludes this non-suite helper from production tsconfig.json.
import { DISPATCHER_OFF, type DispatcherState } from '../../../../shared/dispatcher-types';
import { DEFAULT_DISPATCHER_PERSONALITY } from '../../../../shared/dispatcher-personality';
import { NO_DISPATCHER_SETUP } from '../../../../shared/dispatcher-setup';
import type { OrchestratorInfo } from '../../../../shared/types';

export const cli = (id: string, displayName: string): OrchestratorInfo =>
  ({ id, displayName, shortName: displayName, capabilities: { permissions: true } }) as unknown as OrchestratorInfo;

export function makeState(over: Partial<DispatcherState> = {}): DispatcherState {
  return {
    ...DISPATCHER_OFF,
    enabled: true,
    flagOn: true,
    savedOn: true,
    offReason: null,
    classic: false,
    running: false,
    agentId: 'disp',
    path: 'dispatcher-folder',
    config: {
      id: 'disp',
      name: 'Rosie',
      color: 'indigo',
      createdAt: 'now',
      orchestrator: 'codex-cli',
      idleSleep: 'never',
      runtimeMode: 'chat',
      access: 'full_access',
      freeAgentMode: true,
    },
    chatAgentId: 'disp-chat',
    chatPath: 'dispatcher-chat-folder',
    chatRunning: false,
    behavior: { level: 'standard', provider: 'codex-cli', auto: { ready: true } },
    models: { byHand: false, chat: null, work: null },
    personality: DEFAULT_DISPATCHER_PERSONALITY,
    setup: NO_DISPATCHER_SETUP,
    ...over,
  };
}
