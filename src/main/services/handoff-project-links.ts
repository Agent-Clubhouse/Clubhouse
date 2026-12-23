import { sharedHandoffProjectsLinked, inspectSharedHandoffProjectsLinked } from './project-links-store';
import { recordActive, remotePeers } from './pairing-bindings';
import { createGuardedDisk } from './replica-store';
import { peekStoredSettingsSync } from './settings-store';
function parse(raw: unknown): string[][] {
  if (!Array.isArray(raw) || raw.length > 200 || Buffer.byteLength(JSON.stringify(raw)) > 128 * 1024) throw new Error('Invalid linked projects.');
  const seen = new Set<string>();
  for (const group of raw) {
    if (!Array.isArray(group) || group.length < 2 || group.length > 200) throw new Error('Invalid linked projects.');
    for (const id of group) {
      if (typeof id !== 'string' || !id || id.length > 512 || [...id].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || seen.has(id)) throw new Error('Invalid linked projects.');
      seen.add(id);
    }
  }
  if (seen.size > 2000) throw new Error('Too many linked projects.');
  return structuredClone(raw);
}
const openDisk = () => createGuardedDisk<{ groups: string[][] }>('handoff-project-links.json', { groups: [] }, (value) => ({ groups: parse(value.groups) }), 'Linked-project routing is unreadable.');
let disk: ReturnType<typeof openDisk> | undefined;
let committed: string[][] | undefined;
const store = () => disk ??= openDisk();
/**
 * Legacy groups predate pairing bindings: they keep working for a computer
 * only until it is removed or paired again, like any unbound record.
 */
function legacyGroupActive(localProject: string, sourceMachine: string, sourceProject: string, localSource: boolean): boolean {
  if (localSource) return true;
  return recordActive('project-link', `legacy\0${localProject}\0${sourceMachine.toLowerCase()}\0${sourceProject}`, remotePeers([sourceMachine]));
}
function grouped(groups: string[][], localProject: string, sourceMachine: string, sourceProject: string, localSource: boolean): boolean {
  const remote = `remote||${sourceMachine}||${sourceProject}`;
  return groups.some((group) => group.includes(localProject) && (group.includes(remote) || localSource && group.includes(sourceProject)));
}
export function handoffProjectsLinked(localProject: string, sourceMachine: string, sourceProject: string, localSource = false): boolean {
  try {
    const shared = sharedHandoffProjectsLinked(localProject, sourceMachine, sourceProject, localSource);
    if (shared !== undefined) return shared;
  } catch { return false; /* telemetry-exempt: unreadable shared routing fails closed */ }
  if (!legacyGroupActive(localProject, sourceMachine, sourceProject, localSource)) return false;
  try { committed ??= parse(store().read().groups); } catch { return false; /* telemetry-exempt: corrupt routing hints never choose a project */ }
  return grouped(committed, localProject, sourceMachine, sourceProject, localSource);
}
/** Passive committed hints only. Corrupt routing cannot make a project eligible. */
export function inspectHandoffProjectsLinked(localProject: string, sourceMachine: string, sourceProject: string, localSource = false): boolean {
  try {
    const shared = inspectSharedHandoffProjectsLinked(localProject, sourceMachine, sourceProject, localSource);
    if (shared !== undefined) return shared;
    if (!legacyGroupActive(localProject, sourceMachine, sourceProject, localSource)) return false;
    const raw = peekStoredSettingsSync('handoff-project-links.json', { maxBytes: 1024 * 1024 });
    if (raw === 'missing' || raw === 'unreadable') return false;
    return grouped(parse(raw.groups), localProject, sourceMachine, sourceProject, localSource);
  } catch { return false; /* telemetry-exempt: unreadable routing hints never select a receiving project */ }
}
export function _resetHandoffProjectLinksForTesting(): void { disk = undefined; committed = undefined; }
