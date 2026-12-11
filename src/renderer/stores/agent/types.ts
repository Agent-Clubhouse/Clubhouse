import type { AccessLevel } from '../../../shared/agent-access';
import {
  Agent,
  AgentDeleteMode,
  AgentSleepInfo,
  AgentStatus,
  AgentDetailedStatus,
  AgentHookEvent,
  DurableAgentConfig,
  DeleteResult,
  HelperDeleteChoice,
} from '../../../shared/types';

/** A quick agent from a template (#2893), with this launch's part changes (#2928). */
export interface QuickSpawnOptions {
  managedTemplateId?: string;
  fallbackAccess?: AccessLevel;
  addParts?: string[];
  removeParts?: string[];
}

export type DeleteMode = AgentDeleteMode;

export interface AgentUISlice {
  activeAgentId: string | null;
  agentSettingsOpenFor: string | null;
  deleteDialogAgent: string | null;
  /** Agent ID that should be prompted for a session name (set on quit if setting enabled) */
  sessionNamePromptFor: string | null;
  projectActiveAgent: Record<string, string | null>;
  /**
   * Bumped each time an agent is chosen (setActiveAgent, openAgentSettings),
   * not when a project switch restores its last agent. The sidebar reveals a
   * helper folded under its parent only on a bump (#2231).
   */
  agentSelectionSeq: number;
  setActiveAgent: (id: string | null, projectId?: string) => void;
  restoreProjectAgent: (projectId: string) => void;
  openAgentSettings: (agentId: string) => void;
  closeAgentSettings: () => void;
  openDeleteDialog: (agentId: string) => void;
  closeDeleteDialog: () => void;
  setSessionNamePrompt: (agentId: string | null) => void;
}

export interface AgentBackupInfo {
  backupAgentCount: number;
  currentCount: number;
  missingNames: string[];
  projectId: string;
  projectPath: string;
}

export interface AgentCrudSlice {
  agents: Record<string, Agent>;
  /** Projects whose first read of agents is still in flight (#4460): show "loading", not "none". */
  loadingAgentLists: Record<string, true>;
  /** Set when a backup has more agents than current — signals the UI to offer recovery */
  pendingRecovery: AgentBackupInfo | null;
  removeAgent: (id: string) => void;
  renameAgent: (id: string, newName: string, projectPath: string) => Promise<void>;
  updateAgent: (
    id: string,
    updates: { name?: string; color?: string; icon?: string | null; emoji?: string | null },
    projectPath: string,
  ) => Promise<void>;
  reorderAgents: (projectPath: string, orderedIds: string[]) => Promise<void>;
  loadDurableAgents: (projectId: string, projectPath: string) => Promise<void>;
  /**
   * Settles once this project's first load has its rows, live statuses and
   * icons in the store, or has failed. Joins that load, or starts it.
   */
  whenDurableAgentsLoaded: (projectId: string, projectPath: string) => Promise<void>;
  /** Re-read loaded agents' display fields and unfinished creation status. */
  syncDurableDisplay: (projectPath: string) => Promise<void>;
  /**
   * Add a project's durable agents that are missing from the store and drop
   * ones whose config is gone, after a change made elsewhere (an MCP tool,
   * an Action, another window) (#3183).
   */
  syncDurableMembership: (projectId: string, projectPath: string) => Promise<void>;
  restoreFromBackup: (projectId: string, projectPath: string) => Promise<number>;
  dismissRecovery: () => void;
}

export interface AgentLifecycleSlice {
  /** Track agents that were user-cancelled (not naturally completed) */
  cancelledAgentIds: Record<string, true>;
  spawnQuickAgent: (
    projectId: string,
    projectPath: string,
    mission: string,
    model?: string,
    parentAgentId?: string,
    orchestrator?: string,
    /** Access (#2761): a level, or the legacy Free Agent Mode on/off. Unset uses the parent's quick agent defaults. */
    access?: boolean | AccessLevel,
    pluginMetadata?: Record<string, string>,
    /** Run in this directory instead of the parent's worktree (e.g. retry in the same worktree). */
    cwdOverride?: string,
    /**
     * Clubhouse-managed agents (#2893): start it from this template, with this
     * launch's part changes (#2928). `fallbackAccess` (#2761): the level used
     * when neither `access` nor the parent's quick agent defaults give one. A
     * form passes the app's Default access; plugins pass none, so their agents
     * start at Ask first.
     */
    options?: QuickSpawnOptions,
  ) => Promise<string>;
  spawnDurableAgent: (
    projectId: string,
    projectPath: string,
    config: DurableAgentConfig,
    resume: boolean,
    mission?: string,
  ) => Promise<string>;
  /** `waitForExit`: resolve once the process exited and its session id is saved (restart-with-resume). */
  killAgent: (id: string, projectPath?: string, opts?: { waitForExit?: boolean }) => Promise<void>;
  deleteDurableAgent: (id: string, projectPath: string) => Promise<void>;
  /** Register a placeholder agent in 'creating' state while worktree is set up. Returns temp ID. */
  registerCreatingAgent: (
    projectId: string,
    name: string,
    color: string,
    orchestrator?: string,
    access?: AccessLevel,
  ) => string;
  /** Clear the resuming flag for an agent (called when session replay finishes) */
  clearResuming: (id: string) => void;
  /**
   * Delete the agent in the delete dialog. An agent with helpers (#2224) needs
   * `helperChoice`: dispose them, or keep them as ordinary durable agents.
   */
  executeDelete: (mode: DeleteMode, projectPath: string, helperChoice?: HelperDeleteChoice, previewReference?: string) => Promise<DeleteResult>;
  resumingAgents: Record<string, import('../../features/app/ResumeBanner').ResumeStatus>;
  resumeAgentNames: Record<string, string>;
  /** Why a resume failed, by agent id; shown in the resume banner. */
  resumeErrors: Record<string, string>;
  setResumeStatus: (agentId: string, status: import('../../features/app/ResumeBanner').ResumeStatus, name?: string, error?: string) => void;
  clearResumingAgents: () => void;
}

export interface AgentStatusSlice {
  agentActivity: Record<string, number>; // agentId -> last data timestamp
  agentSpawnedAt: Record<string, number>; // agentId -> spawn timestamp
  agentTerminalAt: Record<string, number>; // agentId -> terminal timestamp
  agentDetailedStatus: Record<string, AgentDetailedStatus>;
  /** Why the agent's last start didn't go as asked (e.g. chat failed and it fell back to the terminal). Cleared on the next wake. */
  agentLaunchFailure: Record<string, string>;
  /** Record why the agent went to sleep (#2104). */
  noteAgentSleep: (id: string, info: AgentSleepInfo) => void;
  /** Remember a launch failure reason; a launch error card shows it instead of the terminal's output. */
  noteLaunchFailure: (id: string, reason: string) => void;
  updateAgentStatus: (
    id: string,
    status: AgentStatus,
    exitCode?: number,
    errorMessage?: string,
    lastOutput?: string,
  ) => void;
  handleHookEvent: (agentId: string, event: AgentHookEvent) => void;
  clearStaleStatuses: () => void;
  recordActivity: (id: string) => void;
  isAgentActive: (id: string) => boolean;
}

export interface AgentIconSlice {
  agentIcons: Record<string, string>; // agentId -> data URL
  pickAgentIcon: (agentId: string, projectPath: string) => Promise<string | null>;
  saveAgentIcon: (agentId: string, projectPath: string, dataUrl: string) => Promise<void>;
  removeAgentIcon: (agentId: string, projectPath: string) => Promise<void>;
  loadAgentIcon: (agent: Agent) => Promise<void>;
}

export type AgentState = AgentUISlice & AgentCrudSlice & AgentLifecycleSlice & AgentStatusSlice & AgentIconSlice;

export type SetAgentState = (
  partial: Partial<AgentState> | ((state: AgentState) => Partial<AgentState> | AgentState),
) => void;

export type GetAgentState = () => AgentState;
