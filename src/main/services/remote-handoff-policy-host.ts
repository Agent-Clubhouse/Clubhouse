import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { canonical } from '../../shared/canonical';
import { HANDOFF_POLICY_FEATURE, type HandoffPolicyChange } from '../../shared/remote-handoff-policy';
import { HANDOFF_TRANSFER_DEFAULTS } from '../../shared/handoff-manifest';
import { getBaseDirPath } from './base-dir';
import { peekProjectsChecked, projectRegistryMutationState } from './project-store';
import { getHandoffTransferBounds, setHandoffTransferBounds } from './handoff-transfer-settings';
import { getHandoffSecretSettings, setHandoffSecretSettings } from './handoff-secret-settings';
import { withSettingsSurface } from './settings-audit';
import type { SettingsCommitPrecondition } from './settings-store';
import { HandoffPolicyError, RemoteHandoffPolicy, type HandoffPolicyHost, type HandoffPolicySnapshot } from './remote-handoff-policy';
import { isRecord } from '../../shared/records';

interface Original { generation: number; files: Array<[string, string]> }
const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
function stamp(file: string, directory = false): string {
  try {
    const s = fs.lstatSync(file, { bigint: true });
    if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile()) || !directory && s.size > 4n * 1024n ** 2n) throw new Error('unsupported');
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (error) {
    // telemetry-exempt: only a missing policy file means defaults; other failures refuse.
    if (!directory && (error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw new HandoffPolicyError('handoff_policy_unreadable');
  }
}
function primary(file: string): Record<string, unknown> | undefined {
  if (stamp(file) === 'missing') return undefined;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isRecord(value) || value.v !== 1 || !isRecord(value.projects) || Object.keys(value).some(k => k !== 'v' && k !== 'projects')) throw new Error('invalid');
    return value;
  }
  catch { throw new HandoffPolicyError('handoff_policy_unreadable'); } // telemetry-exempt: no private policy contents returned.
}
export class HostHandoffPolicy implements HandoffPolicyHost {
  private readonly originals = new WeakSet<object>();
  async read(projectId: string): Promise<HandoffPolicySnapshot> {
    const registry = projectRegistryMutationState();
    if (registry.pending) throw new HandoffPolicyError('handoff_policy_target_changed');
    const registryFile = path.join(getBaseDirPath(), 'projects.json');
    const transferFile = path.join(app.getPath('userData'), 'handoff-transfer-settings.json');
    const secretFile = path.join(app.getPath('userData'), 'handoff-secret-settings.json');
    const files: Array<[string, string]> = [registryFile, transferFile, secretFile].map(file => [file, stamp(file)]);
    const listed = await peekProjectsChecked({ strict: true });
    const project = listed.projects.find(p => p.id === projectId);
    if (!listed.readable || !project || listed.projects.filter(p => p.id === projectId).length !== 1) throw new HandoffPolicyError('handoff_policy_project_unavailable', 404);
    files.push([project.path, stamp(project.path, true)]);
    const bounds = await getHandoffTransferBounds(projectId), secrets = await getHandoffSecretSettings(projectId);
    // Refuse an externally replaced disk policy that no longer matches committed local caches.
    const transfer = primary(transferFile) as { projects?: Record<string, unknown> } | undefined;
    const secret = primary(secretFile) as { projects?: Record<string, typeof secrets> } | undefined;
    if (canonical(transfer?.projects?.[projectId] ?? HANDOFF_TRANSFER_DEFAULTS) !== canonical(bounds)
      || canonical(secret?.projects?.[projectId]?.notSecretPaths ?? []) !== canonical(secrets.notSecretPaths)
      || canonical(secret?.projects?.[projectId]?.historyActionIds ?? []) !== canonical(secrets.historyActionIds)) throw new HandoffPolicyError('handoff_policy_unreadable');
    const original: Original = { generation: registry.generation, files };
    this.originals.add(original);
    const snapshot: HandoffPolicySnapshot = { view: { feature: HANDOFF_POLICY_FEATURE, projectId, projectName: project.displayName || project.name, bounds, ...secrets }, revision: digest([files, registry.generation, bounds, secrets]), original };
    this.check(snapshot); return snapshot;
  }
  check(snapshot: HandoffPolicySnapshot): void {
    const original = snapshot.original as Original;
    if (!original || !this.originals.has(original)) throw new HandoffPolicyError('handoff_policy_target_changed');
    const registry = projectRegistryMutationState();
    if (registry.pending || registry.generation !== original.generation) throw new HandoffPolicyError('handoff_policy_target_changed');
    for (const [file, version] of original.files) if (stamp(file, file === original.files[original.files.length - 1][0]) !== version) throw new HandoffPolicyError('handoff_policy_changed');
  }
  async prepare(snapshot: HandoffPolicySnapshot): Promise<void> {
    this.check(snapshot);
    const fresh = await this.read(snapshot.view.projectId);
    if (fresh.revision !== snapshot.revision) throw new HandoffPolicyError('handoff_policy_changed');
    this.check(snapshot);
  }
  async commit(snapshot: HandoffPolicySnapshot, change: HandoffPolicyChange, fence: SettingsCommitPrecondition): Promise<void> {
    await withSettingsSurface('ui', undefined, () => change.kind === 'bounds'
      ? setHandoffTransferBounds(snapshot.view.projectId, change.bounds, fence)
      : setHandoffSecretSettings(snapshot.view.projectId, change.paths, fence));
  }
}
export const remoteHandoffPolicy = new RemoteHandoffPolicy(new HostHandoffPolicy());
