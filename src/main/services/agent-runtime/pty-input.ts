/**
 * PTY input helpers: chunked bracketed paste and paste-then-submit with
 * provider-specific timing. Used by the PTY agent runtime; previously lived
 * in clubhouse-mcp/tools/agent-tools.ts (still re-exported there).
 */

import * as ptyManager from '../pty-manager';
import type { PasteSubmitTiming } from '../../orchestrators';
import { AgentStoppingError } from './agent-stopping';
import { hookTurnState, onAppEvent, reportsPromptHooks } from '../app-event-bus';
import { appLog } from '../log-service';
import { SubmitUnconfirmedError, withoutSubmitConfirmation } from './submit-unconfirmed';
import { guardTerminalInput, TypedNotSubmittedError } from './terminal-input-guard';

export { SubmitUnconfirmedError, isSubmitUnconfirmedError, withoutSubmitConfirmation } from './submit-unconfirmed';

/** Resolves true once this agent reports a submitted prompt, or false after `ms`. */
function watchPromptSubmitted(agentId: string): { wait(ms: number): Promise<boolean>; stop(): void } {
  let seen = false;
  let wake: (() => void) | undefined;
  const stop = onAppEvent((event) => {
    if (event.type !== 'turn.started' || event.agentId !== agentId || !event.prompt) return;
    seen = true; wake?.();
  });
  return {
    stop,
    wait: (ms) => seen ? Promise.resolve(true) : new Promise((resolve) => {
      const timer = setTimeout(() => { wake = undefined; resolve(seen); }, ms);
      wake = () => { clearTimeout(timer); wake = undefined; resolve(true); };
    }),
  };
}

/** Sleep helper for async delays. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Write multi-line content to a PTY using chunked bracketed paste.
 *
 * Sends the bracketed paste start marker, then the body (optionally in
 * chunks with delays between them), then the end marker.
 *
 * Small delays are ALWAYS inserted after the start marker and before the
 * end marker to prevent race conditions where the CLI hasn't entered or
 * exited paste mode before content/markers arrive.  This applies to all
 * providers, not just slow CLIs.
 *
 * When chunkSize is set and the body exceeds it, the body is split into
 * chunks with `chunkDelayMs` between each write.
 *
 * A dedicated `postEndMarkerDelayMs` is inserted AFTER the end marker to
 * give the CLI time to exit paste mode before any subsequent writes (like
 * an Enter keystroke).  Without this, `\r` can be folded into the paste.
 */
/** Default post-end-marker delay (ms) so CLIs exit bracketed-paste mode before Enter arrives. */
export const DEFAULT_POST_END_MARKER_DELAY_MS = 150;

export async function writeChunkedBracketedPaste(
  agentId: string,
  body: string,
  chunkSize?: number,
  chunkDelayMs = 30,
  postEndMarkerDelayMs = DEFAULT_POST_END_MARKER_DELAY_MS,
  beforeInput?: () => void,
): Promise<void> {
  beforeInput?.();
  ptyManager.write(agentId, '\x1b[200~');
  let started = true;
  try {
    // Always delay after start marker so the CLI can enter paste mode
    await sleep(chunkDelayMs);

    if (!chunkSize || body.length <= chunkSize) {
      beforeInput?.();
      ptyManager.write(agentId, body);
    } else {
      for (let offset = 0; offset < body.length; offset += chunkSize) {
        if (offset > 0) await sleep(chunkDelayMs);
        beforeInput?.();
        ptyManager.write(agentId, body.slice(offset, offset + chunkSize));
      }
    }

    // Always delay before end marker so the last write is fully processed
    await sleep(chunkDelayMs);

    beforeInput?.();
    ptyManager.write(agentId, '\x1b[201~');
    started = false;
  } finally {
    // Always close bracketed-paste mode if aborted mid-paste so subsequent
    // keystrokes do not fold into a half-written paste; never send Enter.
    if (started) ptyManager.write(agentId, '\x1b[201~');
  }

  // Delay AFTER end marker so the CLI can exit paste mode before \r arrives
  await sleep(postEndMarkerDelayMs);
}

/**
 * Wait until the agent's PTY buffer length is unchanged for `quiescenceMs`,
 * or until `maxWaitMs` elapses (whichever comes first).
 *
 * Used to detect when a TUI like GitHub Copilot CLI has finished rendering
 * its paste-preview UI before sending the submit Enter.  GHCP's preview
 * render time varies with network latency; a fixed sleep races against it,
 * causing the `\r` to be folded into the bracketed paste and swallowed.
 *
 * Returns `quiet: true` if the buffer settled, `quiet: false` if maxWait
 * fired first.  Either way the caller should proceed — quiet:false just
 * means we gave up waiting and will fall back to the existing retry logic.
 */
export async function waitForBufferQuiescence(
  agentId: string,
  options: { quiescenceMs: number; maxWaitMs: number; pollMs?: number },
): Promise<{ quiet: boolean; waitedMs: number }> {
  const pollMs = options.pollMs ?? 50;
  const startTs = Date.now();
  let lastLen = ptyManager.getBuffer(agentId)?.length ?? 0;
  let lastChangeTs = startTs;

  while (Date.now() - startTs < options.maxWaitMs) {
    await sleep(pollMs);
    const cur = ptyManager.getBuffer(agentId)?.length ?? 0;
    if (cur !== lastLen) {
      lastLen = cur;
      lastChangeTs = Date.now();
    } else if (Date.now() - lastChangeTs >= options.quiescenceMs) {
      return { quiet: true, waitedMs: Date.now() - startTs };
    }
  }
  return { quiet: false, waitedMs: Date.now() - startTs };
}

/**
 * Submit content that was just pasted into an agent's PTY.
 *
 * Sends `\r` (Enter) with provider-specific delays and buffer health checks.
 * If the first Enter doesn't trigger processing (buffer doesn't grow), a
 * second Enter is sent as a retry — some CLIs show a paste preview that
 * requires Enter to accept before another Enter actually submits.
 *
 * When `timing.quiescenceMs` is set, the fixed `initialDelayMs` and
 * `retryDelayMs` sleeps are replaced with quiescence waits capped at those
 * values.  This addresses GitHub Copilot CLI's variable paste-preview
 * render time — a fixed 1200ms delay races against network jitter and
 * causes the `\r` to be folded into the paste payload (then ignored).
 *
 * Resolves true only when the CLI reported a prompt as submitted; false when nothing was checked. Its hook
 * doesn't say which prompt, so one submitted by someone else at that moment counts too.
 */
export async function submitAfterPaste(
  agentId: string,
  timing: PasteSubmitTiming,
  beforeInput?: () => void,
): Promise<boolean> {
  // Only a turn known to have ended confirms: mid-turn input queues and reports later, and a turn
  // silent for a long tool, a permission or a question reads as unknown, where a second Enter could answer it.
  const confirm = timing.confirmSubmit && reportsPromptHooks(agentId) && hookTurnState(agentId) === 'idle' ? timing.confirmSubmit : undefined;
  const watch = confirm && watchPromptSubmitted(agentId);
  try {
    await submitAfterPasteSteps(agentId, timing, beforeInput, watch && confirm ? { watch, ...confirm } : undefined);
    return !!(watch && confirm);
  } finally { watch?.stop(); }
}

async function submitAfterPasteSteps(
  agentId: string,
  timing: PasteSubmitTiming,
  beforeInput: (() => void) | undefined,
  confirm: { watch: ReturnType<typeof watchPromptSubmitted>; firstWaitMs: number; finalWaitMs: number } | undefined,
): Promise<void> {
  const { quiescenceMs, quiescencePollMs: pollMs } = timing;
  /** Until the screen is quiet, for at most `maxWaitMs`; all of it for a CLI with no quiescence timing. */
  const settle = (maxWaitMs: number): Promise<unknown> =>
    quiescenceMs ? waitForBufferQuiescence(agentId, { quiescenceMs, maxWaitMs, pollMs }) : sleep(maxWaitMs);
  /** Enter once more. The first may have submitted the text, so a prompt by now leaves that unknown. */
  const enterAgain = (): void => {
    try { beforeInput?.(); } catch (error) {
      throw error instanceof TypedNotSubmittedError ? new SubmitUnconfirmedError(agentId) : error;
    }
    ptyManager.write(agentId, '\r');
  };
  const bufferBefore = ptyManager.getBuffer(agentId)?.length ?? 0;

  await settle(timing.initialDelayMs);
  beforeInput?.();
  ptyManager.write(agentId, '\r');

  if (confirm) {
    const startedAt = Date.now();
    let attempts = 1;
    let confirmed = await confirm.watch.wait(confirm.firstWaitMs);
    if (!confirmed) {
      // The first Enter may only have accepted the paste preview.
      enterAgain();
      attempts = 2;
      confirmed = await confirm.watch.wait(confirm.finalWaitMs);
    }
    appLog('core:pty', confirmed ? 'info' : 'warn', 'Terminal input submission', {
      meta: { agentId, outcome: confirmed ? 'confirmed' : 'unconfirmed', attempts, elapsedMs: Date.now() - startedAt },
    });
    if (!confirmed) throw new SubmitUnconfirmedError(agentId);
    return;
  }

  await settle(timing.retryDelayMs);
  const bufferAfterFirst = ptyManager.getBuffer(agentId)?.length ?? 0;
  if (bufferAfterFirst > bufferBefore) return; // First Enter worked

  // Second Enter — submit the message
  enterAgain();
  await sleep(timing.finalCheckDelayMs);
}


/**
 * Type one line and press Enter after a fixed delay. Kept byte-for-byte for
 * the call sites that always used it (MCP send_file notifications). Refused
 * while the agent waits for an answer in its terminal.
 */
export async function writeLineThenEnter(agentId: string, line: string, delayMs: number): Promise<void> {
  if (ptyManager.isStopping(agentId)) throw new AgentStoppingError(agentId);
  const check = guardTerminalInput(agentId);
  check();
  ptyManager.write(agentId, line);
  await sleep(delayMs);
  check();
  ptyManager.write(agentId, '\r');
}

/**
 * Group-project inject delivery as it has always worked: a single line is
 * typed with an immediate Enter; multi-line text is pasted and submitted.
 * Refused while the agent waits for an answer in its terminal.
 */
export async function injectPtyText(
  agentId: string,
  text: string,
  timing: PasteSubmitTiming,
  beforeInput?: () => void,
): Promise<void> {
  if (ptyManager.isStopping(agentId)) throw new AgentStoppingError(agentId);
  timing = withoutSubmitConfirmation(timing, text);
  const check = guardTerminalInput(agentId, beforeInput);
  if (text.includes('\n')) {
    await writeChunkedBracketedPaste(agentId, text, timing.chunkSize, timing.chunkDelayMs, DEFAULT_POST_END_MARKER_DELAY_MS, check);
    await submitAfterPaste(agentId, timing, check);
  } else {
    check();
    ptyManager.write(agentId, text);
    check();
    ptyManager.write(agentId, '\r');
  }
}
