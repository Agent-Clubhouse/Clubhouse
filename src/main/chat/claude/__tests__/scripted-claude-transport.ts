/**
 * The Claude CLI side, as normalized transport events (as in
 * claude-driver.conformance.test.ts), scripted by a test. Shared by suites
 * that run the real ChatAgentRuntime and Claude driver, such as voice's.
 * Tests only.
 */
import { AsyncQueue } from '../../../orchestrators/adapters/async-queue';
import type { ClaudeChatEvent, ClaudeChatEventBody } from '../events';
import type { ClaudeTransport, ClaudeUserInput } from '../transport';

export class ScriptedClaudeTransport implements ClaudeTransport {
  readonly kind = 'sdk' as const;
  readonly sent: ClaudeUserInput[] = [];
  readonly sessionId = 'claude-session-1';
  private readonly queue = new AsyncQueue<ClaudeChatEvent>();
  private seq = 0;
  private n = 0;
  get events(): AsyncIterable<ClaudeChatEvent> { return this.queue; }
  emit(body: ClaudeChatEventBody): void { this.queue.push({ ...body, sessionId: this.sessionId, turnId: 0, seq: ++this.seq } as ClaudeChatEvent); }
  async start(): Promise<void> { this.emit({ kind: 'initialized', commands: [], models: [], raw: { claude_code_version: '2.1.300' } }); }
  send(input: ClaudeUserInput): void { this.sent.push(input); }
  respondToPermission(): boolean { return true; }
  async interrupt(): Promise<void> {}
  async setPermissionMode(): Promise<void> {}
  async setModel(): Promise<void> {}
  async setEffort(): Promise<void> {}
  async appliedSettings() { return {}; }
  async close(): Promise<void> { this.queue.finish(); }
  /** The CLI answers the turn it is running and ends it. A queued message's turn opens this way too. */
  answer(text: string): void {
    this.emit({ kind: 'message', messageId: `m${++this.n}`, text });
    this.emit({ kind: 'turn_ended', subtype: 'success', isError: false, stopReason: 'end_turn' } as ClaudeChatEventBody);
  }
  /** The CLI starts a tool. */
  tool(toolCallId: string, name: string, input: Record<string, unknown>): void {
    this.emit({ kind: 'tool_call', toolCallId, name, input } as ClaudeChatEventBody);
  }
}
