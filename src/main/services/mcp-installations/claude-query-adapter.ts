import type {
  McpStdioServerConfig, Options, Query, SDKMessage, SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { InstallationReceipt } from '../../../shared/mcp-installation';
import { refuse } from './admission';
import type { InstallationBroker } from './broker';
import { emptyArguments, RequestIds } from './method-policy';

type Sdk = Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'query' | 'createSdkMcpServer' | 'tool'>;

/** Host inputs only. No general options bag, alternate transport or resumption. */
export interface FreshChat {
  readonly launch: InstallationReceipt['launch'];
  readonly signal: AbortSignal;
  readonly prompt: string | AsyncIterable<SDKUserMessage>;
  readonly cwd: string;
  readonly binary: string;
  readonly model: string;
  readonly env: Record<string, string>;
  readonly bridge?: McpStdioServerConfig;
  /** Commit to this session's host sink synchronously. */
  readonly publish: (message: SDKMessage) => void;
}

function result(ok: boolean) {
  return { isError: !ok, content: [{ type: 'text' as const, text: ok ? 'Completed' : 'Unavailable' }] };
}

/** Isolated construction site. The host must keep the production route disabled
 * until the selected build and integrated adapter have been verified together.
 */
export function startInstallationQuery(sdk: Sdk, broker: InstallationBroker, chat: FreshChat) {
  const channel = broker.reserve(chat.launch, chat.signal);
  const { alias, tools, session } = channel.pin;
  const controller = new AbortController();
  let query: Query | undefined;
  const close = channel.close;
  controller.signal.addEventListener('abort', close, { once: true });
  const stop = () => {
    controller.abort();
    try { query?.close(); } catch {
      // telemetry-exempt: channel already closed. SDK errors may contain settings.
    }
  };
  channel.signal.addEventListener('abort', stop, { once: true });
  try {
    const publish = chat.publish;
    const prefix = 'mcp__' + alias + '__';
    const ids = new RequestIds();
    const pending = new Set<string>();
    const definitions = tools.map(name => sdk.tool(name, 'Reviewed installation operation', {}, async (args, extra) => {
      try {
        // The provider owns the callback. Request numbers are local replay
        // keys only. No field supplied by a tool selects the channel.
        if (!pending.delete(name) || !query || !extra || typeof extra !== 'object') return result(false);
        const { requestId, signal } = extra as { requestId?: unknown; signal?: AbortSignal };
        if (!(signal instanceof AbortSignal)) return result(false);
        const peer = query;
        // Resolve the tool result inside the writer's final publication turn.
        // The later transcript event crosses its own delivery fence below.
        return new Promise<ReturnType<typeof result>>(resolve => {
          const invocation = { peer, session, tool: name, requestId, args, signal };
          const failed = () => resolve(result(false));
          void broker.call(channel, invocation, () => resolve(result(true))).then(ok => {
            if (!ok) failed();
          }, failed);
        });
      } catch {
        // telemetry-exempt: never expose a raw error through a tool result.
        return result(false);
      }
    }));
    channel.checkPending();
    const server = sdk.createSdkMcpServer({ name: alias, tools: definitions });
    const options: Options & { mcpServersDelivery: 'argv' } = {
      pathToClaudeCodeExecutable: chat.binary,
      cwd: chat.cwd,
      env: { ...chat.env },
      model: chat.model,
      abortController: controller,
      sessionId: session,
      persistSession: false,
      settingSources: [],
      strictMcpConfig: true,
      tools: [],
      permissionMode: 'dontAsk',
      allowedTools: tools.map(name => prefix + name),
      mcpServersDelivery: 'argv',
      mcpServers: { ...(chat.bridge && { clubhouse: chat.bridge }), [alias]: server },
      hooks: {
        PreToolUse: [{ hooks: [async input => {
          if (input.hook_event_name !== 'PreToolUse' || !input.tool_name.startsWith(prefix)) return {};
          const name = input.tool_name.slice(prefix.length);
          try {
            if (input.agent_id !== undefined || input.mcp_server?.source !== 'sdk'
              || input.mcp_server.name !== alias || !emptyArguments(input.tool_input)) refuse();
            channel.commit(query, input.session_id, name, () => {
              if (pending.has(name) || !ids.take(input.tool_use_id)) refuse();
              pending.add(name);
            });
            return {};
          } catch {
            // telemetry-exempt: a failed hook cannot leave an unused approval.
            pending.delete(name);
            return { decision: 'block' as const, reason: 'Unavailable' };
          }
        }] }],
      },
    };
    const prompt = chat.prompt;
    channel.checkPending();
    query = sdk.query({ prompt, options });
    if (channel.signal.aborted) {
      stop();
      refuse();
    }
    const peer = query;
    const drain = async () => {
      try {
        for await (const message of peer) {
          if (message.type === 'system' && message.subtype === 'init') {
            const matches = message.mcp_servers.filter(s => s.name === alias);
            if (matches.length !== 1 || matches[0].source !== 'sdk' || matches[0].status !== 'connected') refuse();
            channel.bind(peer, message.session_id);
          }
          if (!('session_id' in message)) continue;
          broker.deliver(channel, peer, message.session_id, null, () => publish(message));
        }
      } catch {
        // telemetry-exempt: this boundary reports only the closed session.
        close();
      } finally {
        close();
      }
    };
    // A hung provider cannot keep a retired session open. Expiry bounds the
    // host waiter only. Late emissions still go through the same fence.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cutoff = new Promise<void>(resolve => {
      channel.signal.addEventListener('abort', () => {
        timer = setTimeout(resolve, 5000);
        timer.unref?.();
      }, { once: true });
    });
    const done = Promise.race([drain(), cutoff]).finally(() => clearTimeout(timer));
    return { close, done };
  } catch {
    // telemetry-exempt: SDK setup failures may contain configuration values.
    close();
    refuse();
  }
}
