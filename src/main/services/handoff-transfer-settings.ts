import { readHandoffMetadata } from './handoff-metadata-read';
import { HANDOFF_TRANSFER_DEFAULTS, validateHandoffBounds, type HandoffTransferBounds } from '../../shared/handoff-manifest';
import { CommittedProjectSettings, isProjectId, parseProjectSettings, settingsOfProject } from './handoff-project-settings';
import { createGuardedDisk } from './replica-store';
import type { SettingsCommitPrecondition } from './settings-store';
import { currentSettingsOrigin, auditChanged } from './settings-audit';
import { peekProjects } from './project-store';

const parse = (raw: unknown) => parseProjectSettings<HandoffTransferBounds>(raw, 'Invalid handoff transfer limits.', (id, bounds) => {
  if (!isProjectId(id)) throw new Error('Invalid handoff transfer project.');
  validateHandoffBounds(bounds);
});
let singleton: CommittedProjectSettings<HandoffTransferBounds> | undefined;
const store = () => singleton ??= new CommittedProjectSettings(createGuardedDisk<ReturnType<typeof parse>>('handoff-transfer-settings.json', { v: 1, projects: {} }, parse,
  'Handoff transfer settings are unreadable and have not been overwritten.'), parse);
async function project(id: string): Promise<void> {
  if (!isProjectId(id) || !(await peekProjects()).some((entry) => entry.id === id)) throw new Error('Choose a registered project for handoff limits.');
}
export async function getHandoffTransferBounds(projectId: string): Promise<HandoffTransferBounds> {
  await project(projectId); return store().get(projectId) ?? { ...HANDOFF_TRANSFER_DEFAULTS };
}
/** Committed policy inspection without loading the mutating settings-store path. */
export function inspectHandoffTransferBounds(projectId: string): HandoffTransferBounds {
  const raw = readHandoffMetadata('handoff-transfer-settings.json', 1024 * 1024);
  return (raw === undefined ? undefined : settingsOfProject(parse(raw), projectId)) ?? { ...HANDOFF_TRANSFER_DEFAULTS };
}
export async function setHandoffTransferBounds(projectId: string, raw: unknown, precondition?: SettingsCommitPrecondition): Promise<HandoffTransferBounds> {
  const origin = currentSettingsOrigin();
  if (origin.surface !== 'ui' || origin.actorId) throw new Error('Only the person can change handoff transfer limits in project settings.');
  await project(projectId);
  const bounds = validateHandoffBounds(raw as HandoffTransferBounds);
  await store().set(projectId, () => bounds, precondition);
  await auditChanged('project', 'handoff.transfer_bounds', projectId);
  return getHandoffTransferBounds(projectId);
}
export function _resetHandoffTransferSettingsForTesting(): void { singleton = undefined; }
