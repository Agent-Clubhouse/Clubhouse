/**
 * Registers the chat drivers that ship with Clubhouse. Registering a driver
 * only makes chat available: an agent still runs in the terminal unless the
 * experimental Chat flag is on and its provider (or the agent) is set to Chat
 * (chat-spawn.ts).
 */

import { app } from 'electron';
import type { ChatDriver, ChatDriverId } from '../../../shared/chat';
import { ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import { getLogDir } from '../../telemetry/local-control';
import { appLog } from '../log-service';
import { registerChatDriver } from './chat-drivers';

export interface BuiltinChatDriverOptions {
  /**
   * Register the Antigravity ACP driver. Pass the same value the Antigravity
   * provider was registered with (its experimental flag), so the driver never
   * exists without its provider.
   */
  antigravity?: boolean;
  /** Clubhouse's own log folder, for the driver's per-launch `--log-file`. Default: the local log folder. */
  logDir?: string;
  /** The app version, sent as the ACP client version. Default: the running app's. */
  clientVersion?: string;
}

/**
 * Registers a driver by its static `id` and `provider` and loads its transport
 * chunk on first `probe()` or `start()`. If loading fails, the cached promise
 * clears so a later call can retry.
 */
export function lazyChatDriver(
  id: ChatDriverId,
  provider: string,
  load: () => Promise<ChatDriver>,
): ChatDriver {
  let pending: Promise<ChatDriver> | null = null;
  const resolve = (): Promise<ChatDriver> => {
    if (!pending) {
      pending = Promise.resolve().then(load).catch((err) => {
        pending = null;
        throw err;
      });
    }
    return pending;
  };
  return {
    id,
    provider,
    probe: (binaryPath, env, opts) => resolve().then((d) => d.probe(binaryPath, env, opts)),
    start: (opts) => resolve().then((d) => d.start(opts)),
  };
}

/** Call once at startup, next to registerBuiltinProviders(). Returns an unregister for tests. */
export function registerBuiltinChatDrivers(options: BuiltinChatDriverOptions = {}): () => void {
  const { antigravity, logDir, clientVersion } = options;
  const unregister = [
    // Claude: the Agent SDK driver.
    registerChatDriver(lazyChatDriver('claude_agent_sdk', 'claude-code', async () => {
      const { ClaudeChatDriver } = await import(/* webpackChunkName: "chat-driver-claude" */ '../../chat/claude');
      return new ClaudeChatDriver({
        log: (level, message, meta) => appLog('core:chat', level, message, { meta }),
      });
    })),
    // Codex: app-server v2.
    registerChatDriver(lazyChatDriver('codex_app_server', 'codex-cli', async () => {
      const { CodexChatDriver } = await import(/* webpackChunkName: "chat-driver-codex" */ '../../orchestrators/adapters/codex-chat-driver');
      return new CodexChatDriver({
        onLog: (level, message, meta) => appLog('core:chat:codex', level, message, meta && { meta }),
      });
    })),
    // Copilot: the SDK driver.
    registerChatDriver(lazyChatDriver('copilot_sdk', 'copilot-cli', async () => {
      const { CopilotSdkChatDriver } = await import(/* webpackChunkName: "chat-driver-copilot" */ '../../chat/copilot/driver');
      return new CopilotSdkChatDriver({
        log: (level, message, meta) => appLog('core:chat:copilot', level, message, meta && { meta }),
      });
    })),
    // Antigravity: agy acp, only alongside its experimental provider (#3797).
    ...(antigravity ? [registerChatDriver(lazyChatDriver('antigravity_acp', ANTIGRAVITY_PROVIDER_ID, async () => {
      const { createAntigravityAcpDriver } = await import(/* webpackChunkName: "chat-driver-antigravity" */ '../../chat/antigravity/driver');
      return createAntigravityAcpDriver({
        logDir: logDir ?? getLogDir(),
        clientVersion: clientVersion ?? app.getVersion(),
        log: (level, message, meta) => appLog('core:chat:antigravity', level, message, meta && { meta }),
      });
    }))] : []),
  ];
  return () => unregister.forEach((u) => u());
}
