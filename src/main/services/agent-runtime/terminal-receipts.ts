/**
 * Tells a sender whether a terminal agent got its message. Only the CLI's own evidence naming that text counts:
 * the prompt its hook reports as taken (Copilot), or its session record (Claude, Codex). What the screen shows,
 * and when anything happened, never confirms.
 */
import * as fsp from 'fs/promises';
import type { MessageReceipt } from '../../../shared/chat';
import { getProvider, isHookCapable, isSessionCapable } from '../../orchestrators';
import { cwdKey } from '../../orchestrators/copilot-session-store';
import { agentRegistry } from '../agent-registry';
import { hookTurnState } from '../app-event-bus';
import { onPromptTaken, takenPrompts, type TakenPrompt } from '../hook-prompts';
import { peekHookSessionId } from '../hook-session-ids';
import * as ptyManager from '../pty-manager';
import { readTranscriptChunk } from '../transcript-cursor';
import { reportReceipt } from './chat-message-receipts';

/** With nothing named for this long and no turn running, it is doubted. A later confirmation still counts. */
export const TERMINAL_DOUBT_MS = 60_000;
const FIRST_CHECK_MS = 1_000;
const MAX_CHECK_MS = 30_000;
/** How far back a record is read the first time: the message was only just sent. */
const RECORD_TAIL_BYTES = 1024 * 1024;
const MAX_OPEN = 64;

export interface TerminalReceipt {
  /** It may have arrived, but the send failed. Still followed. */
  doubt(): void;
  /** It was never typed: nothing is reported. */
  cancel(): void;
}

export interface FollowOptions {
  /** Evidence from before this proves an earlier message. */
  since?: number;
  /** The message started the run, so its prompt can also hold what Clubhouse put around it. */
  within?: boolean;
}

const open = new Set<() => void>();
const tailStart = (file: string): Promise<number> => fsp.stat(file).then(({ size }) => Math.max(0, size - RECORD_TAIL_BYTES), () => 0);
const plain = (text: string): string => text.replace(/\r\n?/g, '\n').trim();

/** The prompts this terminal's CLI says the agent took, or null when nothing can say that. */
function evidenceFor(agentId: string, since: number): (() => Promise<readonly TakenPrompt[] | null>) | null {
  const registration = agentRegistry.get(agentId);
  const provider = registration && getProvider(registration.orchestrator);
  if (!registration || !provider) return null;
  if (isHookCapable(provider) && provider.promptHookNamesTaken) return async () => takenPrompts(agentId);
  if (!isSessionCapable(provider) || !provider.takenPrompt) return null;
  const cwd = registration.cwd ?? registration.projectPath;
  const cursors = new Map<string, number>();
  const records = async (): Promise<readonly string[] | null> => {
    if (!provider.sessionFilesSince) {
      const sessionId = peekHookSessionId(agentId, provider.id, registration.nonce);
      const file = sessionId && await provider.transcriptPath?.(sessionId, cwd);
      return file ? [file] : [];
    }
    // Nothing says which of the folder's sessions is this agent's, so another agent there makes it a guess.
    for (const [id, other] of agentRegistry.getAllRegistrations()) {
      if (id !== agentId && other.orchestrator === registration.orchestrator && cwdKey(other.cwd ?? other.projectPath) === cwdKey(cwd)) return null;
    }
    return provider.sessionFilesSince(cwd, since);
  };
  return async () => {
    const files = await records();
    if (!files) return null;
    const prompts: TakenPrompt[] = [];
    for (const file of files) {
      for (let more = true; more;) {
        const chunk = await readTranscriptChunk(file, cursors.get(file) ?? await tailStart(file));
        if (!chunk) break;
        cursors.set(file, chunk.cursor);
        more = chunk.more;
        for (const event of chunk.events) {
          const prompt = provider.takenPrompt!(event);
          if (prompt) prompts.push(prompt);
        }
      }
    }
    return prompts;
  };
}

/**
 * Follows one message typed into a terminal, from before it is typed, for as long as that process runs. Reports
 * 'unconfirmed' once it is in doubt and 'confirmed' once the CLI names exactly this text, which can come later.
 */
export function followTerminalMessage(agentId: string, text: string, report: (receipt: MessageReceipt) => void, { since = Date.now(), within = false }: FollowOptions = {}): TerminalReceipt {
  const evidence = evidenceFor(agentId, since);
  const wanted = plain(text);
  if (!evidence || !wanted) {
    reportReceipt(report, 'unconfirmed');
    return { doubt() {}, cancel() {} };
  }
  const process = ptyManager.processIdentity(agentId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  let doubted = false;
  let checking: Promise<void> | undefined;
  let again = false;

  const doubt = (): void => {
    if (ended || doubted) return;
    doubted = true;
    reportReceipt(report, 'unconfirmed');
  };
  const end = (): void => {
    ended = true;
    clearTimeout(timer);
    offPrompt();
    open.delete(giveUp);
  };
  const giveUp = (): void => { doubt(); end(); };
  const check = async (): Promise<void> => {
    // Read first, so what the agent took just before it ended still counts.
    const alive = ptyManager.processIdentity(agentId) === process;
    const prompts = await evidence();
    if (ended) return;
    if (prompts?.some(prompt => prompt.at >= since && (within ? plain(prompt.text).includes(wanted) : plain(prompt.text) === wanted))) {
      end();
      reportReceipt(report, 'confirmed');
    } else if (!prompts || !alive) giveUp();
    else if (Date.now() - since >= TERMINAL_DOUBT_MS && hookTurnState(agentId) !== 'working') doubt();
  };
  const run = (): void => {
    if (ended) return;
    if (checking) { again = true; return; }
    clearTimeout(timer);
    checking = check().catch(() => {
      // telemetry-exempt: an unreadable record proves nothing; it is read again.
    }).finally(() => {
      checking = undefined;
      if (ended) return;
      if (again) { again = false; run(); return; }
      timer = setTimeout(run, Math.min(MAX_CHECK_MS, Math.max(FIRST_CHECK_MS, (Date.now() - since) / 20)));
      timer.unref?.();
    });
  };
  const offPrompt = onPromptTaken(id => { if (id === agentId) run(); });

  open.add(giveUp);
  if (open.size > MAX_OPEN) open.values().next().value!();
  run();
  return { doubt, cancel: end };
}
