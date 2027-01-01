import { createHash, randomUUID } from 'crypto';
import { parseHostAvailabilityChange, type HostAvailability, type HostAvailabilityResult } from '../../shared/host-availability';
import { serialQueue } from '../util/serial-queue';

export interface HostAvailabilityAdapter {
  platform: string;
  power: { start(type: 'prevent-app-suspension'): number; stop(id: number): boolean; isStarted(id: number): boolean };
  login: { read(): { openAtLogin: boolean; status?: string; executableWillLaunchAtLogin?: boolean }; set(value: { openAtLogin: boolean }): void };
}
export class HostAvailabilityError extends Error {
  constructor(readonly code: 'invalid_availability_change' | 'availability_changed' | 'availability_authorization_changed'
    | 'availability_unsupported' | 'availability_unreadable' | 'availability_outcome_unknown') { super(code); }
}

/** No OS calls at construction, no automatic enabling or retries. Only an
 * explicitly admitted human change may reach the synchronous OS setter. */
export class HostAvailabilityService {
  private readonly incarnation = randomUUID();
  private generation = 0;
  private requested = false;
  private blocker: number | undefined;
  private untrackedBlocker = false;
  private readonly serial = serialQueue();
  constructor(private readonly adapter: HostAvailabilityAdapter) {}

  read(): HostAvailability {
    const platform = ['darwin', 'win32', 'linux'].includes(this.adapter.platform) ? this.adapter.platform : 'unsupported';
    let active: boolean | null = this.untrackedBlocker ? null : false;
    if (this.blocker !== undefined) {
      try { active = this.adapter.power.isStarted(this.blocker); } catch { active = null; /* telemetry-exempt: OS state is unknown, not disabled, and is shown as unknown. */ }
    }
    let login: HostAvailability['startAtLogin'] = { supported: false, openAtLogin: null, effective: null, status: 'unsupported' };
    if (platform === 'darwin' || platform === 'win32') {
      login = { supported: true, openAtLogin: null, effective: null, status: 'unavailable' };
      try {
        const raw = this.adapter.login.read();
        if (typeof raw.openAtLogin === 'boolean') {
          if (platform === 'darwin') {
            const status = raw.status;
            const known = ['enabled', 'not-registered', 'requires-approval', 'not-found'].includes(status ?? '')
              && !(status === 'enabled' && !raw.openAtLogin);
            login = { supported: true, openAtLogin: raw.openAtLogin, effective: known ? status === 'enabled' && raw.openAtLogin : null,
              status: status === 'not-registered' ? 'disabled' : known ? status as 'enabled' | 'requires-approval' | 'not-found' : 'unknown' };
          } else {
            const effective = typeof raw.executableWillLaunchAtLogin === 'boolean' ? raw.executableWillLaunchAtLogin : null;
            login = { supported: true, openAtLogin: raw.openAtLogin, effective, status: effective === null ? 'unknown' : effective ? 'enabled' : 'disabled' };
          }
        }
      } catch { /* telemetry-exempt: expose bounded unavailable state, never native error text or paths. */ }
    }
    const view = { version: 1 as const, platform,
      keepAwake: { supported: platform !== 'unsupported', requested: this.requested, active }, startAtLogin: login };
    return { ...view, revision: createHash('sha256').update(JSON.stringify([this.incarnation, this.generation, view])).digest('hex') };
  }

  change(raw: unknown, assertCurrent: () => void): Promise<HostAvailabilityResult> {
    const change = parseHostAvailabilityChange(raw);
    if (!change) return Promise.reject(new HostAvailabilityError('invalid_availability_change'));
    return this.serial(() => {
      const current = () => {
        try { assertCurrent(); } catch { throw new HostAvailabilityError('availability_authorization_changed'); }
      };
      current();
      const before = this.read();
      if (before.revision !== change.expectedRevision) throw new HostAvailabilityError('availability_changed');
      const selected = change.key === 'keepAwake' ? before.keepAwake : before.startAtLogin;
      if (!selected.supported) throw new HostAvailabilityError('availability_unsupported');
      if (change.key === 'startAtLogin' && before.startAtLogin.openAtLogin === null) throw new HostAvailabilityError('availability_unreadable');
      if (change.key === 'keepAwake' && this.untrackedBlocker) throw new HostAvailabilityError('availability_outcome_unknown');
      if (change.key === 'keepAwake' && change.value && before.keepAwake.active === null) throw new HostAvailabilityError('availability_unreadable');
      current(); // An OS read may have retired the original human/host scope.
      if (change.key === 'keepAwake' ? before.keepAwake.requested === change.value && before.keepAwake.active === change.value
        : before.startAtLogin.openAtLogin === change.value && before.startAtLogin.effective === change.value) {
        return { outcome: 'unchanged' as const, availability: before };
      }
      // Consume the reviewed revision even if the OS setter throws after a
      // partial effect. Replaying the original patch cannot issue it twice.
      this.generation++;
      let uncertain = false;
      try {
        if (change.key === 'keepAwake') {
          this.requested = change.value;
          if (change.value) {
            if (before.keepAwake.active !== true) {
              this.blocker = undefined; // The previous owned handle is known inactive.
              this.untrackedBlocker = true;
              const id = this.adapter.power.start('prevent-app-suspension');
              if (!Number.isSafeInteger(id) || id < 0) throw new Error('Invalid blocker handle');
              this.blocker = id; this.untrackedBlocker = false;
            }
          } else if (this.blocker !== undefined) this.adapter.power.stop(this.blocker);
        } else if (before.startAtLogin.openAtLogin !== change.value) {
          this.adapter.login.set({ openAtLogin: change.value });
        }
      } catch { uncertain = true; /* telemetry-exempt: a native exception cannot prove that no OS change happened. */ }
      const availability = this.read();
      if (change.key === 'keepAwake' && !change.value && availability.keepAwake.active === false) this.blocker = undefined;
      const matched = change.key === 'keepAwake' ? availability.keepAwake.active === change.value
        : availability.startAtLogin.openAtLogin === change.value && availability.startAtLogin.effective === change.value;
      return { outcome: uncertain || !matched ? 'unconfirmed' as const : 'applied' as const, availability,
        ...(uncertain || !matched ? { reason: uncertain ? 'os-change-unconfirmed' as const
          : availability.startAtLogin.status === 'requires-approval' && change.key === 'startAtLogin' ? 'os-approval-required' as const : 'os-state-unconfirmed' as const } : {}) };
    });
  }
}
