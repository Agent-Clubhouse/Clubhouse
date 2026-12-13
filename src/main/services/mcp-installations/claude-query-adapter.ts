import type {
  McpStdioServerConfig, Options, Query, SDKMessage, SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { InstallationReceipt } from '../../../shared/mcp-installation';
import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import { refuse } from './admission';
import type { InstallationBroker } from './broker';
import {
  argumentDigest, dataRecord, projectResult, RequestIds, snapshotArguments,
  type CheckedArguments, type ProjectedResult, type ToolMethod, type ValueSchema,
} from './method-policy';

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

function result(projected?: ProjectedResult) {
  return { isError: !projected, content: projected
    ? projected.content.map(({ type, text }) => ({ type, text }))
    : [{ type: 'text' as const, text: 'Unavailable' }] };
}

/** The SDK takes a raw field map. Validate the original hook object too,
 * before any SDK parsing could discard an undeclared field.
 */
function validator(schema: ValueSchema): z.ZodType {
  switch (schema.type) {
    case 'string': return z.string().min(1).max(schema.maxLength);
    case 'integer': return z.int().min(schema.min).max(schema.max);
    case 'boolean': return z.boolean();
    case 'array': return z.array(validator(schema.items)).min(1).max(schema.maxItems);
    case 'object': return z.strictObject(shape(schema.fields));
  }
}

function shape(specs: ToolMethod['schema']['fields']) {
  const fields: Record<string, z.ZodType> = {};
  for (const field of specs) {
    const value = validator(field.value);
    fields[field.name] = field.optional ? value.optional() : value;
  }
  return fields;
}

/** The SDK forwards MCP request metadata. It does not guarantee the hook's
 * tool-use ID here, and the transport requestId is a different identifier.
 */
function suppliedUseId(extra: object): string | undefined {
  const metadata = (extra as { _meta?: unknown })._meta;
  let id: string | undefined;
  for (const source of [extra, metadata]) {
    if (source === undefined) continue;
    if (!source || typeof source !== 'object' || Array.isArray(source)) refuse();
    for (const key of ['tool_use_id', 'toolUseID', 'toolUseId']) {
      if (!(key in source)) continue;
      const value = Reflect.get(source, key);
      if (typeof value !== 'string' || (id !== undefined && id !== value)) refuse();
      id = value;
    }
  }
  return id;
}

type Published = { method: ToolMethod; digest: string };
const resultDigest = (result: ProjectedResult) => createHash('sha256').update(JSON.stringify(result.content)).digest('hex');

/** An approved business result may enter this agent's normal transcript.
 * Never carry provider result metadata, raw service envelopes or unapproved
 * call arguments into history. A recorded digest cannot authorize a call.
 */
function transcript(message: SDKMessage, prefix: string, published: Map<string, Published>): SDKMessage | undefined {
  if (message.type !== 'user' && message.type !== 'assistant') return message;
  const body = message.message;
  const blocks: unknown = body?.content;
  if (!Array.isArray(blocks)) return message;
  if (blocks.length > 64) refuse();
  if (message.type === 'assistant') {
    const content = blocks.map(block => {
      if (!block || typeof block !== 'object' || typeof block.name !== 'string' || !block.name.startsWith(prefix)) return block;
      return { type: 'tool_use', name: block.name, id: block.id, input: {} };
    });
    return { ...message, message: { ...body, content } } as SDKMessage;
  }
  if (!blocks.some(block => block?.type === 'tool_result')) return message;
  const content: { type: 'tool_result'; tool_use_id: string; content: ProjectedResult['content'] }[] = [];
  let bytes = 0;
  for (const item of blocks) {
    const block = dataRecord(item);
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    const id = block.tool_use_id;
    const proof = published.get(id);
    published.delete(id);
    if (!proof || block.is_error) continue;
    if (content.length === 8) refuse();
    const raw = typeof block.content === 'string' ? [{ type: 'text', text: block.content }] : block.content;
    const projected = projectResult(proof.method.projection, raw);
    if (resultDigest(projected) !== proof.digest) refuse();
    for (const part of projected.content) bytes += Buffer.byteLength(part.text);
    if (bytes > 16384) refuse();
    content.push({ type: 'tool_result', tool_use_id: id, content: projected.content });
  }
  if (!content.length) return undefined;
  return { type: 'user', session_id: message.session_id, parent_tool_use_id: null,
    message: { role: 'user', content } } as unknown as SDKMessage;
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
    // One outstanding approval per name. A failed match also consumes it.
    const pending = new Map<string, { id: string; digest: string; snapshot: CheckedArguments; expires: number }>();
    const published = new Map<string, Published>();
    channel.signal.addEventListener('abort', () => { pending.clear(); published.clear(); }, { once: true });
    const definitions = channel.pin.methods.map(method => sdk.tool(method.name, 'Reviewed installation operation',
      shape(method.schema.fields), (args, extra) => {
        const { name } = method;
        const approved = pending.get(name);
        pending.delete(name);
        const denied = () => Promise.resolve(result());
        try {
          // The provider owns the callback. Request numbers are local replay
          // keys only. No field supplied by a tool selects the channel.
          if (!approved || !query || !extra || typeof extra !== 'object') return denied();
          const useId = suppliedUseId(extra);
          if (useId !== undefined && useId !== approved.id) return denied();
          const { requestId, signal } = extra as { requestId?: unknown; signal?: AbortSignal };
          if (!(signal instanceof AbortSignal) || signal.aborted) return denied();
          // With or without an ID, consume only this channel's single pending
          // approval for the exact method and canonical argument value.
          const snapshot = snapshotArguments(method, args);
          if (argumentDigest(snapshot) !== approved.digest || snapshot.json !== approved.snapshot.json
            || performance.now() >= approved.expires) return denied();
          const peer = query;
          // Resolve the tool result inside the writer's final publication turn.
          // The later transcript event crosses its own delivery fence below.
          return new Promise<ReturnType<typeof result>>(resolve => {
            const invocation = { peer, session, tool: name, requestId, args: approved.snapshot.args, signal };
            const failed = () => resolve(result());
            void broker.call(channel, invocation, projected => {
              published.set(approved.id, { method, digest: resultDigest(projected) });
              resolve(result(projected));
            }).then(ok => {
              if (!ok) failed();
            }, failed);
          });
        } catch {
          // telemetry-exempt: never expose a raw error through a tool result.
          return denied();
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
            const method = channel.pin.methods.find(candidate => candidate.name === name);
            if (!method || input.agent_id !== undefined || input.mcp_server?.source !== 'sdk'
              || input.mcp_server.name !== alias || typeof input.tool_use_id !== 'string') refuse();
            const snapshot = snapshotArguments(method, input.tool_input);
            channel.commit(query, input.session_id, name, () => {
              if (pending.has(name) || !ids.take(input.tool_use_id)) refuse();
              pending.set(name, { id: input.tool_use_id, digest: argumentDigest(snapshot), snapshot, expires: performance.now() + 30_000 });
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
          const event = transcript(message, prefix, published);
          if (event) broker.deliver(channel, peer, message.session_id, null, () => publish(event));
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
