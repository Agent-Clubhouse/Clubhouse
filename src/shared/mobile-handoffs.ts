import type { HandoffAgent, HandoffMode, HandoffState, HandoffTarget } from './handoffs';

export const MOBILE_HANDOFF_COMMANDS = ['handoff.offer', 'handoff.respond', 'handoff.cancel'] as const;
export const MOBILE_HANDOFF_CAPABILITY = {
  version: 1, capability: 'mobile-handoffs-v1',
  listPath: '/api/v1/mobile/agents/{agentId}/handoffs',
  targetsPath: '/api/v1/mobile/agents/{agentId}/handoff-targets',
  commands: MOBILE_HANDOFF_COMMANDS, commandPath: '/api/v1/mobile/commands',
  pageSize: 50, refresh: 'poll', targetsAdvisory: true,
} as const;

export interface MobileHandoffView {
  id: string;
  direction: 'incoming' | 'outgoing';
  from: HandoffAgent;
  to: HandoffTarget;
  counterpart: HandoffTarget;
  task: { title: string; brief: string };
  mode: HandoffMode;
  state: HandoffState;
  cancellation_pending: boolean;
  transfer?: { fileCount: number; totalBytes: number };
  blockers: Array<'size_limit'>;
  createdAt: number;
  updatedAt: number;
}

export type MobileHandoffTargetReason = 'self' | 'connection_required' | 'permission_denied' | 'target_unavailable'
  | 'not_receiver' | 'handoff_not_offered' | 'project_mismatch' | 'manifest_unavailable' | 'size_limit';
export interface MobileHandoffChoice {
  value: string;
  label: string;
  available: boolean;
  requiresApproval: boolean;
  reason?: MobileHandoffTargetReason;
}
export interface MobileHandoffTargets {
  offers: MobileHandoffChoice[];
  response?: {
    id: string;
    agents: MobileHandoffChoice[];
    projects: MobileHandoffChoice[];
  };
}
