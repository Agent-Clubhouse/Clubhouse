/**
 * Host handlers for remote project parity (#4675): repo-keys, git check/init,
 * project reorder, confined .clubhouse file listing, and project state apply.
 *
 * Every handler delegates to the same host services and validation as the
 * local IPC handlers in src/main/ipc/project-handlers.ts, with deliberate
 * remote hardening differences:
 * - `check-git` and `git-init` additionally enforce `assertAllowedPath` on the
 *   registered project path (local IPC handlers do not call `assertAllowedPath`).
 * - `clubhouse-files` (`listClubhouseFilesConfined`) skips symlinks, sorts
 *   entries deterministically, enforces entry-count and UTF-8 byte caps with a
 *   `truncated` flag, and fails closed on unexpected read errors instead of
 *   swallowing them to `[]` as local `project:list-clubhouse-files` does.
 */
import { execFile } from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { LaunchWrapperConfig, McpCatalogEntry, Project } from '../../shared/types';
import type { ImportRetirementReview, ImportStatus, ImportUserResult } from '../../shared/project-import';
import {
  parseProjectLinksOp,
  type ProjectLinksOp,
  type ProjectLinksView,
} from '../../shared/project-links';
import {
  parseProjectStateOp,
  type ProjectState,
  type ProjectStateOp,
} from '../../shared/project-state';
import { isLaunchCatalog, isLaunchCatalogIds } from '../../shared/remote-agent-launch-catalog';
import { isValidParityId } from '../../shared/remote-agent-parity';
import { refuse, revoked, saving, whileAuthorized, type ParityAccess, type Saving } from './annex-parity-access';
import { bodyFields, emptyBody, idFrom, invalidBody, invalidId, isSafeName, jsonBytes, noLarger, okUnlessCut, roomIn } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';
import {
  writeDefaultMcps as writeDefaultMcpsService,
  writeLaunchWrapper as writeLaunchWrapperService,
  writeMcpCatalog as writeMcpCatalogService,
} from './agent-settings-service';
import { isInsideGitRepo } from './git-service';
import { assertAllowedPath } from './path-sandbox';
import { ImportError } from './project-import/types';
import {
  retireProjectImportForUser,
  reviewProjectImportRetirementForUser,
} from './project-import/user-operations';
import { changeProjectLinksFromController } from './project-links-store';
import { repoKeysFor } from './project-repo-keys';
import { resetProjectDirectory } from './project-reset';
import * as projectStateStore from './project-state-store';
import * as projectStore from './project-store';
import { isPlainRecord } from '../../shared/records';

export interface ConfinedClubhouseFilesResult {
  files: string[];
  truncated: boolean;
}

export interface ImportRetireCommitHooks {
  precondition?: () => void;
  onCommitted?: () => void;
}

export interface AnnexProjectParityDeps {
  listProjects: () => Promise<Project[]>;
  reorderProjects: (orderedIds: string[], precondition?: () => void) => Promise<Project[]>;
  repoKeysFor: (projects: ReadonlyArray<{ id: string; path: string }>) => Promise<Record<string, string>>;
  isInsideGitRepo: (dirPath: string) => Promise<boolean>;
  gitInit: (dirPath: string) => Promise<boolean>;
  assertAllowedPath: (dirPath: string) => Promise<void>;
  listClubhouseFiles: (projectPath: string) => Promise<ConfinedClubhouseFilesResult>;
  isProjectStateReady: () => boolean;
  applyProjectStateChange: (op: ProjectStateOp) => boolean;
  getProjectState: () => ProjectState;
  writeLaunchWrapper: (
    projectPath: string,
    wrapper: LaunchWrapperConfig | undefined,
    precondition?: () => void,
    options?: { clearCatalogSnapshot?: boolean },
  ) => Promise<void>;
  writeMcpCatalog: (
    projectPath: string,
    catalog: McpCatalogEntry[],
    precondition?: () => void,
  ) => Promise<void>;
  writeDefaultMcps: (
    projectPath: string,
    mcpIds: string[],
    precondition?: () => void,
  ) => Promise<void>;
  applyProjectLinks: (
    op: ProjectLinksOp,
    current: () => boolean,
  ) => Promise<{ view: ProjectLinksView; committed: boolean }>;
  clubhouseDirExists: (projectPath: string) => Promise<boolean>;
  resetProject: (
    projectPath: string,
    precondition?: () => void,
    onDeleteStarted?: () => void,
  ) => Promise<void>;
  reviewImportRetirement: (
    agentId: string,
    importId: string,
    destination: string,
  ) => Promise<ImportUserResult<ImportRetirementReview>>;
  retireImport: (
    reviewId: string,
    hooks?: ImportRetireCommitHooks,
  ) => Promise<ImportUserResult<ImportStatus>>;
  broadcastSnapshotRefresh: () => void;
}

export const MAX_PROJECT_IDS = 1000;
export const MAX_CLUBHOUSE_FILES = 10_000;
export const MAX_CLUBHOUSE_FILES_BYTES = 512 * 1024;
export const MAX_REPO_KEYS_BYTES = 256 * 1024;
export const MAX_PROJECTS_REPLY_BYTES = 512 * 1024;
export const MAX_PROJECT_STATE_REPLY_BYTES = 512 * 1024;
export const MAX_PROJECT_LINKS_REPLY_BYTES = 512 * 1024;
export const MAX_LAUNCH_WRAPPER_BYTES = 256 * 1024;
export const MAX_MCP_CATALOG_BYTES = 256 * 1024;
export const MAX_DEFAULT_MCPS_BYTES = 256 * 1024;
export const MAX_IMPORT_RETIRE_REPLY_BYTES = 128 * 1024;
export const MAX_LAUNCH_WRAPPER_ENV_ENTRIES = 256;
export const MAX_LAUNCH_WRAPPER_ENV_KEY_LENGTH = 256;
export const MAX_LAUNCH_WRAPPER_TEXT_LENGTH = 65_536;
export const MAX_RESET_CONFIRM_NAME_LENGTH = 256;
/** Covers 6x JSON \uXXXX escaping of 256 KiB write payloads and MAX_PROJECT_IDS (1000) x 240-char parity IDs plus wrapper JSON. */
export const PROJECT_PARITY_WRITE_MAX_BYTES = 1600 * 1024;
const GIT_INIT_TIMEOUT_MS = 10_000;

/** What each kind of operation carries. */
const PROJECT_LINKS_OP_FIELDS: Record<ProjectLinksOp['type'], readonly string[]> = {
  link: ['type', 'a', 'b'],
  keepSeparate: ['type', 'a', 'b'],
  unlink: ['type', 'a'],
  split: ['type', 'a'],
};
const PROJECT_STATE_OP_FIELDS: Record<ProjectStateOp['type'], readonly string[]> = {
  setPinned: ['type', 'projectId', 'pinned'],
  setInactive: ['type', 'projectId', 'inactive', 'at'],
  markActivity: ['type', 'projectId', 'at'],
  seedActivity: ['type', 'projectIds', 'at'],
  setIdleDays: ['type', 'days'],
  forget: ['type', 'projectIds'],
};

const ok = (body: unknown): ParityReply => ({ status: 200, body });

/** The operation a body asks for, with nothing in it that its kind doesn't take. */
function opFrom<Op>(body: unknown, fields: Record<string, readonly string[]>, parse: (raw: unknown) => Op | null): Op {
  const { op } = bodyFields(body, ['op']);
  const allowed = isPlainRecord(op) && Object.entries(fields).find(([type]) => type === op.type)?.[1];
  return (allowed && parse(bodyFields(op, allowed))) || invalidBody();
}

function stateOpFrom(body: unknown): ProjectStateOp {
  const op = opFrom(body, PROJECT_STATE_OP_FIELDS, parseProjectStateOp);
  const ids = 'projectIds' in op ? op.projectIds : 'projectId' in op ? [op.projectId] : [];
  if (ids.length > MAX_PROJECT_IDS) return invalidBody();
  return ids.every(isValidParityId) ? op : invalidId();
}

const linksOpFrom = (body: unknown): ProjectLinksOp => opFrom(body, PROJECT_LINKS_OP_FIELDS, (raw) => {
  try {
    return parseProjectLinksOp(raw);
  } catch {
    // telemetry-exempt: answered as invalid_body, without what was sent.
    return null;
  }
});

function orderFrom(body: unknown): string[] {
  const { orderedIds } = bodyFields(body, ['orderedIds']);
  if (!Array.isArray(orderedIds) || orderedIds.length > MAX_PROJECT_IDS) return invalidBody();
  return orderedIds.every(isValidParityId) ? orderedIds : invalidId();
}

const textFrom = (value: unknown, max = MAX_LAUNCH_WRAPPER_TEXT_LENGTH): string => (
  typeof value === 'string' && value.length <= max && !value.includes('\0') ? value : invalidBody()
);

/** Named things, each read with `read`. */
function namedFrom<T>(raw: unknown, maxCount: number, isName: (name: string) => boolean, read: (value: unknown) => T): Record<string, T> {
  const entries = isPlainRecord(raw) ? Object.entries(raw) : invalidBody();
  if (entries.length > maxCount || !entries.every(([name]) => textFrom(name) && isSafeName(name) && isName(name))) return invalidBody();
  return Object.fromEntries(entries.map(([name, value]) => [name, read(value)]));
}

/** The launch wrapper to save, or null to remove it. */
function wrapperFrom(body: unknown): LaunchWrapperConfig | null {
  const { wrapper } = bodyFields(body, ['wrapper']);
  if (wrapper === null) return null;
  const { binary, separator, orchestratorMap, env, refreshCommandId, contributingPluginId } =
    bodyFields(wrapper, ['binary', 'separator', 'orchestratorMap', 'env', 'refreshCommandId', 'contributingPluginId']);
  return noLarger({
    binary: textFrom(binary) || invalidBody(),
    separator: textFrom(separator),
    orchestratorMap: namedFrom(orchestratorMap, 100, (name) => name.length <= 1024, (cli) => ({ subcommand: textFrom(bodyFields(cli, ['subcommand']).subcommand) })),
    ...(env !== undefined && {
      env: namedFrom(env, MAX_LAUNCH_WRAPPER_ENV_ENTRIES, (name) => name.length <= MAX_LAUNCH_WRAPPER_ENV_KEY_LENGTH && !name.includes('='), (value) => textFrom(value)),
    }),
    ...(refreshCommandId !== undefined && { refreshCommandId: textFrom(refreshCommandId) }),
    ...(contributingPluginId !== undefined && { contributingPluginId: textFrom(contributingPluginId) }),
  }, MAX_LAUNCH_WRAPPER_BYTES);
}

function catalogFrom(body: unknown): McpCatalogEntry[] {
  const { catalog } = bodyFields(body, ['catalog']);
  return isLaunchCatalog(catalog) ? noLarger(catalog, MAX_MCP_CATALOG_BYTES) : invalidBody();
}

function mcpIdsFrom(body: unknown): string[] {
  const { mcpIds } = bodyFields(body, ['mcpIds']);
  return isLaunchCatalogIds(mcpIds) ? noLarger(mcpIds, MAX_DEFAULT_MCPS_BYTES) : invalidBody();
}

/** Text fields that may not be empty, each at most as long as it says. */
function textsFrom<Name extends string>(body: unknown, limits: Record<Name, number>): Record<Name, string> {
  const fields = bodyFields(body, Object.keys(limits)) as Record<Name, unknown>;
  for (const [name, max] of Object.entries(limits) as Array<[Name, number]>) {
    const value = fields[name];
    if (typeof value !== 'string' || value.length === 0 || value.length > max) return invalidBody();
  }
  return fields as Record<Name, string>;
}

function cappedLinks(view: ProjectLinksView): ParityReply {
  if (jsonBytes(view) <= MAX_PROJECT_LINKS_REPLY_BYTES) return ok({ view });
  const { take } = roomIn({ ...view, links: [], keptSeparate: [], ...(view.inactive && { inactive: [] }) }, MAX_PROJECT_LINKS_REPLY_BYTES);
  return okUnlessCut({ view: {
    revision: view.revision,
    links: take(view.links),
    keptSeparate: take(view.keptSeparate),
    ...(view.inactive && { inactive: take(view.inactive) }),
  } }, true);
}

function cappedState(state: ProjectState): ParityReply {
  if (jsonBytes(state) <= MAX_PROJECT_STATE_REPLY_BYTES) return ok({ state });
  const { idleDays } = state;
  const { take, takeNamed } = roomIn({ pinnedProjectIds: [], inactiveProjectIds: [], projectActivity: {}, idleDays }, MAX_PROJECT_STATE_REPLY_BYTES);
  return okUnlessCut({ state: {
    pinnedProjectIds: take(state.pinnedProjectIds, MAX_PROJECT_IDS),
    inactiveProjectIds: take(state.inactiveProjectIds, MAX_PROJECT_IDS),
    projectActivity: takeNamed(state.projectActivity, MAX_PROJECT_IDS),
    idleDays,
  } }, true);
}

/** Where a failure to link projects comes from is only in its words. */
function linkRefusal(error: unknown): ParityReply | undefined {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Project link pairing changed.') return revoked();
  if (message === 'Annex identity is not ready for project links.') return refuse(409, 'project_links_not_ready');
  if (/isn[’']t paired now/.test(message)) return refuse(409, 'peer_not_paired');
  if (message === 'Too many project link records.') return refuse(409, 'project_links_limit_reached');
  if (message.startsWith('Only a paired controller')) return refuse(403, 'peer_role_not_allowed');
  return /^Invalid (remote )?project|^A project cannot link to itself\.$/.test(message) ? refuse(400, 'invalid_body') : undefined;
}

function runGitInit(dirPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('git', ['init'], { cwd: dirPath, timeout: GIT_INIT_TIMEOUT_MS, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

/** Recursively lists entries under `<projectPath>/.clubhouse` without following symlinks. */
export async function listClubhouseFilesConfined(
  projectPath: string,
  limits?: { maxFiles?: number; maxBytes?: number },
): Promise<ConfinedClubhouseFilesResult> {
  const maxFiles = limits?.maxFiles ?? MAX_CLUBHOUSE_FILES;
  const maxBytes = limits?.maxBytes ?? MAX_CLUBHOUSE_FILES_BYTES;
  const clubhouseDir = path.join(projectPath, '.clubhouse');
  let rootStat: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    rootStat = await fsp.lstat(clubhouseDir);
  } catch {
    // telemetry-exempt: missing .clubhouse directory is an expected empty result
    return { files: [], truncated: false };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { files: [], truncated: false };

  const { take, wasCut } = roomIn([], maxBytes);
  const files: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (wasCut()) return;
      if (entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      files.push(...take([entry.isDirectory() ? `${rel}/` : rel], maxFiles - files.length));
      if (entry.isDirectory() && !wasCut()) await walk(path.join(dir, entry.name), rel);
    }
  };
  await walk(clubhouseDir, '');
  return { files, truncated: wasCut() };
}

export function createAnnexProjectParityHost(deps: AnnexProjectParityDeps) {
  /** A route about one project here, whose folder may be used. `parse` reads the body before anything is asked. */
  function aboutProject<Input>(parse: (body: unknown) => Input, run: (access: ParityAccess, project: Project, input: Input) => Promise<ParityReply>) {
    return (idRaw: string, body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
      const id = idFrom(idRaw);
      const input = parse(body);
      const project = (await access.step(() => deps.listProjects())).find((p) => p.id === id);
      if (!project) return refuse(404, 'project_not_found');
      await access.step(() => deps.assertAllowedPath(project.path), () => refuse(403, 'path_not_allowed'));
      return run(access, project, input);
    });
  }

  const readProject = (run: (access: ParityAccess, project: Project) => Promise<ParityReply>) => (idRaw: string, authorized: () => boolean) =>
    aboutProject(emptyBody, run)(idRaw, undefined, authorized);

  /** A route with a body and no project in its path. */
  const withBody = <Input>(parse: (body: unknown) => Input, run: (access: ParityAccess, input: Input, authorized: () => boolean) => Promise<ParityReply>) =>
    (body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => run(access, parse(body), authorized));

  /** Makes a change that every connected computer is to see. */
  const change = (access: ParityAccess, work: (at: Saving) => Promise<ParityReply>, refusal?: (error: unknown) => ParityReply | undefined) =>
    saving(access, work, { shown: deps.broadcastSnapshotRefresh, refusal });

  const readRepoKeys = (authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async ({ step }) => {
    const projects = await step(() => deps.listProjects());
    const found = await step(() => deps.repoKeysFor(projects));
    const { takeNamed, wasCut } = roomIn({}, MAX_REPO_KEYS_BYTES);
    return okUnlessCut({ repoKeys: takeNamed(found, MAX_PROJECT_IDS) }, wasCut());
  });

  const checkGit = readProject(async ({ step }, project) => ok({ isGitRepo: await step(() => deps.isInsideGitRepo(project.path)) }));

  const listClubhouseFiles = readProject(async ({ step }, project) => {
    const { files, truncated } = await step(() => deps.listClubhouseFiles(project.path));
    return okUnlessCut({ files }, truncated);
  });

  const gitInit = aboutProject(emptyBody, (access, project) => saving(access, async ({ made }) => {
    const done = await deps.gitInit(project.path);
    if (done) made();
    return ok({ ok: done });
  }));

  const reorderProjects = withBody(orderFrom, (access, orderedIds) => change(access, async ({ check, made }) => {
    const projects = await deps.reorderProjects(orderedIds, check);
    made();
    const { take, wasCut } = roomIn([], MAX_PROJECTS_REPLY_BYTES);
    return okUnlessCut({ projects: take(projects, MAX_PROJECT_IDS) }, wasCut());
  }));

  const applyProjectState = withBody(stateOpFrom, async (access, op) => {
    if (!deps.isProjectStateReady()) return refuse(409, 'project_state_not_ready');
    return change(access, async ({ made }) => {
      if (deps.applyProjectStateChange(op)) made();
      return cappedState(deps.getProjectState());
    });
  });

  /** A route that saves one of the settings a project starts its agents with. */
  const saveSetting = <Input>(parse: (body: unknown) => Input, save: (projectPath: string, input: Input, check: () => void) => Promise<void>, saved: (input: Input) => object) =>
    aboutProject(parse, (access, project, input) => change(access, async ({ check, made }) => {
      await save(project.path, input, check);
      made();
      return ok({ ok: true, ...saved(input) });
    }));

  const writeLaunchWrapper = saveSetting(wrapperFrom, (projectPath, wrapper, check) => (
    wrapper ? deps.writeLaunchWrapper(projectPath, wrapper, check) : deps.writeLaunchWrapper(projectPath, undefined, check, { clearCatalogSnapshot: true })
  ), (wrapper) => {
    if (!wrapper) return { configured: false };
    const { binary, separator, env = {} } = wrapper;
    // The names only: values may be secrets.
    const envNames = Object.keys(env).sort();
    return { configured: true, binary, separator, envNames, hasEnv: envNames.length > 0 };
  });

  const writeMcpCatalog = saveSetting(catalogFrom, deps.writeMcpCatalog, (catalog) => ({ count: catalog.length }));

  const writeDefaultMcps = saveSetting(mcpIdsFrom, deps.writeDefaultMcps, (mcpIds) => ({ mcpIds }));

  const applyProjectLinks = withBody(linksOpFrom, (access, op, authorized) => change(access, async ({ made }) => {
    const { view, committed } = await deps.applyProjectLinks(op, authorized);
    if (committed) made();
    return cappedLinks(view);
  }, linkRefusal));

  const resetProject = aboutProject((body) => {
    const { confirmName } = textsFrom(body, { confirmName: MAX_RESET_CONFIRM_NAME_LENGTH });
    return textFrom(confirmName);
  }, async (access, project, confirmName) => {
    if (confirmName !== (project.displayName || project.name)) return refuse(400, 'confirmation_required');
    if (!(await access.step(() => deps.clubhouseDirExists(project.path)))) return ok({ ok: true });
    return change(access, async ({ check, made }) => {
      await deps.resetProject(project.path, check, made);
      made();
      return ok({ ok: true });
    }, () => ok({ ok: false })); // Like Reset project on this computer, which says only that it didn't work.
  });

  const importReply = (result: ImportUserResult<unknown>): ParityReply => (
    jsonBytes(result) > MAX_IMPORT_RETIRE_REPLY_BYTES ? refuse(500, 'response_too_large') : ok(result)
  );

  const reviewImportRetirement = withBody(
    (body) => textsFrom(body, { agentId: 200, importId: 200, destination: 4096 }),
    async ({ step }, { agentId, importId, destination }) => importReply(await step(() => deps.reviewImportRetirement(agentId, importId, destination))),
  );

  const retireImport = withBody((body) => textsFrom(body, { reviewId: 200 }), (access, { reviewId }, authorized) => change(access, async ({ made }) => (
    importReply(await deps.retireImport(reviewId, {
      // The import service turns its own errors into a result, and access is checked again after it.
      precondition: () => { if (!authorized()) throw new ImportError('authorization_revoked', 'This device is no longer authorized.'); },
      onCommitted: made,
    }))
  )));

  return {
    readRepoKeys,
    checkGit,
    gitInit,
    reorderProjects,
    listClubhouseFiles,
    applyProjectState,
    writeLaunchWrapper,
    writeMcpCatalog,
    writeDefaultMcps,
    applyProjectLinks,
    resetProject,
    reviewImportRetirement,
    retireImport,
  };
}

/** Builds the default host wired with lazy service wrappers (never eager references). */
export function createDefaultAnnexProjectParityHost(broadcastSnapshotRefresh: () => void) {
  return createAnnexProjectParityHost({
    listProjects: () => projectStore.list(),
    reorderProjects: (orderedIds, precondition) =>
      (precondition ? projectStore.reorder(orderedIds, precondition) : projectStore.reorder(orderedIds)),
    repoKeysFor: (projects) => repoKeysFor(projects),
    isInsideGitRepo: (dirPath) => isInsideGitRepo(dirPath),
    gitInit: (dirPath) => runGitInit(dirPath),
    assertAllowedPath: (dirPath) => assertAllowedPath(dirPath),
    listClubhouseFiles: (projectPath) => listClubhouseFilesConfined(projectPath),
    isProjectStateReady: () => projectStateStore.isProjectStateReady(),
    applyProjectStateChange: (op) => projectStateStore.applyProjectStateChange(op),
    getProjectState: () => projectStateStore.getProjectState(),
    writeLaunchWrapper: (projectPath, wrapper, precondition, options) => {
      if (options) return writeLaunchWrapperService(projectPath, wrapper, precondition, options);
      if (precondition) return writeLaunchWrapperService(projectPath, wrapper, precondition);
      return writeLaunchWrapperService(projectPath, wrapper);
    },
    writeMcpCatalog: (projectPath, catalog, precondition) =>
      (precondition ? writeMcpCatalogService(projectPath, catalog, precondition) : writeMcpCatalogService(projectPath, catalog)),
    writeDefaultMcps: (projectPath, mcpIds, precondition) =>
      (precondition ? writeDefaultMcpsService(projectPath, mcpIds, precondition) : writeDefaultMcpsService(projectPath, mcpIds)),
    applyProjectLinks: (op, current) => changeProjectLinksFromController(op, current),
    clubhouseDirExists: async (projectPath) => {
      try {
        await fsp.lstat(path.join(projectPath, '.clubhouse'));
        return true;
      } catch {
        // telemetry-exempt: missing .clubhouse directory is an expected no-op reset.
        return false;
      }
    },
    resetProject: (projectPath, precondition, onDeleteStarted) => {
      if (onDeleteStarted) return resetProjectDirectory(projectPath, precondition, onDeleteStarted);
      if (precondition) return resetProjectDirectory(projectPath, precondition);
      return resetProjectDirectory(projectPath);
    },
    reviewImportRetirement: (agentId, importId, destination) =>
      reviewProjectImportRetirementForUser(agentId, importId, destination),
    retireImport: (reviewId, hooks) =>
      (hooks ? retireProjectImportForUser(reviewId, hooks) : retireProjectImportForUser(reviewId)),
    broadcastSnapshotRefresh,
  });
}
