/** Host-observed group registration lifetime; ordinary replica refreshes keep it. */
import { canonical } from '../../shared/canonical';
import { groupProjectRegistry } from './group-project-registry';

const observed = new Map<string, { frame: string }>();
let off: (() => void) | undefined;
function sample(id: string) {
  const record = groupProjectRegistry.getSync(id);
  if (!record) { observed.delete(id); return undefined; }
  const frame = canonical([record.id, record.host, record.scope, record.createdAt]);
  let witness = observed.get(id);
  if (!witness || witness.frame !== frame) { witness = { frame }; observed.set(id, witness); }
  return witness;
}
export function captureGroupCallRegistration(id: string): () => boolean {
  off ??= groupProjectRegistry.onChange(() => { for (const key of observed.keys()) sample(key); });
  const witness = sample(id);
  return () => witness !== undefined && sample(id) === witness;
}
export function resetGroupCallRegistrationsForTesting(): void { off?.(); off = undefined; observed.clear(); }
