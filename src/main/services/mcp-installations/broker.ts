import { refuse, type Admission, type Admissions } from './admission';
import { RequestIds, snapshotArguments, type ProjectedResult } from './method-policy';
import { exchange, type BrokerPorts } from './transport';

export interface ToolInvocation {
  readonly peer: object;
  readonly session: string;
  readonly requestId: unknown;
  readonly tool: string;
  readonly args: unknown;
  readonly signal: AbortSignal;
}

/** One broker per writer. Busy entries outlive cancelled waiters until the
 * transport confirms cleanup. Other installations need not wait for them.
 */
export class InstallationBroker {
  readonly #seen = new WeakMap<Admission, RequestIds>();
  readonly #busy = new Set<string>();

  constructor(readonly admissions: Admissions, private readonly ports: BrokerPorts) {}

  reserve(launch: Admission['pin']['launch'], signal: AbortSignal): Admission {
    const channel = this.admissions.reserve(launch, signal);
    try {
      if (this.ports.authority.active(channel.pin) !== true) refuse();
      channel.checkPending();
      return channel;
    } catch {
      // telemetry-exempt: do not return identity diagnostics to the SDK.
      channel.close();
      refuse();
    }
  }

  deliver(channel: Admission, peer: object, session: string, tool: string | null, publish: () => void): void {
    if (!this.admissions.owns(channel) || (tool !== null && this.ports.authority.active(channel.pin) !== true)) refuse();
    channel.commit(peer, session, tool, publish);
  }

  async call(channel: Admission, input: ToolInvocation, publish: (result: ProjectedResult) => void): Promise<boolean> {
    try {
      const { peer, session, requestId, tool, args, signal: caller } = input;
      if (!this.admissions.owns(channel) || typeof tool !== 'string' || caller.aborted) return false;
      const { pin } = channel;
      const method = pin.methods.find(candidate => candidate.name === tool);
      if (!method) return false;
      const snapshot = snapshotArguments(method, args);
      const keys = ['installation:' + pin.entry.installationId, 'registration:' + pin.registration, 'family:' + pin.family];
      const ids = this.#seen.get(channel) ?? new RequestIds();
      this.#seen.set(channel, ids);
      const cancel = new AbortController();
      const signal = AbortSignal.any([channel.signal, caller, cancel.signal]);
      const deadline = performance.now() + 30_000;
      const guard = (effect?: () => void) => {
        if (signal.aborted || this.ports.authority.active(pin) !== true) refuse();
        channel.commit(peer, session, tool, () => {
          if (signal.aborted || performance.now() >= deadline) refuse();
          effect?.();
        });
      };
      guard(() => {
        if (!ids.take(requestId) || keys.some(key => this.#busy.has(key))) refuse();
        keys.forEach(key => this.#busy.add(key));
      });

      const timer = setTimeout(() => cancel.abort(), 30_000);
      timer.unref?.();
      let quarantined = false;
      const aborted = new Promise<false>(resolve => {
        signal.addEventListener('abort', () => resolve(false), { once: true });
      });
      const run = async () => {
        try {
          const result = await exchange(this.ports, pin, method, snapshot, signal, guard, () => {
            quarantined = true;
            channel.close();
          });
          guard(() => publish(result));
          return true;
        } catch {
          // telemetry-exempt: upstream exceptions may contain authentication data.
          return false;
        } finally {
          if (!quarantined) keys.forEach(key => this.#busy.delete(key));
        }
      };
      try {
        return await Promise.race([aborted, run()]);
      } finally {
        clearTimeout(timer);
        cancel.abort();
      }
    } catch {
      // telemetry-exempt: the only public failure is refusal.
      return false;
    }
  }
}
