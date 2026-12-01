/**
 * What the controller can truthfully say about a host it is not connected to (DESK-15, DESK-22).
 *
 * Clubhouse knows why the last attempt failed, not whether the other computer is
 * asleep, closed or on another network, so the unreachable case says that instead
 * of picking one. Pure: the sidebar menu and the pane overlay both read it.
 */
import { describeAnnexProblem, type AnnexProblem, type AnnexProblemCode } from './annex-problems';

export type HostAvailabilityKind =
  | 'connected'
  | 'connecting'
  /** The pairing no longer works. Retrying cannot help; pair again. */
  | 'needs-pairing'
  /** The two Clubhouse versions cannot talk. Retrying cannot help; update. */
  | 'update-needed'
  /** Annex is off on this computer. */
  | 'local-off'
  /** The last attempt failed in a way that fits a sleeping, closed or unreachable host. */
  | 'unreachable'
  /** Disconnected with no reason on record. */
  | 'unknown';

/** What the person can do from here. `settings` opens Settings > Annex. */
export type HostAvailabilityAction = 'retry' | 'settings' | 'none';

export interface HostAvailabilityInput {
  state: 'disconnected' | 'discovering' | 'connecting' | 'connected';
  needsPairing?: boolean;
  problem?: Pick<AnnexProblem, 'code'> | null;
}

export interface HostAvailability {
  kind: HostAvailabilityKind;
  /** Short label for a menu row. */
  label: string;
  /** What happened, as a sentence. */
  message: string;
  /** What to do, as a sentence. */
  advice: string;
  action: HostAvailabilityAction;
  /** Label for the action button, when there is an action. */
  actionLabel?: string;
}

const UPDATE_CODES: readonly AnnexProblemCode[] = ['incompatible-local', 'incompatible-remote', 'incompatible'];
const PAIRING_CODES: readonly AnnexProblemCode[] = ['old-pairing', 'removed-there', 'cert-expired', 'cert-mismatch', 'wrong-role'];
const UNREACHABLE_CODES: readonly AnnexProblemCode[] = [
  'refused', 'timeout', 'unreachable', 'not-found', 'dropped', 'stopped-answering', 'not-found-yet', 'tls-unavailable', 'connection-failed', 'http-refused',
];

export function describeHostAvailability(host: HostAvailabilityInput, alias: string): HostAvailability {
  const name = alias || 'That computer';
  const code = host.problem?.code;
  const about = (c: AnnexProblemCode) => describeAnnexProblem(c, name);
  if (host.state === 'connected' && !host.needsPairing) {
    return { kind: 'connected', label: 'Connected', message: `${name} is connected.`, advice: '', action: 'none' };
  }
  if (host.needsPairing || (code && PAIRING_CODES.includes(code))) {
    const problem = about(code && PAIRING_CODES.includes(code) ? code : 'old-pairing');
    return { kind: 'needs-pairing', label: 'Needs pairing', message: problem.message, advice: problem.action, action: 'settings', actionLabel: 'Pair again' };
  }
  if (code && UPDATE_CODES.includes(code)) {
    const problem = about(code);
    return { kind: 'update-needed', label: 'Needs update', message: problem.message, advice: problem.action, action: 'none' };
  }
  if (code === 'client-off') {
    const problem = about(code);
    return { kind: 'local-off', label: 'Annex is off here', message: problem.message, advice: problem.action, action: 'settings', actionLabel: 'Open Annex settings' };
  }
  if (host.state === 'connecting' || host.state === 'discovering') {
    return {
      kind: 'connecting', label: host.state === 'connecting' ? 'Connecting…' : 'Looking for it…',
      message: `Connecting to ${name}…`, advice: '', action: 'none',
    };
  }
  if (code && UNREACHABLE_CODES.includes(code)) {
    const problem = about(code);
    return {
      kind: 'unreachable', label: 'Offline', message: problem.message,
      advice: `${problem.action} Clubhouse can't tell whether ${name} is asleep, closed or on another network.`,
      action: 'retry', actionLabel: 'Retry connection',
    };
  }
  if (code) {
    // cert-not-yet-valid, own-listener: the problem text already says what to do; retry is the only action.
    const problem = about(code);
    return { kind: 'unreachable', label: 'Offline', message: problem.message, advice: problem.action, action: 'retry', actionLabel: 'Retry connection' };
  }
  return {
    kind: 'unknown', label: 'Offline', message: `Connection to ${name} is not live.`,
    advice: `No reason was reported, so Clubhouse can't tell whether ${name} is asleep, closed, out of date or out of reach.`,
    action: 'retry', actionLabel: 'Retry connection',
  };
}
