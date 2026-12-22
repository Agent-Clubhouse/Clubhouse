/**
 * What the renderer needs to pick an agent's view: whether chat runs it now,
 * and which runtime it will use while it is still starting (#2206). A wake
 * resolves the provider, runs the preflight and reads config before the chat
 * start registers, so "is a chat runtime running" alone is false for the
 * first second or two of every chat wake and the pane flashes the terminal.
 */

import { resolveLaunchPlan, type LaunchSettings } from '../../../shared/agent-launch-plan';
import type { AvailableCommand, ChatAgentRuntimeInfo, ChatDriverId, ChatRuntimeSessionMeta } from '../../../shared/chat';
import * as ptyManager from '../pty-manager';
import { getDurableConfig } from '../agent-config';
import { readProjectOrchestrator } from '../agent-registry';
import { getSettings as getChatRuntimeSettings, isChatEnabled } from '../chat-runtime-settings';
import { getPermissionMode } from '../free-agent-settings';
import { appLog } from '../log-service';
import { hasChatStartInFlight } from './chat-spawn';
import { resolveChatDriver } from './chat-drivers';
import { getAgentRuntime, isChatAgent } from './index';
import { chatControls } from '../mobile-control';

export interface AgentRuntimeQuery {
  /** The agent's project, so its durable config (runtime override) can be read. */
  projectPath?: string;
  /** The renderer shows the agent as starting (creating, spawning or waking). */
  starting?: boolean;
}

const DEFAULT_PROVIDER = 'claude-code';

/** The launch plan's preferred chat driver for this CLI (#5462). Ask only with Chat on. */
function preferredChatDriver(orchestrator: string): ChatDriverId | undefined {
  return resolveLaunchPlan(null, {
    request: { kind: 'durable', orchestrator },
    chatEnabled: true,
    providerRuntime: getChatRuntimeSettings(),
    legacyPermissionMode: 'auto', // Only decides access, which isn't read here.
  }).runtime.driver;
}

export async function getAgentRuntimeInfo(agentId: string, provider: string | undefined, query: AgentRuntimeQuery = {}): Promise<ChatAgentRuntimeInfo> {
  // With Chat off nothing can start in it, so there's no switch to offer.
  const providerId = provider || DEFAULT_PROVIDER;
  const chatAvailable = isChatEnabled() && !!resolveChatDriver(providerId, preferredChatDriver(providerId));
  const live = isChatAgent(agentId);
  if (live) {
    const session = liveSessionMeta(agentId);
    return { chat: true, live, chatAvailable, ...(session && { session }) };
  }
  if (hasChatStartInFlight(agentId)) return { chat: true, live, chatAvailable };
  // A running terminal answers it, including a chat start that fell back.
  if (!query.starting || !query.projectPath || ptyManager.isRunning(agentId)) return { chat: false, live, chatAvailable };
  return { chat: await willStartInChat(agentId, query.projectPath), live, chatAvailable };
}

/**
 * The launch plan's preview of the agent's next start (#5462): the saved CLI,
 * else the project's, else the app default. It reads only: nothing is probed,
 * so a managed lane, which no one has admitted here, is never shown in chat.
 */
async function willStartInChat(agentId: string, projectPath: string): Promise<boolean> {
  try {
    const config = await getDurableConfig(projectPath, agentId, { forLaunch: true });
    if (!config) return false;
    const projectOrchestrator = config.orchestrator ? undefined : await readProjectOrchestrator(projectPath);
    const chatEnabled = isChatEnabled();
    const settings: LaunchSettings = {
      request: { kind: 'durable' },
      mode: 'preview',
      projectOrchestrator,
      chatEnabled,
      providerRuntime: chatEnabled ? getChatRuntimeSettings() : {}, // Not read with Chat off.
      legacyPermissionMode: getPermissionMode(projectPath),
    };
    // This passive view hint doesn't resolve the live parent's helper ceiling; a provider's policy refusals still apply.
    const record = config.parentAgentId ? { ...config, parentAgentId: undefined } : config;
    // The plan names the CLI and driver; whether that driver exists decides if chat can start.
    const preference = resolveLaunchPlan(record, settings);
    const driver = resolveChatDriver(preference.orchestrator.value, preference.runtime.driver);
    return resolveLaunchPlan(record, settings, { chatCandidates: driver ? [driver.id] : [] }).runtime.willUseChat;
  } catch (err) {
    // telemetry-exempt: a read-only view hint; the spawn reads the same config and reports its own failure.
    appLog('core:chat', 'warn', 'Could not read the agent config to pick its runtime', {
      meta: { agentId, error: err instanceof Error ? err.message : String(err) },
    });
    return false;
  }
}

/**
 * The running session's capabilities, level, pickers and slash commands, as
 * main holds them. A history page read from the end can start after the
 * session's start, which alone carries them; without these the composer
 * refuses pasted images and the level reads Unknown.
 */
export function liveSessionMeta(agentId: string): ChatRuntimeSessionMeta | undefined {
  const runtime = getAgentRuntime(agentId);
  const sessionId = runtime?.kind === 'chat' ? runtime.getSessionId?.() : undefined;
  if (!runtime || !sessionId) return undefined;
  const events = runtime.getSessionControlEvents?.() ?? [];
  const capabilities = runtime.getCapabilities?.() ?? null;
  const controls = chatControls(events, capabilities ?? undefined);
  let commands: AvailableCommand[] = [];
  for (const e of events) if (e.type === 'commands_available') commands = e.data.commands ?? [];
  return {
    sessionId,
    capabilities,
    level: controls.level,
    levelNames: controls.levelNames,
    model: controls.model,
    models: controls.models,
    efforts: controls.efforts,
    commands,
  };
}
