import { appLog } from '../log-service';
import { terminalPromptState } from '../terminal-prompt-state';
import { withLocalCausalInput, activateLocalCausalInput } from '../dispatcher-federation-local-work';
import { captureFederationInputs, prepareFederationInputs } from '../dispatcher-federation-context';
/**
 * AgentRuntime over a PTY. Wraps the terminal-specific input path (chunked
 * bracketed paste, provider-timed submit, slash commands, Ctrl-C) that was
 * previously duplicated across MCP tools, shoulder taps, group projects and
 * Annex.
 */

import * as ptyManager from '../pty-manager';
import { getProvider, isSessionCapable } from '../../orchestrators';
import type { OrchestratorProvider, PasteSubmitTiming } from '../../orchestrators';
import { DEFAULT_PASTE_TIMING } from '../../orchestrators/paste-timing';
import { agentRegistry } from '../agent-registry';
import { peekHookSessionId } from '../hook-session-ids';
import * as permissionQueue from '../annex-permission-queue';
import { onAgentExit } from '../agent-exit-broadcast';
import { hookTurnActivity, hookTurnState, onHookTurnChange, HOOK_TURN_STALE_MS } from '../app-event-bus';
import type {
  AgentRuntime,
  ContentBlock,
  MessageReceipt,
  RuntimeSendOptions,
  RuntimeSendResult,
  RuntimeTranscriptSlice,
  RuntimeExitInfo,
  ChatSessionState,
} from '../../../shared/chat';
import { writeChunkedBracketedPaste, submitAfterPaste, sleep } from './pty-input';
import { AgentStoppingError } from './agent-stopping';
import { isSubmitUnconfirmedError, withoutSubmitConfirmation } from './submit-unconfirmed';
import { guardTerminalInput } from './terminal-input-guard';
import { followTerminalMessage } from './terminal-receipts';
import { runAgentWork } from '../launch-gate';

export { DEFAULT_PASTE_TIMING };

/** Flatten content blocks to the text a terminal can receive. Files become their paths. */
export function contentToText(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content;
  return content
    .map((block) => {
      switch (block.type) {
        case 'text': return block.text;
        case 'file': return block.path;
        case 'image': return block.path ?? block.uri ?? '';
        case 'resource': return block.text ?? block.uri;
      }
    })
    .filter((part) => part.length > 0)
    .join('\n');
}

export class PtyAgentRuntime implements AgentRuntime {
  readonly kind = 'pty' as const;

  constructor(readonly agentId: string) {}

  private provider(): OrchestratorProvider | undefined {
    const reg = agentRegistry.get(this.agentId);
    return reg ? getProvider(reg.orchestrator) : undefined;
  }

  private timing(): PasteSubmitTiming {
    return this.provider()?.getPasteSubmitTiming() ?? DEFAULT_PASTE_TIMING;
  }

  isRunning(): boolean {
    return ptyManager.isRunning(this.agentId);
  }

  /** The screen tracker supplies CLI input waits; hooks supply the turn. Unknown may be mid-turn. */
  getTurnState(): ChatSessionState | 'unknown' {
    if (!this.isRunning()) return 'sleeping';
    if (terminalPromptState.isWaiting(this.agentId)) return 'waiting_input';
    if (permissionQueue.listPendingForAgent(this.agentId).length) return 'waiting_permission';
    const turn = hookTurnState(this.agentId);
    return turn === 'working' ? 'running' : turn;
  }

  /** Session states have no unknown, so it reads as idle here. Use getTurnState to ask whether it finished. */
  getState(): ChatSessionState {
    const state = this.getTurnState();
    return state === 'unknown' ? 'idle' : state;
  }

  hasReceivedInput(): boolean {
    return ptyManager.hasReceivedInput(this.agentId);
  }

  getLastActivity(): number | null {
    const ptyAt = ptyManager.getLastActivity(this.agentId);
    const hookAt = hookTurnActivity(this.agentId) ?? null;
    if (ptyAt === null) return hookAt;
    if (hookAt === null) return ptyAt;
    return Math.max(ptyAt, hookAt);
  }

  async sendMessage(content: string | ContentBlock[], opts: RuntimeSendOptions): Promise<RuntimeSendResult> {
    if (opts.beforeInput) {
      const check = opts.beforeInput;
      check();
      const originalProcess = ptyManager.processIdentity(this.agentId);
      opts = { ...opts, beforeInput: () => {
        check();
        if (!originalProcess || ptyManager.processIdentity(this.agentId) !== originalProcess) throw new Error('The terminal process changed before input.');
      } };
    }
    return withLocalCausalInput(this.agentId, opts.taskId, content, () => runAgentWork(this.agentId, () => this.deliverMessage(content, opts)));
  }

  private async deliverMessage(content: string | ContentBlock[], opts: RuntimeSendOptions): Promise<RuntimeSendResult> {
    // A process that is exiting (gracefulKill sent its exit command) would swallow the text.
    if (ptyManager.isStopping(this.agentId)) throw new AgentStoppingError(this.agentId);
    const inputs = captureFederationInputs();
    const rollbackAssignment = await activateLocalCausalInput(this.agentId, inputs);
    const contexts = prepareFederationInputs(this.agentId, inputs);
    const text = contentToText(content);
    const timing = withoutSubmitConfirmation(this.timing(), text);
    // What a person wrote may be the answer itself.
    const beforeInput = opts.source === 'user' ? opts.beforeInput : guardTerminalInput(this.agentId, opts.beforeInput);
    const receipt = opts.onReceipt && followTerminalMessage(this.agentId, text, opts.onReceipt);
    try {
    if (text.includes('\n')) {
      await writeChunkedBracketedPaste(this.agentId, text, timing.chunkSize, timing.chunkDelayMs, timing.postEndMarkerDelayMs, beforeInput);
    } else {
      beforeInput?.();
      ptyManager.write(this.agentId, text);
    }
    if (opts.submit !== false) await submitAfterPaste(this.agentId, timing, beforeInput);
    for (const context of contexts) context?.accepted('prompt');
    return { delivery: 'prompt' };
    } catch (error) {
      // An unconfirmed submit may still have been delivered, so it is not a refusal: its inputs stay
      // pending, which binds them only if a turn does start, and the assignment is kept.
      if (isSubmitUnconfirmedError(error)) {
        for (const context of contexts) context?.accepted('prompt');
        receipt?.doubt();
        throw error;
      }
      receipt?.cancel();
      for (const context of contexts) context?.refused();
      await rollbackAssignment();
      throw error;
    }
  }

  /** `content` is matched against what the CLI says it took since this run started, so nothing else can confirm it. */
  followMission(content: string, onReceipt: (receipt: MessageReceipt) => void): boolean {
    const since = agentRegistry.registeredAt(this.agentId);
    if (since === null) return false;
    followTerminalMessage(this.agentId, content, onReceipt, { since, within: true });
    return true;
  }

  async interrupt(): Promise<void> {
    ptyManager.write(this.agentId, '\x03');
  }

  async stop(opts?: { graceful?: boolean }): Promise<void> {
    if (opts?.graceful === false) {
      ptyManager.kill(this.agentId);
      return;
    }
    ptyManager.gracefulKill(this.agentId, this.provider()?.getExitCommand());
  }

  async clearContext(assertAuthorized?: () => void): Promise<void> {
    const check = this.whileSameProcess(assertAuthorized);
    await this.slashCommand('/clear', check);
    check?.();
    agentRegistry.markConversationStart(this.agentId);
  }

  async compact(assertAuthorized?: () => void): Promise<void> {
    await this.slashCommand('/compact', this.whileSameProcess(assertAuthorized));
  }

  /** `assertAuthorized`, which then also refuses once the terminal that runs now has gone or been replaced. */
  private whileSameProcess(assertAuthorized: (() => void) | undefined): (() => void) | undefined {
    if (!assertAuthorized) return undefined;
    const original = ptyManager.processIdentity(this.agentId);
    return () => {
      assertAuthorized();
      if (!original || ptyManager.processIdentity(this.agentId) !== original || !ptyManager.isRunning(this.agentId)) throw new Error('The original terminal process changed.');
    };
  }

  private async slashCommand(command: string, assertAuthorized?: () => void): Promise<void> {
    const check = guardTerminalInput(this.agentId, assertAuthorized);
    check();
    ptyManager.write(this.agentId, command);
    check();
    ptyManager.write(this.agentId, '\r');
  }

  /** PTY permissions go through the hook-driven queue: option ids are 'allow' or 'deny'. */
  async respondPermission(requestId: string, optionId: string): Promise<void> {
    const decision = optionId === 'allow' ? 'allow' : 'deny';
    const result = permissionQueue.resolvePermissionDetailed(requestId, decision, {
      expectedAgentId: this.agentId,
      source: 'desktop',
    });
    if (result.status !== 'resolved') {
      throw new Error(`Permission ${requestId} could not be resolved: ${result.reason}`);
    }
  }

  async answerQuestion(): Promise<void> {
    throw new Error('Agents in the Terminal view answer questions in the terminal');
  }

  /** The id the CLI printed into the terminal, when the provider can recognise it, or this run's hooks reported. */
  getNativeSessionId(): string | undefined {
    const provider = this.provider();
    if (!provider || !isSessionCapable(provider)) return undefined;
    return provider.extractSessionId(ptyManager.getBuffer(this.agentId) ?? '')
      ?? peekHookSessionId(this.agentId, provider.id, agentRegistry.get(this.agentId)?.nonce);
  }

  /** Observe every source used by getTurnState; no periodic terminal/status reads. */
  onStateChange(listener: (state: ChatSessionState) => void): () => void {
    let previous = this.getTurnState();
    let active = true;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const changed = (agentId: string): void => {
      if (!active || agentId !== this.agentId) return;
      clearTimeout(expiry);
      const next = this.getTurnState();
      if (next !== previous) {
        previous = next;
        try { listener(next === 'unknown' ? 'idle' : next); }
        catch { appLog('core:annex', 'warn', 'Terminal state subscriber failed'); /* telemetry-exempt: logged via appLog; a failing subscriber must not stop the others */ }
      }
      const activity = hookTurnActivity(this.agentId);
      if (active && activity !== undefined && hookTurnState(this.agentId) === 'working') {
        expiry = setTimeout(() => changed(this.agentId), Math.max(1, activity + HOOK_TURN_STALE_MS - Date.now()));
        expiry.unref?.();
      }
    };
    const off = [onAgentExit(changed), onHookTurnChange(changed),
      terminalPromptState.onChange(changed), permissionQueue.onChange(() => changed(this.agentId))];
    changed(this.agentId);
    return () => { active = false; clearTimeout(expiry); off.forEach(stop => stop()); };
  }

  onExit(listener: (info: RuntimeExitInfo) => void): () => void {
    return onAgentExit((agentId, exitCode) => {
      if (agentId === this.agentId) listener({ reason: 'process_exit', exitCode });
    });
  }

  async readTranscript(opts?: { tail?: number }): Promise<RuntimeTranscriptSlice> {
    const buffer = ptyManager.getBuffer(this.agentId) ?? '';
    const text = opts?.tail ? buffer.split('\n').slice(-opts.tail).join('\n') : buffer;
    return { kind: 'pty', text };
  }
}

// Re-exported for call sites that still need a bare delay (e.g. send_file).
export { sleep };
