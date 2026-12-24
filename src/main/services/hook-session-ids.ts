/**
 * Native session ids a CLI reported through its hooks (#3795), for CLIs that
 * print none to the terminal. Antigravity's hook payloads carry
 * `conversationId`. In memory only: the id is saved through the normal session
 * capture when the run ends, like an id scraped from output.
 */

interface Reported {
  provider: string;
  sessionId: string;
  at: number;
  run?: string;
  /** The conversation with this id finished its turn, by its own hooks. */
  idle?: boolean;
  /** A prompt with another id came since this one last reported, so which conversation the run is in isn't known. */
  other?: boolean;
}

/** The run a hook belongs to, and what it says of the turn. */
interface HookRun { id: string; turn?: 'started' | 'running' | 'ended' }

const reported = new Map<string, Reported>();

/**
 * The latest id the agent's hooks reported. Hooks reach the hook server only with that launch's nonce.
 * With `run`, the first id of that run stays, as a CLI started from the agent's shell reports through the same
 * hooks. That one runs inside a turn, so a prompt with a new id between turns is a new conversation (/clear).
 */
export function noteHookSessionId(agentId: string, provider: string, sessionId: string, at = Date.now(), run?: HookRun): void {
  const known = reported.get(agentId);
  if (run && known?.run === run.id) {
    if (known.sessionId === sessionId) {
      if (run.turn) Object.assign(known, { idle: run.turn === 'ended', other: false });
      return;
    }
    if (!known.idle || run.turn !== 'started') {
      if (run.turn === 'started') known.other = true;
      return;
    }
  }
  reported.set(agentId, { provider, sessionId, at, ...(run && { run: run.id, idle: run.turn === 'ended' }) });
}

/**
 * The id reported by `provider`'s hooks since `since` (epoch ms), cleared
 * once read, so a later run never picks up an earlier run's id.
 */
export function takeHookSessionId(agentId: string, provider: string, since: number): string | undefined {
  const entry = reported.get(agentId);
  reported.delete(agentId);
  return entry && entry.provider === provider && entry.at >= since ? entry.sessionId : undefined;
}

/** The id the hooks of the live run `run` (its nonce) reported, unless it may be in another conversation now. Left in place for when the run ends. */
export function peekHookSessionId(agentId: string, provider: string, run: string | undefined): string | undefined {
  const entry = reported.get(agentId);
  return run && entry?.run === run && !entry.other && entry.provider === provider ? entry.sessionId : undefined;
}

/** For tests. */
export function clearHookSessionIds(): void {
  reported.clear();
}
