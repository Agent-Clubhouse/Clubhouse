import { randomUUID } from 'node:crypto';
import type {
  InstallationId, InstallationOwner, InstallationRef, InstallationSettings, InstallationTarget,
  InstallationVersion, LocalInstallationState, StdioChoice,
} from '../../../shared/mcp-installation';
import {
  InstallationError, requireOptIn, resolveAssignment, sameOwner, type OptInEvidence, type OwnerSnapshot,
} from './policy';

/** Trusted synthetic inputs. The ledger lives outside setup and the installation rows. */
export interface RegistryInputs {
  readonly owners: () => readonly OwnerSnapshot[];
  readonly optIn: (target: InstallationTarget) => OptInEvidence;
  readonly readerVersion: number;
  readonly newId?: () => string;
}

export interface RegistryRow extends InstallationVersion, LocalInstallationState {
  readonly state: 'reserved' | 'created';
  readonly requestId: InstallationRef<'request'>;
  readonly policyEpoch: number;
  readonly lifecycleEpoch: number;
  readonly alias: string;
}

type Registration = Pick<InstallationOwner, 'hostInstance' | 'projectRegistration'>;

function registrationKey(target: Registration): string {
  return JSON.stringify([target.hostInstance, target.projectRegistration]);
}

function ownerKey(target: InstallationOwner): string {
  return JSON.stringify([target.hostInstance, target.projectRegistration, target.agentIncarnation]);
}

function targetKey(target: InstallationTarget): string {
  return JSON.stringify([target.hostInstance, target.projectRegistration, target.agentIncarnation, target.partId]);
}

function identityOf({ hostInstance, projectRegistration, agentIncarnation, partId }: InstallationTarget) {
  return Object.freeze({ hostInstance, projectRegistration, agentIncarnation, partId });
}

function copyChoice(choice: StdioChoice): StdioChoice {
  const { optionId, kind } = choice;
  if (Number.isSafeInteger(optionId) && optionId >= 0) {
    if (kind === 'flag') {
      const { enabled } = choice;
      if (typeof enabled === 'boolean') return Object.freeze({ optionId, kind, enabled });
    }
    if (kind === 'choice') {
      const { index } = choice;
      if (Number.isSafeInteger(index) && index >= 0) return Object.freeze({ optionId, kind, index });
    }
    if (kind === 'port') {
      const { port } = choice;
      if (Number.isSafeInteger(port) && port >= 1 && port <= 65535) return Object.freeze({ optionId, kind, port });
    }
  }
  throw new InstallationError('settings');
}

function snapshotSettings(settings: InstallationSettings): InstallationSettings {
  const { profile, profileRevision, overrides } = settings;
  const stdio = Array.from(settings.stdio, copyChoice);
  if (!Number.isSafeInteger(profileRevision) || profileRevision < 1
    || new Set(stdio.map(choice => choice.optionId)).size !== stdio.length) {
    throw new InstallationError('settings');
  }
  return Object.freeze({ profile, profileRevision, overrides, stdio: Object.freeze(stdio) });
}

/**
 * One synthetic writer per store. Each call runs synchronously to completion.
 * Lifecycle owners must retire affected rows before removing a part, agent or
 * registration. A failed removal leaves the old incarnation fenced.
 */
export class InstallationRegistry {
  private readonly rows = new Map<string, RegistryRow>();
  private readonly issued = new Set<InstallationId>();
  private readonly requests = new Set<InstallationRef<'request'>>();
  private readonly bindings = new Set<InstallationRef<'binding'>>();
  private readonly approvals = new Set<InstallationRef<'approval'>>();
  private readonly retiredThrough = new Map<string, number>();
  private readonly disposed = new Set<string>();
  private readonly unregistered = new Set<string>();

  private writing = false;

  constructor(private readonly inputs: RegistryInputs) {}

  /** Synchronous callbacks and property getters can reenter even without an await. */
  private withWriter<T>(operation: () => T): T {
    if (this.writing) throw new InstallationError('conflict');
    this.writing = true;
    try {
      return operation();
    } finally {
      this.writing = false;
    }
  }

  /** Resolve against both the current catalog and rows still pinned to earlier revisions. */
  private resolve(target: InstallationTarget) {
    if (this.unregistered.has(registrationKey(target)) || this.disposed.has(ownerKey(target))) {
      throw new InstallationError('owner');
    }
    const pinned = [...this.rows.values()].filter(row => sameOwner(row, target));
    const part = resolveAssignment(target, this.inputs.owners(), pinned);
    const policyEpoch = requireOptIn(this.inputs.optIn(target), this.inputs.readerVersion);
    const key = targetKey(target);
    const row = this.rows.get(key);
    const { lifecycleEpoch } = part;
    if (lifecycleEpoch <= (this.retiredThrough.get(key) ?? 0)) throw new InstallationError('conflict');
    if (row && (row.lifecycleEpoch !== lifecycleEpoch || row.policyEpoch !== policyEpoch
      || row.partRevision !== part.revision || row.alias !== part.alias)) {
      throw new InstallationError('conflict');
    }
    return { row, key, partRevision: part.revision, alias: part.alias, policyEpoch, lifecycleEpoch };
  }

  lookup(target: InstallationTarget): RegistryRow | undefined {
    return this.withWriter(() => this.resolve(identityOf(target)).row);
  }

  reserve(target: InstallationTarget, requestId: RegistryRow['requestId'], settings: InstallationSettings): RegistryRow {
    return this.withWriter(() => {
      const identity = identityOf(target);
      const snapshot = snapshotSettings(settings);
      const initial = this.resolve(identity);
      const { row } = initial;
      if (row) {
        if (row.state === 'reserved' && row.requestId === requestId
          && JSON.stringify(row.settings) === JSON.stringify(snapshot)) return row;
        throw new InstallationError('conflict');
      }
      if (this.requests.has(requestId)) throw new InstallationError('conflict');

      const installationId = (this.inputs.newId ?? randomUUID)() as InstallationId;
      // ID allocation may have changed the injected inventory or ledger.
      const { row: existing, key, partRevision, alias, policyEpoch, lifecycleEpoch } = this.resolve(identity);
      if (existing || initial.partRevision !== partRevision || initial.alias !== alias
        || initial.policyEpoch !== policyEpoch || initial.lifecycleEpoch !== lifecycleEpoch) {
        throw new InstallationError('conflict');
      }
      if (this.issued.has(installationId)) throw new InstallationError('id-collision');
      const reserved: RegistryRow = Object.freeze({
        ...identity, partRevision, alias, policyEpoch, lifecycleEpoch, installationId, requestId,
        state: 'reserved', revision: 0, generation: 0,
        settings: snapshot, binding: null, approval: null,
      });
      this.issued.add(installationId);
      this.requests.add(requestId);
      this.rows.set(key, reserved);
      return reserved;
    });
  }

  create(expected: RegistryRow): RegistryRow {
    return this.withWriter(() => {
      const row = this.checkVersion(expected);
      if (row.state !== 'reserved') throw new InstallationError('conflict');
      return this.publish({ ...row, state: 'created', revision: 1, generation: 1 });
    });
  }

  /** Read all proposed fields before the final owner, policy and version checks. */
  compareAndSwap(expected: RegistryRow, next: LocalInstallationState & Pick<RegistryRow, 'installationId'>): RegistryRow {
    return this.withWriter(() => {
      const { installationId, binding, approval } = next;
      const settings = snapshotSettings(next.settings);
      const row = this.checkVersion(expected);
      if (row.state !== 'created' || installationId !== row.installationId
        || (binding !== null && this.bindings.has(binding)) || (approval !== null && this.approvals.has(approval))) {
        throw new InstallationError('conflict');
      }
      // Each new generation needs fresh local handles, even after the original row is retired.
      if (binding !== null) this.bindings.add(binding);
      if (approval !== null) this.approvals.add(approval);
      return this.publish({
        ...row, settings, binding, approval,
        revision: row.revision + 1, generation: row.generation + 1,
      });
    });
  }

  private checkVersion(expected: RegistryRow): RegistryRow {
    const { installationId, revision, generation, policyEpoch, partRevision, lifecycleEpoch } = expected;
    const { row } = this.resolve(identityOf(expected));
    if (!row || row.installationId !== installationId || row.revision !== revision || row.generation !== generation
      || row.policyEpoch !== policyEpoch || row.partRevision !== partRevision || row.lifecycleEpoch !== lifecycleEpoch) {
      throw new InstallationError('conflict');
    }
    return row;
  }

  private publish(row: RegistryRow): RegistryRow {
    this.rows.set(targetKey(row), Object.freeze(row));
    return row;
  }

  /** Fence the assignment before external removal, even if the catalog is unavailable. */
  retire(expected: RegistryRow): void {
    this.withWriter(() => {
      const { installationId, revision } = expected;
      const key = targetKey(expected);
      const current = this.rows.get(key);
      if (!current || current.installationId !== installationId || current.revision !== revision) {
        throw new InstallationError('conflict');
      }
      this.retiredThrough.set(key, current.lifecycleEpoch);
      this.rows.delete(key);
      // Retain issued IDs and request IDs for the lifetime of the store.
    });
  }

  /** Abandon only the request and its ID. The assignment itself remains valid. */
  abandonReservations(): void {
    this.withWriter(() => {
      for (const [key, row] of this.rows) {
        if (row.state === 'reserved') this.rows.delete(key);
      }
    });
  }

  dispose(owner: InstallationOwner): void {
    this.withWriter(() => {
      const key = ownerKey(owner);
      this.disposed.add(key);
      for (const [id, row] of this.rows) {
        if (ownerKey(row) === key) this.rows.delete(id);
      }
    });
  }

  unregister(registration: Registration): void {
    this.withWriter(() => {
      const key = registrationKey(registration);
      this.unregistered.add(key);
      for (const [id, row] of this.rows) {
        if (registrationKey(row) === key) this.rows.delete(id);
      }
    });
  }
}
