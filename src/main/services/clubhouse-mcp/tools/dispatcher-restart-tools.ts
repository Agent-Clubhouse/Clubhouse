/**
 * restart_dispatcher: the Dispatcher asks to be restarted the way the
 * Restart Dispatcher button does it (startDispatcherFresh('both', …, 'user')).
 * Saved chat and memory stay, and queued messages are held for the new process.
 *
 * It is in the `dispatcher` tool group, so only the running controller is
 * offered it, and it needs `dispatcher.restart`, Ask first by default.
 *
 * The caller is the process being restarted. The tool answers first and the
 * restart runs on the next turn of the event loop, so the call finishes before
 * its own process is stopped. One restart at a time, and none again for a short
 * while after one ends, so a Dispatcher that comes back and repeats its last
 * call can't restart itself in a loop.
 */
import type { StartFreshResult } from '../../../../shared/dispatcher-types';
import { errorText } from '../../../../shared/error-text';
import { getDispatcherAgentId } from '../../dispatcher/dispatcher-service';
import { appLog } from '../../log-service';
import { objectSchema, stringField } from '../input-schema';
import { registerGlobalTool, type AskReview } from '../tool-registry';
import { compactResult, errorResult } from '../tool-result';

type Args = Record<string, unknown>;

/** No second restart from this tool for this long after one ends. */
export const RESTART_COOLDOWN_MS = 20_000;

export const RESTART_GUARANTEES = [
  'Saved chat and memory stay.',
  'Active work handed to other agents keeps running.',
  'Queued messages continue if the restart finishes within 30 minutes.',
] as const;

/** As the Restart Dispatcher dialog says it. */
export const RESTART_CAVEAT = 'Work already under way may have an unknown outcome and will not be repeated automatically. Pending approvals are withdrawn.';

interface Deps {
  now: () => number;
  /** Runs `run` after the tool's answer has been sent. */
  schedule: (run: () => void) => void;
  isSetUp: () => boolean;
  restart: () => Promise<StartFreshResult>;
  cooldownMs: number;
}

const defaultDeps: Deps = {
  now: () => Date.now(),
  schedule: (run) => { setTimeout(run, 0); },
  isSetUp: () => !!getDispatcherAgentId(),
  restart: async () => (await import('../../dispatcher/dispatcher-clear-chat')).startDispatcherFresh('both', {}, 'user'),
  cooldownMs: RESTART_COOLDOWN_MS,
};

let deps: Deps = defaultDeps;
/** The scheduled or running restart. */
let pending: Promise<void> | null = null;
let endedAt: number | null = null;
let lastFailed = false;

/** Why a restart can't be scheduled now, or undefined. */
function refusalNow(): string | undefined {
  if (!deps.isSetUp()) return 'The Dispatcher is not set up yet, so there is nothing to restart.';
  if (pending) return 'A Dispatcher restart is already scheduled or under way. Don’t call restart_dispatcher again.';
  if (endedAt !== null && deps.now() - endedAt < deps.cooldownMs) {
    return lastFailed
      ? 'A Dispatcher restart was already attempted moments ago and didn’t finish. Don’t try again yet; tell the user.'
      : 'The Dispatcher restarted moments ago. Don’t restart it again; carry on with the work.';
  }
  return undefined;
}

/** Nothing invisible or reordering gets into what the person reads. */
const plain = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');

function reasonOf(args: Args): string | undefined {
  const { reason } = args;
  if (reason === undefined || reason === null) return undefined;
  if (typeof reason !== 'string' || reason.length > 400) throw new Error('reason must be text, up to 400 characters.');
  return plain(reason).trim() || undefined;
}

/** The reason is left out: the approval card already shows it as the call's reason. */
function detailOf(): string {
  return ['Restart the Dispatcher', ...RESTART_GUARANTEES, RESTART_CAVEAT].join('\n');
}

function schedule(): void {
  let settle!: () => void;
  pending = new Promise<void>((resolve) => { settle = resolve; });
  deps.schedule(() => {
    void (async () => {
      try {
        const result = await deps.restart();
        lastFailed = false;
        appLog('core:mcp', 'info', 'The Dispatcher restarted at its own request', { meta: { work: result.work, chat: result.chat } });
      } catch (err) {
        // telemetry-exempt: logged here; startDispatcherFresh records its own notice for the person
        lastFailed = true;
        appLog('core:mcp', 'warn', 'A Dispatcher restart it asked for failed', { meta: { error: errorText(err) } });
      } finally {
        endedAt = deps.now();
        pending = null;
        settle();
      }
    })();
  });
}

export function registerDispatcherRestartTools(): void {
  registerGlobalTool('restart_dispatcher', {
    description:
      'Restart yourself, the Dispatcher, as the Restart Dispatcher button does. ' + RESTART_GUARANTEES.join(' ') + ' '
      + 'Your controller starts a fresh session; ' + RESTART_CAVEAT.charAt(0).toLowerCase() + RESTART_CAVEAT.slice(1) + ' '
      + 'Returns status "scheduled" at once; the restart starts right after this call ends. '
      + 'Don’t call it again after you restart. Asks the user first by default.',
    inputSchema: objectSchema({ reason: stringField('Why, in a sentence, for the user.', { maxLength: 400 }) }),
  }, async (_agentId, args) => {
    try {
      reasonOf(args);
      const refused = refusalNow();
      if (refused) return errorResult(refused);
      schedule();
      return compactResult({
        status: 'scheduled',
        message: `The Dispatcher restarts as soon as this call ends. ${RESTART_GUARANTEES.join(' ')} Don’t call restart_dispatcher again.`,
      });
    } catch (err) {
      // telemetry-exempt: the agent gets the reason, and the bridge records the failed call
      return errorResult(errorText(err));
    }
  }, {
    group: 'dispatcher',
    grant: { actions: ['dispatcher.restart'], target: 'app' },
    askReview: async (args): Promise<AskReview> => {
      try {
        const reason = reasonOf(args);
        const refused = refusalNow();
        if (refused) return { refusal: refused };
        return { detail: detailOf(), basis: JSON.stringify(['restart_dispatcher', reason ?? '']) };
      } catch (err) {
        // telemetry-exempt: the agent gets the reason, and nobody is asked about a call that can't work
        return { refusal: errorText(err) };
      }
    },
  });
}

/** Resolves once the scheduled restart, if any, has ended. */
export function whenScheduledDispatcherRestartSettles(): Promise<void> {
  return pending ?? Promise.resolve();
}

export function _setDispatcherRestartToolDepsForTesting(given: Partial<Deps>): void {
  deps = { ...defaultDeps, ...given };
}

export function _resetDispatcherRestartToolForTesting(): void {
  deps = defaultDeps;
  pending = null;
  endedAt = null;
  lastFailed = false;
}
