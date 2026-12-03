/** Shared bounded preparation; human picker references never authorize agent sources. */
import { randomBytes, randomUUID } from 'crypto';
import { isMachineFingerprint } from '../../shared/agent-address';
import { HANDOFF_ARTIFACT_LIMITS, type HandoffArtifactManifest } from '../../shared/handoff-artifacts';
import { artifactFailure, freezeHandoffArtifact, HandoffArtifactError, type FrozenHandoffArtifact } from './handoff-artifact-files';

/** Created in main for one actual window/main-frame document; never accepted from renderer arguments. */
export interface ArtifactHumanDocument { current(): void }
/** Main-only positive call authority; never deserialized from tool/IPC arguments. */
export interface ArtifactAgentSourceAuthority {
  actor: 'agent' | 'dispatcher'; name: string;
  current(): void;
  authorizeSource(resolvedSource: string): Promise<void>;
}
export interface ArtifactPickedFile { reference: string; expiresAt: number; manifest: HandoffArtifactManifest }
export interface ArtifactOfferDestination { machine: string; current(): void }
interface Selection {
  id: string; owner: ArtifactHumanDocument; bytes: number; expiresAt: number; machine?: string;
  artifact?: FrozenHandoffArtifact; reference?: string; adopted: boolean; cleanup?: Promise<void>;
}
const fail = (code: 'refused' | 'cancelled' | 'busy' | 'bounds_exceeded'): never => { throw new HandoffArtifactError(code); };

export class HandoffArtifactSelections {
  private readonly entries = new Set<Selection>();
  private readonly references = new Map<string, Selection>();
  private readonly retired = new WeakSet<ArtifactHumanDocument>();
  private readonly now: () => number;
  private readonly freeze: typeof freezeHandoffArtifact;
  constructor(private readonly options: { stagingRoot: string; now?: () => number; freeze?: typeof freezeHandoffArtifact; externalResources?(): { count: number; bytes: number } }) {
    this.now = options.now ?? Date.now; this.freeze = options.freeze ?? freezeHandoffArtifact;
  }
  /** Includes drafts, adopted sources and failed-cleanup reservations. */
  reservedBytes(): number { return [...this.entries].reduce((sum, entry) => sum + entry.bytes, 0); }
  private current(owner: ArtifactHumanDocument): void {
    if (this.retired.has(owner)) return fail('cancelled'); owner.current();
  }
  private invalidate(entry: Selection): void {
    if (entry.reference) this.references.delete(entry.reference);
    delete entry.reference;
  }
  private cleanup(entry: Selection): Promise<void> {
    this.invalidate(entry);
    if (entry.cleanup) return entry.cleanup;
    const work = (async () => {
      if (!entry.artifact) return; // a pending picker/freeze checks retirement when its await completes
      await entry.artifact.cleanup(); this.entries.delete(entry);
    })().catch(error => { const failure = artifactFailure(error); failure.cleanupFailed = true; throw failure; });
    entry.cleanup = work;
    void work.finally(() => { if (entry.cleanup === work) delete entry.cleanup; }).catch(() => {}); // telemetry-exempt: caller receives cleanup failure; no raw filesystem errors in diagnostics
    return work;
  }
  /** Accessibility expires synchronously; cleanup failure retains the resource reservation. */
  async sweep(): Promise<void> {
    const expired = [...this.entries].filter(entry => !entry.adopted && entry.expiresAt <= this.now());
    for (const entry of expired) this.invalidate(entry);
    await Promise.allSettled(expired.map(entry => this.cleanup(entry)));
  }
  private async prepare(owner: ArtifactHumanDocument, chooseFile: () => Promise<string | undefined>, authorize: (source: string) => Promise<void>, machine?: string): Promise<Selection & { artifact: FrozenHandoffArtifact }> {
    this.current(owner); await this.sweep(); this.current(owner);
    if (this.entries.size + (this.options.externalResources?.().count ?? 0) >= HANDOFF_ARTIFACT_LIMITS.active || [...this.entries].filter(entry => machine ? entry.machine === machine : entry.owner === owner).length >= HANDOFF_ARTIFACT_LIMITS.perPeer) return fail('busy');
    const entry: Selection = { id: randomUUID(), owner, bytes: 0, expiresAt: this.now() + HANDOFF_ARTIFACT_LIMITS.prepareMs, adopted: false, machine };
    this.entries.add(entry);
    const current = () => { this.current(owner); if (entry.expiresAt <= this.now()) return fail('cancelled'); };
    try {
      const source = await chooseFile(); current();
      if (source === undefined) return fail('cancelled');
      entry.artifact = await this.freeze({ source, stagingRoot: this.options.stagingRoot, id: entry.id, authorize: async resolved => { current(); await authorize(resolved); current(); }, current,
        admit: size => {
          current();
          if (!Number.isSafeInteger(size) || size < 0 || size > HANDOFF_ARTIFACT_LIMITS.perFileBytes
            || [...this.entries].reduce((total, value) => total + value.bytes, 0) + (this.options.externalResources?.().bytes ?? 0) + size > HANDOFF_ARTIFACT_LIMITS.totalBytes) return fail('bounds_exceeded');
          entry.bytes = size;
        } });
      current(); entry.artifact.assertCurrent();
      return entry as Selection & { artifact: FrozenHandoffArtifact };
    } catch (error) {
      const failure = artifactFailure(error);
      this.invalidate(entry);
      if (entry.artifact) {
        try { await this.cleanup(entry); }
        catch { failure.cleanupFailed = true; /* telemetry-exempt: bounded outcome only, never raw paths/bytes */ }
      } else if (!failure.cleanupFailed) this.entries.delete(entry);
      throw failure;
    }
  }
  async pick(owner: ArtifactHumanDocument, chooseFile: () => Promise<string | undefined>): Promise<ArtifactPickedFile> {
    const entry = await this.prepare(owner, chooseFile, async () => this.current(owner));
    const reference = randomBytes(32).toString('hex'); entry.reference = reference; this.references.set(reference, entry);
    return { reference, expiresAt: entry.expiresAt, manifest: structuredClone(entry.artifact.manifest) };
  }
  /** A named main-read file, adopted directly. This path never mints or accepts a picker reference. */
  async prepareAgentSource(authority: ArtifactAgentSourceAuthority, source: string, destination: ArtifactOfferDestination) {
    destination.current();
    if (!isMachineFingerprint(destination.machine) || destination.machine !== destination.machine.toLowerCase()) return fail('refused');
    const entry = await this.prepare(authority, async () => source, resolved => authority.authorizeSource(resolved), destination.machine);
    const current = () => { authority.current(); destination.current(); entry.artifact.assertCurrent(); };
    try { current(); entry.adopted = true; }
    catch (error) { await this.cleanup(entry); throw error; }
    return { id: entry.id, machine: destination.machine, artifact: entry.artifact, current, release: () => this.cleanup(entry) };
  }
  /** Local preflight only, so copied/spent references cannot even probe a different host. */
  assertAvailable(owner: ArtifactHumanDocument, reference: string): void {
    this.current(owner); const entry = this.references.get(reference);
    if (!entry || entry.owner !== owner || !entry.artifact || entry.expiresAt <= this.now()) return fail('refused');
    entry.artifact.assertCurrent();
  }
  /** Consumes before returning any publication authority. The service owns cleanup after adoption. */
  take(owner: ArtifactHumanDocument, reference: string, destination: ArtifactOfferDestination) {
    this.current(owner);
    const entry = this.references.get(reference);
    if (!entry || entry.owner !== owner || !entry.artifact || entry.expiresAt <= this.now()
      || !isMachineFingerprint(destination.machine) || destination.machine !== destination.machine.toLowerCase()) {
      if (entry?.owner === owner && entry.expiresAt <= this.now()) { this.invalidate(entry); void this.cleanup(entry).catch(() => {}); } // telemetry-exempt: expired capability is already invalid; sweep retains failed cleanup reservations
      return fail('refused');
    }
    const machine = destination.machine, artifact = entry.artifact;
    const current = () => { this.current(owner); destination.current(); artifact.assertCurrent(); };
    current(); this.invalidate(entry); entry.adopted = true; entry.machine = machine;
    return { id: entry.id, machine, artifact, current, release: () => this.cleanup(entry) };
  }
  async cancel(owner: ArtifactHumanDocument, reference: string): Promise<void> {
    this.current(owner); const entry = this.references.get(reference);
    if (!entry || entry.owner !== owner) return fail('refused');
    this.invalidate(entry); await this.cleanup(entry);
  }
  async retire(owner: ArtifactHumanDocument): Promise<void> {
    this.retired.add(owner);
    const selected = [...this.entries].filter(entry => entry.owner === owner && !entry.adopted);
    for (const entry of selected) this.invalidate(entry);
    await Promise.allSettled(selected.map(entry => this.cleanup(entry)));
  }
}
