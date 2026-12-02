/** Local original-window preview receipts. No renderer-supplied paths or callbacks authorize Save. */
import { randomUUID } from 'node:crypto';
import type { LegacyPatchExportPreview } from '../../shared/legacy-patch-export';
interface WindowWitness { key: object; frame: object; current(): void; release(): void }
interface Source { current(): void; dispose(): void; ignored: LegacyPatchExportPreview['ignored'] }
interface Entry<S extends Source> { reference: string; project: string; agent: string; window: WindowWitness; source?: S; expires: number; busy: boolean; timer: ReturnType<typeof setTimeout> }
const refuse = (): never => { throw new Error('legacy_patch_preview_stale'); };
export class LegacyPatchPreviews<S extends Source> {
  private readonly entries = new Map<object, Entry<S>>();
  constructor(private readonly capture: (project: string, agent: string, current: () => void, lifetime: () => void) => Promise<S>, private readonly now = () => performance.now()) {}
  private remove(entry: Entry<S>) { if (this.entries.get(entry.window.key) === entry) this.entries.delete(entry.window.key); clearTimeout(entry.timer); entry.source?.dispose(); entry.window.release(); }
  async preview(window: WindowWitness, project: string, agent: string): Promise<LegacyPatchExportPreview> {
    window.current(); const prior = this.entries.get(window.key); if (prior?.busy) { window.release(); refuse(); }
    if (prior) this.remove(prior);
    // Bounded retained classification witnesses: one receipt per window, at most eight windows.
    if (this.entries.size >= 8) { window.release(); refuse(); }
    const entry: Entry<S> = { reference: randomUUID(), project, agent, window, expires: this.now() + 5 * 60_000, busy: false, timer: undefined! };
    entry.timer = setTimeout(() => { if (!entry.busy) this.remove(entry); }, 5 * 60_000); entry.timer.unref?.(); this.entries.set(window.key, entry);
    const lifetime = () => { window.current(); if (this.entries.get(window.key) !== entry) refuse(); };
    const current = () => { lifetime(); if (this.now() >= entry.expires) refuse(); };
    try { entry.source = await this.capture(project, agent, current, lifetime); current(); entry.source.current(); return { reference: entry.reference, ignored: structuredClone(entry.source.ignored) }; }
    catch (error) { this.remove(entry); throw error; }
  }
  async use<T>(window: WindowWitness, project: string, agent: string, reference: string, operation: (source: S, current: () => void) => Promise<T>): Promise<T> {
    let entry: Entry<S> | undefined, admitted = false;
    try {
      window.current(); entry = this.entries.get(window.key);
      if (!entry || entry.busy || !entry.source || entry.reference !== reference || entry.project !== project || entry.agent !== agent || entry.window.frame !== window.frame || this.now() >= entry.expires) refuse();
      const owned = entry!;
      // Admission is fixed/nonrenewable. Once the original Save starts, time alone
      // cannot retire its cleanup; source, original window and native checks remain.
      owned.window.current(); owned.source!.current(); owned.busy = true; admitted = true;
      const current = () => { window.current(); owned.window.current(); if (this.entries.get(window.key) !== owned) refuse(); };
      return await operation(owned.source!, current);
    } finally { if (entry && admitted) this.remove(entry); window.release(); }
  }
}
