/**
 * Main-process `PluginBroker` method implementations for scoped storage,
 * settings, files (including `externalRoots` / `forRoot`), file watching,
 * and workspace (`workspace.*`, `workspace.forPlugin.*`, `workspace.forProject.*`)
 * (#4939 step 5).
 *
 * Security invariants:
 * - Every filesystem root (KV dir, `files/<projectId>` data dir, project root,
 *   external root, workspace root, cross-plugin workspace root, cross-project
 *   data root) is computed strictly IN MAIN from the authenticated `port1`
 *   binding (`ctx.pluginId`, `ctx.projectId`, trusted `ctx.manifest`, and
 *   main-side `projectStore` / `_system` KV settings). Nothing about roots or
 *   plugin identity is ever taken from the request.
 * - Reserved namespaces (`_system`, `_agentconfig:*`, any `_`-prefixed or
 *   invalid ID) are unreachable from any port.
 * - Every path is verified both logically and after symlink resolution via
 *   `resolveRealPath` / `resolveLocation` (`path-sandbox.ts`), blocking path
 *   traversal, symlink escape, and dangling-symlink writes.
 * - Permission checks follow `PERMISSION_HIERARCHY` via `PluginBroker`
 *   (a parent never satisfies a child; a child always requires its parent).
 * - `workspace.forPlugin.*` is strictly read-only and requires bilateral
 *   consent (`workspace.cross-plugin` on caller + `workspace.shared` on target).
 * - `workspace.forProject.*` requires `workspace.cross-project` and bilateral
 *   enablement of the plugin in the target project.
 * - `settings.set` refuses writes to any key declared as an `externalRoots`
 *   `settingKey` so a plugin cannot redirect its own external file roots.
 * - All active `fs.FSWatcher` handles opened by an activation are released on
 *   `*.watch.dispose` AND automatically when the port is revoked or closed.
 */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { app, shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { isValidPluginId } from '../../shared/manifest-validator';
import { isReservedPluginNamespace } from '../../shared/plugin-broker-protocol';
import type {
  DirectoryEntry,
  FileEvent,
  PluginManifest,
  PluginPermission,
} from '../../shared/plugin-types';
import type { FileSearchOptions, Project } from '../../shared/types';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import * as fileService from './file-service';
import { compileWatchGlob } from './file-watch-service';
import { resolveLocation, resolveRealPath } from './path-sandbox';
import {
  hasBrokerPermission,
  PluginBrokerError,
  PluginBrokerNamespaceError,
  type PluginBroker,
  type PluginBrokerCallContext,
  type PluginBrokerMethodDefinition,
} from './plugin-broker';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as pluginStorage from './plugin-storage';
import * as projectStore from './project-store';

const MAX_KEY_LENGTH = 256;
const MAX_PATH_LENGTH = 4096;
const MAX_GLOB_LENGTH = 512;
const MAX_SUBSCRIPTION_ID_LENGTH = 128;
const MAX_QUERY_LENGTH = 1024;
const MAX_PENDING_WATCH_EVENTS = 1000;
const DEFAULT_WATCH_DEBOUNCE_MS = 150;
const DEFAULT_MAX_WATCHES_PER_ACTIVATION = 16;

const SUBSCRIPTION_ID_REGEX = /^[a-zA-Z0-9._:-]+$/;
const FORBIDDEN_SETTING_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface PluginBrokerDataDeps {
  readonly getGlobalPluginDataDir?: () => string;
  readonly getHomeDir?: () => string;
  readonly listProjects?: () => Promise<Project[]>;
  readonly getManifest?: (pluginId: string) => PluginManifest | undefined;
  readonly isPluginEnabledInProject?: (pluginId: string, projectId: string) => Promise<boolean>;
  readonly showItemInFolder?: (fullPath: string) => void;
  readonly broadcastSettingSynced?: (payload: {
    pluginId: string;
    scope: string;
    key: string;
    value: unknown;
  }) => void;
  readonly resolveRealPath?: (p: string) => Promise<string>;
  readonly resolveLocation?: (p: string) => Promise<string>;
  readonly watchFs?: typeof fs.watch;
  readonly watchDebounceMs?: number;
  readonly maxWatchesPerActivation?: number;
}

interface ResolvedDataDeps {
  readonly getGlobalPluginDataDir: () => string;
  readonly getHomeDir: () => string;
  readonly listProjects: () => Promise<Project[]>;
  readonly getManifest: (pluginId: string) => PluginManifest | undefined;
  readonly isPluginEnabledInProject: (pluginId: string, projectId: string) => Promise<boolean>;
  readonly showItemInFolder: (fullPath: string) => void;
  readonly broadcastSettingSynced: (payload: {
    pluginId: string;
    scope: string;
    key: string;
    value: unknown;
  }) => void;
  readonly resolveRealPath: (p: string) => Promise<string>;
  readonly resolveLocation: (p: string) => Promise<string>;
  readonly watchFs: typeof fs.watch;
  readonly watchDebounceMs: number;
  readonly maxWatchesPerActivation: number;
}

function resolveDeps(deps: PluginBrokerDataDeps = {}): ResolvedDataDeps {
  const resolveRealPathFn = deps.resolveRealPath ?? resolveRealPath;
  const resolveLocationFn = deps.resolveLocation ?? (deps.resolveRealPath
    ? async (p: string) => {
        const abs = path.isAbsolute(p) ? p : path.resolve(p);
        return path.join(await resolveRealPathFn(path.dirname(abs)), path.basename(abs));
      }
    : resolveLocation);

  return {
    getGlobalPluginDataDir: deps.getGlobalPluginDataDir ?? pluginStorage.getGlobalPluginDataDir,
    getHomeDir: deps.getHomeDir ?? (() => app.getPath('home')),
    listProjects: deps.listProjects ?? projectStore.list,
    getManifest: deps.getManifest ?? pluginManifestRegistry.getManifest,
    isPluginEnabledInProject: deps.isPluginEnabledInProject ?? (async (pluginId: string, projectId: string) => {
      if (!isSafeKeySegment(projectId)) return false;
      const enabled = await pluginStorage.readKey({
        pluginId: '_system',
        scope: 'global',
        key: `project-enabled-${projectId}`,
      });
      return Array.isArray(enabled) && enabled.includes(pluginId);
    }),
    showItemInFolder: deps.showItemInFolder ?? ((fullPath: string) => { shell.showItemInFolder(fullPath); }),
    broadcastSettingSynced: deps.broadcastSettingSynced ?? ((payload) => {
      try {
        broadcastToAllWindows(IPC.PLUGIN.SETTING_SYNCED, payload);
      } catch {
        // telemetry-exempt: best-effort renderer mirror when no host windows are open
      }
    }),
    resolveRealPath: resolveRealPathFn,
    resolveLocation: resolveLocationFn,
    watchFs: deps.watchFs ?? fs.watch,
    watchDebounceMs: deps.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS,
    maxWatchesPerActivation: deps.maxWatchesPerActivation ?? DEFAULT_MAX_WATCHES_PER_ACTIVATION,
  };
}

// ── Param validators ─────────────────────────────────────────────────────

function asPlainObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Params must be an object');
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('Params must be a plain object');
  }
  return raw as Record<string, unknown>;
}

function isSafeKeySegment(segment: string): boolean {
  return (
    segment.length > 0
    && segment.length <= MAX_KEY_LENGTH
    && segment !== '.'
    && segment !== '..'
    && !/[/\\\0]/.test(segment)
  );
}

function requireSafeKey(value: unknown): string {
  if (typeof value !== 'string' || !isSafeKeySegment(value)) {
    throw new Error('Invalid storage key');
  }
  return value;
}

function requireSettingKey(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_KEY_LENGTH
    || value.includes('\0')
    || FORBIDDEN_SETTING_KEYS.has(value)
  ) {
    throw new Error('Invalid setting key');
  }
  return value;
}

function requirePathArg(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH || value.includes('\0')) {
    throw new Error('Invalid path');
  }
  return value;
}

function optionalPathArg(value: unknown, fallback = '.'): string {
  if (value === undefined) return fallback;
  return requirePathArg(value);
}

function optionalRootArg(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_KEY_LENGTH || value.includes('\0')) {
    throw new Error('Invalid external root name');
  }
  return value;
}

function requireContentArg(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Content must be a string');
  }
  return value;
}

function requireSubscriptionId(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_SUBSCRIPTION_ID_LENGTH
    || !SUBSCRIPTION_ID_REGEX.test(value)
  ) {
    throw new Error('Invalid subscriptionId');
  }
  return value;
}

function requireRelativeGlob(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_GLOB_LENGTH
    || value.includes('\0')
  ) {
    throw new Error('Invalid watch glob');
  }
  if (/^[\\/]/.test(value) || /^[A-Za-z]:/.test(value)) {
    throw new Error('Watch glob must be relative');
  }
  const segments = value.split(/[/\\]/);
  if (segments.some((s) => s === '..')) {
    throw new Error('Watch glob must not contain traversal segments');
  }
  return value;
}

function optionalReadTreeOptions(raw: unknown): { includeHidden?: boolean; depth?: number } | undefined {
  if (raw === undefined) return undefined;
  const obj = asPlainObject(raw);
  const out: { includeHidden?: boolean; depth?: number } = {};
  if (obj.includeHidden !== undefined) {
    if (typeof obj.includeHidden !== 'boolean') throw new Error('includeHidden must be boolean');
    out.includeHidden = obj.includeHidden;
  }
  if (obj.depth !== undefined) {
    if (typeof obj.depth !== 'number' || !Number.isInteger(obj.depth) || obj.depth < 0 || obj.depth > 64) {
      throw new Error('depth must be a bounded non-negative integer');
    }
    out.depth = obj.depth;
  }
  return out;
}

function optionalSearchOptions(raw: unknown): FileSearchOptions | undefined {
  if (raw === undefined) return undefined;
  const obj = asPlainObject(raw);
  const out: FileSearchOptions = {};
  if (obj.caseSensitive !== undefined) {
    if (typeof obj.caseSensitive !== 'boolean') throw new Error('caseSensitive must be boolean');
    out.caseSensitive = obj.caseSensitive;
  }
  if (obj.wholeWord !== undefined) {
    if (typeof obj.wholeWord !== 'boolean') throw new Error('wholeWord must be boolean');
    out.wholeWord = obj.wholeWord;
  }
  if (obj.regex !== undefined) {
    if (typeof obj.regex !== 'boolean') throw new Error('regex must be boolean');
    out.regex = obj.regex;
  }
  if (obj.includeGlobs !== undefined) {
    if (!Array.isArray(obj.includeGlobs) || obj.includeGlobs.length > 64 || !obj.includeGlobs.every((g) => typeof g === 'string' && g.length <= MAX_GLOB_LENGTH && !g.includes('\0'))) {
      throw new Error('includeGlobs must be string[]');
    }
    out.includeGlobs = [...obj.includeGlobs];
  }
  if (obj.excludeGlobs !== undefined) {
    if (!Array.isArray(obj.excludeGlobs) || obj.excludeGlobs.length > 64 || !obj.excludeGlobs.every((g) => typeof g === 'string' && g.length <= MAX_GLOB_LENGTH && !g.includes('\0'))) {
      throw new Error('excludeGlobs must be string[]');
    }
    out.excludeGlobs = [...obj.excludeGlobs];
  }
  if (obj.maxResults !== undefined) {
    if (typeof obj.maxResults !== 'number' || !Number.isInteger(obj.maxResults) || obj.maxResults < 1 || obj.maxResults > 10_000) {
      throw new Error('maxResults must be a positive integer');
    }
    out.maxResults = obj.maxResults;
  }
  if (obj.contextLines !== undefined) {
    if (typeof obj.contextLines !== 'number' || !Number.isInteger(obj.contextLines) || obj.contextLines < 0 || obj.contextLines > 20) {
      throw new Error('contextLines must be a small non-negative integer');
    }
    out.contextLines = obj.contextLines;
  }
  return out;
}

// ── Path confinement helpers ─────────────────────────────────────────────

function isPathContained(targetPath: string, rootPath: string): boolean {
  const normRoot = path.resolve(rootPath);
  const normTarget = path.resolve(targetPath);
  const cmpRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  if (cmpTarget === cmpRoot) return true;
  const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
  return cmpTarget.startsWith(prefix);
}

function pathsEqual(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === 'win32' ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

function isAbsoluteInput(p: string): boolean {
  return path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.startsWith('\\\\');
}

function isWindowsDriveRelative(p: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(p);
}

function hasParentTraversalSegment(p: string): boolean {
  return p.split(/[/\\]/).some((seg) => seg === '..');
}

export interface CanonicalRootPin {
  /** Trusted anchor directory (e.g. `projectPath` or `getGlobalPluginDataDir()`). */
  readonly anchor: string;
  /** Fixed relative path segments from `anchor` to the exact plugin-owned root. */
  readonly segments: readonly string[];
}

interface ScopedPathOptions {
  /** Check the symlink's own location instead of its target (for delete/rename). */
  readonly linkItself?: boolean;
  /** Refuse operations targeting the root directory itself (e.g. delete('.')). */
  readonly forbidRoot?: boolean;
  /**
   * Optional canonical anchor + fixed relative segments that `rootDir` MUST
   * canonically equal after symlink resolution (defeating symlinked plugin
   * roots and sibling symlinks such as `plugin-a -> plugin-b` or `_system`).
   */
  readonly canonicalRoot?: CanonicalRootPin;
  readonly resolveRealPathFn?: (p: string) => Promise<string>;
  readonly resolveLocationFn?: (p: string) => Promise<string>;
}

interface ResolvedScopedPath {
  readonly targetPath: string;
  readonly realRoot: string;
}

/**
 * Verify that `path.join(anchor, ...segments)` canonically equals
 * `path.join(resolveRealPath(anchor), ...segments)`. Throws
 * `PluginBrokerNamespaceError` if any intermediate or leaf segment is a symlink
 * redirecting to `_system`, a sibling plugin, or anywhere outside the exact
 * expected location.
 */
async function assertCanonicalRoot(
  pin: CanonicalRootPin,
  resolveRealPathFn: (p: string) => Promise<string>,
): Promise<string> {
  const normAnchor = path.resolve(pin.anchor);
  const realAnchor = await resolveRealPathFn(normAnchor).catch((): null => null);
  if (realAnchor === null) {
    throw new PluginBrokerNamespaceError();
  }
  const expected = path.join(realAnchor, ...pin.segments);
  const actual = await resolveRealPathFn(path.join(normAnchor, ...pin.segments)).catch((): null => null);
  if (actual === null || !pathsEqual(actual, expected)) {
    throw new PluginBrokerNamespaceError();
  }
  return actual;
}

/**
 * Resolve `candidatePath` strictly within `rootDir`, enforcing:
 * 1. No null bytes, Windows drive-relative prefixes, or `..` traversal segments.
 * 2. Logical path containment inside `rootDir`.
 * 3. Canonical realpath containment (following symlinks and dangling symlinks
 *    via `resolveRealPath`, or parent-only via `resolveLocation` for link-level
 *    delete/rename).
 * 4. Optional exact canonical root pinning (`canonicalRoot`) so a symlinked
 *    plugin root or sibling symlink (`plugin-a -> plugin-b` / `_system`) is
 *    always refused.
 */
export async function resolveScopedPath(
  rootDir: string,
  candidatePath: string,
  options: ScopedPathOptions = {},
): Promise<ResolvedScopedPath> {
  if (typeof candidatePath !== 'string' || candidatePath.length === 0 || candidatePath.includes('\0')) {
    throw new PluginBrokerNamespaceError();
  }
  if (isWindowsDriveRelative(candidatePath) || hasParentTraversalSegment(candidatePath)) {
    throw new PluginBrokerNamespaceError();
  }

  const resolveRealPathFn = options.resolveRealPathFn ?? resolveRealPath;
  const resolveLocationFn = options.resolveLocationFn ?? resolveLocation;

  const normRoot = path.resolve(rootDir);
  const resolved = isAbsoluteInput(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(normRoot, candidatePath);

  if (!isPathContained(resolved, normRoot)) {
    throw new PluginBrokerNamespaceError();
  }

  const realRoot = await resolveRealPathFn(normRoot).catch((): null => null);
  if (realRoot === null) {
    throw new PluginBrokerNamespaceError();
  }

  if (options.canonicalRoot !== undefined) {
    const pinnedRoot = await assertCanonicalRoot(options.canonicalRoot, resolveRealPathFn);
    if (!pathsEqual(realRoot, pinnedRoot)) {
      throw new PluginBrokerNamespaceError();
    }
  }

  const realTarget = await (options.linkItself ? resolveLocationFn(resolved) : resolveRealPathFn(resolved)).catch((): null => null);
  if (realTarget === null || !isPathContained(realTarget, realRoot)) {
    throw new PluginBrokerNamespaceError();
  }

  if (options.forbidRoot && pathsEqual(realTarget, realRoot)) {
    throw new PluginBrokerNamespaceError();
  }

  return { targetPath: realTarget, realRoot };
}

// ── Main-computed root helpers ───────────────────────────────────────────

function computeSettingsScope(ctx: PluginBrokerCallContext): string {
  if ((ctx.manifest.scope === 'project' || ctx.manifest.scope === 'dual') && ctx.projectId) {
    if (!isSafeKeySegment(ctx.projectId)) {
      throw new PluginBrokerNamespaceError();
    }
    return ctx.projectId;
  }
  return 'app';
}

async function resolveBoundProjectPath(
  ctx: PluginBrokerCallContext,
  deps: ResolvedDataDeps,
): Promise<string | undefined> {
  if (ctx.projectId === undefined) return undefined;
  if (!isSafeKeySegment(ctx.projectId)) {
    throw new PluginBrokerNamespaceError();
  }
  const projects = await deps.listProjects();
  const project = projects.find((p) => p.id === ctx.projectId);
  if (!project || typeof project.path !== 'string' || project.path.length === 0) {
    throw new PluginBrokerError('invalid_request', 'invalid_params');
  }
  return path.resolve(project.path);
}

async function resolveStorageDirs(
  ctx: PluginBrokerCallContext,
  storageScope: 'project' | 'project-local' | 'global',
  deps: ResolvedDataDeps,
): Promise<{
  pluginStorageDir: string;
  kvDir: string;
  kvCanonicalRoot: CanonicalRootPin;
  projectPath?: string;
}> {
  ctx.assertOwnNamespace(ctx.pluginId);
  const projectPath = storageScope === 'global' ? undefined : await resolveBoundProjectPath(ctx, deps);
  let anchor: string;
  let pluginSegments: readonly string[];
  if (storageScope === 'project' && projectPath) {
    anchor = projectPath;
    pluginSegments = ['.clubhouse', 'plugin-data', ctx.pluginId];
  } else if (storageScope === 'project-local' && projectPath) {
    anchor = projectPath;
    pluginSegments = ['.clubhouse', 'plugin-data-local', ctx.pluginId];
  } else {
    anchor = deps.getGlobalPluginDataDir();
    pluginSegments = [ctx.pluginId];
  }
  const kvSegments = [...pluginSegments, 'kv'] as const;
  const pluginStorageDir = path.join(anchor, ...pluginSegments);
  const kvDir = path.join(anchor, ...kvSegments);

  // Pin both the plugin root and `kv` canonically against the trusted anchor so
  // symlinked plugin roots or sibling symlinks (e.g. `plugin-a -> _system` or
  // `plugin-a -> plugin-b`) cannot pass self-anchored containment.
  await assertCanonicalRoot({ anchor, segments: pluginSegments }, deps.resolveRealPath);
  await assertCanonicalRoot({ anchor, segments: kvSegments }, deps.resolveRealPath);

  return {
    pluginStorageDir,
    kvDir,
    kvCanonicalRoot: { anchor, segments: kvSegments },
    projectPath,
  };
}

async function resolveFilesRoot(
  ctx: PluginBrokerCallContext,
  rootName: string | undefined,
  candidatePath: string | undefined,
  deps: ResolvedDataDeps,
): Promise<{ rootDir: string; canonicalRoot?: CanonicalRootPin }> {
  ctx.assertOwnNamespace(ctx.pluginId);

  if (rootName !== undefined) {
    const entry = ctx.manifest.externalRoots?.find((r) => r.root === rootName);
    if (!entry) {
      throw new PluginBrokerError('permission_denied', 'permission_denied');
    }
    const scope = computeSettingsScope(ctx);
    const saved = await pluginStorage.readKey({
      pluginId: '_system',
      scope: 'global',
      key: `settings-${scope}-${ctx.pluginId}`,
    });
    const settingsObj = saved && typeof saved === 'object' && !Array.isArray(saved)
      ? (saved as Record<string, unknown>)
      : {};
    const rawBase = settingsObj[entry.settingKey];
    if (typeof rawBase !== 'string' || rawBase.length === 0 || rawBase.includes('\0')) {
      throw new PluginBrokerError('invalid_request', 'invalid_params');
    }
    let expanded = rawBase;
    if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) {
      const home = deps.getHomeDir();
      expanded = expanded === '~' ? home : path.join(home, expanded.slice(2));
    }
    if (isWindowsDriveRelative(expanded)) {
      throw new PluginBrokerError('invalid_request', 'invalid_params');
    }
    if (!isAbsoluteInput(expanded)) {
      const projectPath = await resolveBoundProjectPath(ctx, deps);
      if (!projectPath) {
        throw new PluginBrokerError('invalid_request', 'invalid_params');
      }
      expanded = path.resolve(projectPath, expanded);
    }
    return { rootDir: path.resolve(expanded) };
  }

  const globalDataDir = deps.getGlobalPluginDataDir();
  if (ctx.projectId !== undefined && !isSafeKeySegment(ctx.projectId)) {
    throw new PluginBrokerNamespaceError();
  }
  const dataSegments = ctx.projectId
    ? [ctx.pluginId, 'files', ctx.projectId]
    : [ctx.pluginId, 'files'];
  const dataDir = path.join(globalDataDir, ...dataSegments);
  const dataCanonicalRoot: CanonicalRootPin = { anchor: globalDataDir, segments: dataSegments };

  if (ctx.projectId !== undefined) {
    const projectPath = await resolveBoundProjectPath(ctx, deps);
    if (!projectPath) {
      throw new PluginBrokerError('invalid_request', 'invalid_params');
    }
    if (
      candidatePath !== undefined
      && isAbsoluteInput(candidatePath)
      && !isWindowsDriveRelative(candidatePath)
      && !hasParentTraversalSegment(candidatePath)
      && isPathContained(candidatePath, dataDir)
    ) {
      return { rootDir: dataDir, canonicalRoot: dataCanonicalRoot };
    }
    return { rootDir: projectPath };
  }

  return { rootDir: dataDir, canonicalRoot: dataCanonicalRoot };
}

function resolveOwnWorkspaceRoot(
  ctx: PluginBrokerCallContext,
  deps: ResolvedDataDeps,
): { rootDir: string; canonicalRoot: CanonicalRootPin } {
  ctx.assertOwnNamespace(ctx.pluginId);
  const globalDataDir = deps.getGlobalPluginDataDir();
  const segments = [ctx.pluginId, 'workspace'] as const;
  return {
    rootDir: path.join(globalDataDir, ...segments),
    canonicalRoot: { anchor: globalDataDir, segments },
  };
}

function resolveCrossPluginWorkspaceRoot(
  ctx: PluginBrokerCallContext,
  targetPluginId: string,
  deps: ResolvedDataDeps,
): { rootDir: string; canonicalRoot: CanonicalRootPin } {
  ctx.assertOwnNamespace(ctx.pluginId);
  if (!isValidPluginId(targetPluginId) || isReservedPluginNamespace(targetPluginId)) {
    throw new PluginBrokerNamespaceError();
  }
  const targetManifest = deps.getManifest(targetPluginId);
  if (!targetManifest || !hasBrokerPermission(targetManifest, 'workspace.shared')) {
    throw new PluginBrokerError('permission_denied', 'permission_denied');
  }
  const globalDataDir = deps.getGlobalPluginDataDir();
  const segments = [targetPluginId, 'workspace'] as const;
  return {
    rootDir: path.join(globalDataDir, ...segments),
    canonicalRoot: { anchor: globalDataDir, segments },
  };
}

async function resolveCrossProjectWorkspaceRoot(
  ctx: PluginBrokerCallContext,
  targetProjectId: string,
  deps: ResolvedDataDeps,
): Promise<{ rootDir: string; canonicalRoot: CanonicalRootPin }> {
  ctx.assertOwnNamespace(ctx.pluginId);
  if (!isSafeKeySegment(targetProjectId)) {
    throw new PluginBrokerNamespaceError();
  }
  const projects = await deps.listProjects();
  const project = projects.find((p) => p.id === targetProjectId);
  if (!project || typeof project.path !== 'string' || project.path.length === 0) {
    throw new PluginBrokerError('invalid_request', 'invalid_params');
  }
  if (ctx.manifest.scope !== 'app') {
    const enabledInTarget = await deps.isPluginEnabledInProject(ctx.pluginId, targetProjectId);
    if (!enabledInTarget) {
      throw new PluginBrokerError('permission_denied', 'permission_denied');
    }
  }
  const projectAnchor = path.resolve(project.path);
  const segments = ['.clubhouse', 'plugin-data', ctx.pluginId] as const;
  return {
    rootDir: path.join(projectAnchor, ...segments),
    canonicalRoot: { anchor: projectAnchor, segments },
  };
}

// ── What a plugin can do with files ──────────────────────────────────────

interface FilesRoot {
  rootDir: string;
  canonicalRoot?: CanonicalRootPin;
}

/** One set of files a plugin can reach: how a call names it, what that needs, and where it is. */
interface PluginFiles<TWhich> {
  /** The start of its method names. */
  name: string;
  permissions: readonly PluginPermission[];
  conditionalPermissions?: (which: TWhich) => readonly PluginPermission[];
  watchPermissions: readonly PluginPermission[];
  /** Which root, plugin or project the call names. Throws when the plugin can't name it. */
  which: (params: Record<string, unknown>, toWatch: boolean) => TWhich;
  /** Where the files are. Worked out here, never taken from the call. */
  root: (ctx: PluginBrokerCallContext, which: TWhich, candidatePath?: string) => FilesRoot | Promise<FilesRoot>;
}

/** Find a path the plugin named, inside the files it can reach. Rejects a path that leads out of them. */
type FindPath = (candidatePath: string, opts?: Pick<ScopedPathOptions, 'linkItself' | 'forbidRoot'>) => Promise<ResolvedScopedPath>;

/** Check a call's parameters, and return what to do. */
type FileOperation = (params: Record<string, unknown>) => (find: FindPath, deps: ResolvedDataDeps) => Promise<unknown>;

const readFile: FileOperation = ({ relativePath }) => {
  const file = requirePathArg(relativePath);
  return async (find) => fileService.readFile((await find(file)).targetPath);
};

const readBinary: FileOperation = ({ relativePath }) => {
  const file = requirePathArg(relativePath);
  return async (find) => fileService.readBinary((await find(file)).targetPath);
};

const stat: FileOperation = ({ relativePath }) => {
  const file = requirePathArg(relativePath);
  return async (find) => fileService.stat((await find(file)).targetPath);
};

const exists: FileOperation = ({ relativePath }) => {
  const file = requirePathArg(relativePath);
  return async (find) => {
    const { targetPath } = await find(file);
    return fileService.stat(targetPath).then(() => true, () => false);
  };
};

const listDir: FileOperation = ({ relativePath }) => {
  const dir = optionalPathArg(relativePath);
  return async (find): Promise<DirectoryEntry[]> => {
    const nodes = await fileService.readTree((await find(dir)).targetPath, { depth: 1 });
    return nodes.map((n) => ({ name: n.name, path: n.path, isDirectory: n.isDirectory }));
  };
};

const readTree: FileOperation = ({ relativePath, options }) => {
  const dir = optionalPathArg(relativePath);
  const checked = optionalReadTreeOptions(options);
  return async (find) => fileService.readTree((await find(dir)).targetPath, checked);
};

/** `readTree` without `includeHidden`, which a workspace doesn't offer. */
const readVisibleTree: FileOperation = ({ relativePath, options }) => {
  const dir = optionalPathArg(relativePath);
  const depth = optionalReadTreeOptions(options)?.depth;
  return async (find) => fileService.readTree((await find(dir)).targetPath, { depth });
};

const search: FileOperation = ({ query, options }) => {
  if (typeof query !== 'string' || query.length > MAX_QUERY_LENGTH || query.includes('\0')) {
    throw new Error('Invalid search query');
  }
  const checked = optionalSearchOptions(options);
  return async (find) => {
    const { realRoot } = await find('.');
    const searchService = await import('./search-service');
    return searchService.searchFiles(realRoot, query, checked);
  };
};

const writeFile: FileOperation = ({ relativePath, content }) => {
  const file = requirePathArg(relativePath);
  const text = requireContentArg(content);
  return async (find) => fileService.writeFile((await find(file)).targetPath, text);
};

/** Write a file in a workspace, which exists only once something is written to it. */
const writeInWorkspace: FileOperation = ({ relativePath, content }) => {
  const file = requirePathArg(relativePath);
  const text = requireContentArg(content);
  return async (find) => {
    const { targetPath, realRoot } = await find(file, { forbidRoot: true });
    await fsp.mkdir(realRoot, { recursive: true });
    await fileService.writeFile(targetPath, text);
  };
};

const mkdir: FileOperation = ({ relativePath }) => {
  const dir = requirePathArg(relativePath);
  return async (find) => fileService.mkdir((await find(dir)).targetPath);
};

const remove: FileOperation = ({ relativePath }) => {
  const file = requirePathArg(relativePath);
  return async (find) => fileService.deleteFile((await find(file, { linkItself: true, forbidRoot: true })).targetPath);
};

const rename: FileOperation = ({ oldPath, newPath }) => {
  const from = requirePathArg(oldPath);
  const to = requirePathArg(newPath);
  return async (find) => {
    const source = await find(from, { linkItself: true, forbidRoot: true });
    const target = await find(to, { linkItself: true, forbidRoot: true });
    await fileService.rename(source.targetPath, target.targetPath);
  };
};

const copy: FileOperation = ({ sourcePath, destPath }) => {
  const from = requirePathArg(sourcePath);
  const to = requirePathArg(destPath);
  return async (find) => {
    const source = await find(from);
    const target = await find(to, { forbidRoot: true });
    await fileService.copy(source.targetPath, target.targetPath);
  };
};

const showInFolder: FileOperation = ({ relativePath }) => {
  const file = requirePathArg(relativePath);
  return async (find, deps) => { deps.showItemInFolder((await find(file)).targetPath); };
};

// ── Scoped file watch manager ────────────────────────────────────────────

interface PendingWatchStart {
  readonly kind: 'pending';
  readonly mapKey: string;
  readonly activationId: string;
  readonly token: symbol;
  cancelled: boolean;
  unregisterRevoke: () => void;
}

interface ActiveBrokerWatch {
  readonly kind: 'active';
  readonly mapKey: string;
  readonly activationId: string;
  readonly channel: string;
  readonly subscriptionId: string;
  readonly watcher: fs.FSWatcher;
  readonly pendingEvents: Map<string, FileEvent['type']>;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  unregisterRevoke: () => void;
  closed: boolean;
}

type BrokerWatchSlot = PendingWatchStart | ActiveBrokerWatch;

function extractRelativeWatchBase(glob: string): string {
  const normalized = glob.replace(/\\/g, '/');
  const parts = normalized.split('/');
  const baseParts: string[] = [];
  for (const part of parts) {
    if (part.includes('*') || part.includes('?') || part.includes('{') || part.includes('[')) {
      break;
    }
    baseParts.push(part);
  }
  const joined = baseParts.filter((p) => p.length > 0 && p !== '.').join(path.sep);
  return joined || '.';
}

class BrokerWatchRegistry {
  private readonly watches = new Map<string, BrokerWatchSlot>();
  private readonly countsByActivation = new Map<string, number>();

  private keyOf(activationId: string, channel: string, subscriptionId: string): string {
    return `${activationId}:${channel}:${subscriptionId}`;
  }

  private incrementCount(activationId: string): void {
    this.countsByActivation.set(activationId, (this.countsByActivation.get(activationId) ?? 0) + 1);
  }

  private decrementCount(activationId: string): void {
    const prev = this.countsByActivation.get(activationId) ?? 0;
    if (prev <= 1) this.countsByActivation.delete(activationId);
    else this.countsByActivation.set(activationId, prev - 1);
  }

  async start(
    ctx: PluginBrokerCallContext,
    channel: string,
    subscriptionId: string,
    resolveRoot: () => Promise<{ rootDir: string; canonicalRoot?: CanonicalRootPin }>,
    glob: string,
    deps: ResolvedDataDeps,
  ): Promise<void> {
    const mapKey = this.keyOf(ctx.activationId, channel, subscriptionId);
    if (this.watches.has(mapKey)) {
      this.stopByKey(mapKey);
    }

    const currentCount = this.countsByActivation.get(ctx.activationId) ?? 0;
    if (currentCount >= deps.maxWatchesPerActivation) {
      throw new PluginBrokerError('rate_limited', 'rate_limited');
    }

    // Reserve the slot SYNCHRONOUSLY before any `await` so concurrent starts
    // cannot bypass `maxWatchesPerActivation` and an early `stop()` or port
    // revocation cancels this pending start cleanly.
    const pending: PendingWatchStart = {
      kind: 'pending',
      mapKey,
      activationId: ctx.activationId,
      token: Symbol('broker-watch-start'),
      cancelled: false,
      unregisterRevoke: () => {},
    };
    this.watches.set(mapKey, pending);
    this.incrementCount(ctx.activationId);

    // Insert into `watches` BEFORE registering the revoke hook so an already-revoked
    // port synchronously cancels this pending reservation and releases the slot.
    pending.unregisterRevoke = ctx.onPortRevoked(() => {
      if (this.watches.get(mapKey) === pending) {
        this.stopByKey(mapKey);
      }
    });

    const isCancelled = (): boolean => pending.cancelled || this.watches.get(mapKey) !== pending;
    if (isCancelled()) return;

    try {
      const { rootDir, canonicalRoot } = await resolveRoot();
      if (isCancelled()) return;

      const relBase = extractRelativeWatchBase(glob);
      const { targetPath: watchDir, realRoot } = await resolveScopedPath(rootDir, relBase, {
        canonicalRoot,
        resolveRealPathFn: deps.resolveRealPath,
        resolveLocationFn: deps.resolveLocation,
      });
      if (isCancelled()) return;

      let stat: fs.Stats;
      try {
        stat = await fsp.stat(watchDir);
      } catch {
        throw new PluginBrokerError('invalid_request', 'invalid_params');
      }
      if (isCancelled()) return;
      if (!stat.isDirectory()) {
        throw new PluginBrokerError('invalid_request', 'invalid_params');
      }

      const fullGlob = path.join(realRoot, glob);
      const isMatch = compileWatchGlob(fullGlob);

      // Final cancellation check immediately before acquiring an OS FSWatcher.
      if (isCancelled()) return;

      const entry: ActiveBrokerWatch = {
        kind: 'active',
        mapKey,
        activationId: ctx.activationId,
        channel,
        subscriptionId,
        watcher: null as unknown as fs.FSWatcher,
        pendingEvents: new Map(),
        debounceTimer: null,
        unregisterRevoke: () => {},
        closed: false,
      };

      const flush = () => {
        if (entry.debounceTimer) {
          clearTimeout(entry.debounceTimer);
          entry.debounceTimer = null;
        }
        if (entry.closed || entry.pendingEvents.size === 0) return;
        const events: FileEvent[] = Array.from(entry.pendingEvents, ([filePath, type]) => ({
          type,
          path: filePath,
        }));
        entry.pendingEvents.clear();
        const delivered = ctx.emitEvent(channel, subscriptionId, events);
        if (!delivered) {
          this.stopByKey(mapKey);
        }
      };

      const watcher = deps.watchFs(watchDir, { recursive: true }, async (eventType, filename) => {
        if (entry.closed || !filename) return;
        const filenameStr = typeof filename === 'string' ? filename : String(filename);
        const fullPath = path.join(watchDir, filenameStr);
        if (!isPathContained(fullPath, realRoot)) return;
        if (!isMatch(fullPath)) return;

        let type: FileEvent['type'];
        if (eventType === 'rename') {
          try {
            await fsp.lstat(fullPath);
            type = 'created';
          } catch {
            // telemetry-exempt: lstat failure on rename indicates deleted file
            type = 'deleted';
          }
          if (entry.closed || this.watches.get(mapKey) !== entry) return;
        } else {
          type = 'modified';
        }

        entry.pendingEvents.set(fullPath, type);
        if (entry.pendingEvents.size >= MAX_PENDING_WATCH_EVENTS) {
          flush();
          return;
        }
        if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
        entry.debounceTimer = setTimeout(flush, deps.watchDebounceMs);
        (entry.debounceTimer as unknown as { unref?: () => void }).unref?.();
      });

      (entry as { watcher: fs.FSWatcher }).watcher = watcher;
      watcher.on('error', () => {
        if (this.watches.get(mapKey) === entry) {
          this.stopByKey(mapKey);
        }
      });

      // Transition pending -> active IN PLACE (slot count already reserved).
      // Insert `entry` into `watches` BEFORE registering the revoke hook so
      // an immediately-firing revoke callback closes the live watcher.
      pending.unregisterRevoke();
      this.watches.set(mapKey, entry);
      entry.unregisterRevoke = ctx.onPortRevoked(() => {
        if (this.watches.get(mapKey) === entry) {
          this.stopByKey(mapKey);
        }
      });
    } catch (err) {
      if (this.watches.get(mapKey) === pending) {
        this.stopByKey(mapKey);
      }
      throw err;
    }
  }

  stop(activationId: string, channel: string, subscriptionId: string): void {
    this.stopByKey(this.keyOf(activationId, channel, subscriptionId));
  }

  private stopByKey(mapKey: string): void {
    const slot = this.watches.get(mapKey);
    if (!slot) return;
    this.watches.delete(mapKey);
    this.decrementCount(slot.activationId);

    if (slot.kind === 'pending') {
      slot.cancelled = true;
      slot.unregisterRevoke();
      return;
    }

    slot.closed = true;
    if (slot.debounceTimer) {
      clearTimeout(slot.debounceTimer);
      slot.debounceTimer = null;
    }
    slot.unregisterRevoke();
    try {
      slot.watcher.close();
    } catch {
      // telemetry-exempt: best-effort watcher close
    }
  }

  getActiveCount(): number {
    return this.watches.size;
  }

  getActivationCount(activationId: string): number {
    return this.countsByActivation.get(activationId) ?? 0;
  }

  stopAll(): void {
    for (const key of Array.from(this.watches.keys())) {
      this.stopByKey(key);
    }
  }
}

// ── Method registration ──────────────────────────────────────────────────

export interface PluginBrokerDataHandle {
  readonly watchRegistry: BrokerWatchRegistry;
}

/**
 * Register all step 5 scoped storage, settings, files, files.watch, and
 * workspace* methods on `broker`. Idempotent: skips methods already registered.
 */
export function registerPluginBrokerDataMethods(
  broker: PluginBroker,
  rawDeps: PluginBrokerDataDeps = {},
): PluginBrokerDataHandle {
  const deps = resolveDeps(rawDeps);
  const watchRegistry = new BrokerWatchRegistry();
  const settingsWriteQueues = new Map<string, Promise<void>>();

  const registerIfMissing = <TParams, TResult>(
    definition: PluginBrokerMethodDefinition<TParams, TResult>,
  ): void => {
    if (!broker.hasMethod(definition.method)) {
      broker.registerMethod(definition);
    }
  };

  const resolveWithDeps = (
    rootDir: string,
    candidatePath: string,
    opts: Omit<ScopedPathOptions, 'resolveRealPathFn' | 'resolveLocationFn'> = {},
  ) => resolveScopedPath(rootDir, candidatePath, {
    ...opts,
    resolveRealPathFn: deps.resolveRealPath,
    resolveLocationFn: deps.resolveLocation,
  });

  // ── 1. Scoped KV Storage ─────────────────────────────────────────────

  const storageScopes: ReadonlyArray<readonly ['project' | 'projectLocal' | 'global', 'project' | 'project-local' | 'global']> = [
    ['project', 'project'],
    ['projectLocal', 'project-local'],
    ['global', 'global'],
  ];

  for (const [methodScope, storageScope] of storageScopes) {
    /** The plugin's own store in this scope, once `key`'s files are known to be inside it. */
    const openStore = async (ctx: PluginBrokerCallContext, key?: string, opts: Pick<ScopedPathOptions, 'linkItself'> = {}) => {
      const { kvDir, kvCanonicalRoot, projectPath } = await resolveStorageDirs(ctx, storageScope, deps);
      if (key !== undefined) {
        await resolveWithDeps(kvDir, `${key}.json`, { ...opts, canonicalRoot: kvCanonicalRoot });
        await resolveWithDeps(kvDir, `${key}.json.bak`, { ...opts, canonicalRoot: kvCanonicalRoot });
      }
      return { pluginId: ctx.pluginId, scope: storageScope, ...(projectPath ? { projectPath } : {}) };
    };
    const method = <TParams, TResult>(
      name: string,
      validateParams: (raw: unknown) => TParams,
      handler: (ctx: PluginBrokerCallContext, params: TParams) => Promise<TResult>,
    ) => registerIfMissing<TParams, TResult>({ method: `storage.${methodScope}.${name}`, route: 'broker-main', permissions: ['storage'], validateParams, handler });
    const keyOnly = (raw: unknown) => ({ key: requireSafeKey(asPlainObject(raw).key) });

    method('read', keyOnly, async (ctx, { key }) => pluginStorage.readKey({ ...await openStore(ctx, key), key }));

    method('write', (raw) => {
      const obj = asPlainObject(raw);
      const key = requireSafeKey(obj.key);
      if (!('value' in obj) || obj.value === undefined) {
        throw new Error('Storage write requires a defined value');
      }
      return { key, value: obj.value };
    }, async (ctx, { key, value }) => {
      await pluginStorage.writeKey({ ...await openStore(ctx, key), key, value });
    });

    method('delete', keyOnly, async (ctx, { key }) => {
      await pluginStorage.deleteKey({ ...await openStore(ctx, key, { linkItself: true }), key });
    });

    method('list', (raw) => {
      if (raw !== undefined) asPlainObject(raw);
      return {};
    }, async (ctx) => pluginStorage.listKeys(await openStore(ctx)));
  }

  // ── 2. Plugin Settings (`settings.set`) ──────────────────────────────

  registerIfMissing<{ key: string; value: unknown }, void>({
    method: 'settings.set',
    route: 'broker-main',
    permissions: [],
    validateParams: (raw) => {
      const obj = asPlainObject(raw);
      return {
        key: requireSettingKey(obj.key),
        value: obj.value,
      };
    },
    handler: async (ctx, { key, value }) => {
      ctx.assertOwnNamespace(ctx.pluginId);
      // External root settings are user-controlled in Settings; a plugin must
      // never rewrite its own externalRoots settingKey to redirect `files.forRoot`.
      if (ctx.manifest.externalRoots?.some((r) => r.settingKey === key)) {
        throw new PluginBrokerError('permission_denied', 'permission_denied');
      }

      const scope = computeSettingsScope(ctx);
      const settingsKvKey = `settings-${scope}-${ctx.pluginId}`;
      const prev = settingsWriteQueues.get(settingsKvKey) ?? Promise.resolve();
      const next = prev.then(async () => {
        const existing = await pluginStorage.readKey({
          pluginId: '_system',
          scope: 'global',
          key: settingsKvKey,
        });
        const baseObj = existing && typeof existing === 'object' && !Array.isArray(existing)
          ? { ...(existing as Record<string, unknown>) }
          : {};
        baseObj[key] = value;
        await pluginStorage.writeKey({
          pluginId: '_system',
          scope: 'global',
          key: settingsKvKey,
          value: baseObj,
        });
        deps.broadcastSettingSynced({
          pluginId: ctx.pluginId,
          scope,
          key,
          value,
        });
      });
      const tail = next.catch(() => {}).finally(() => {
        if (settingsWriteQueues.get(settingsKvKey) === tail) {
          settingsWriteQueues.delete(settingsKvKey);
        }
      });
      settingsWriteQueues.set(settingsKvKey, tail);
      await next;
    },
  });

  // ── 3. Files: `files.*`, `workspace.*`, `workspace.forPlugin.*`, `workspace.forProject.*` ──

  /** Register the operations a plugin may use on one set of files, each as `<name>.<operation>`, and watching them. */
  const registerFiles = <TWhich>(files: PluginFiles<TWhich>, operations: Record<string, FileOperation>): void => {
    for (const [operation, prepare] of Object.entries(operations)) {
      registerIfMissing<{ which: TWhich; run: ReturnType<FileOperation> }, unknown>({
        method: `${files.name}.${operation}`,
        route: 'broker-main',
        permissions: files.permissions,
        conditionalPermissions: ({ which }) => files.conditionalPermissions?.(which) ?? [],
        validateParams: (raw) => {
          const params = asPlainObject(raw);
          return { which: files.which(params, false), run: prepare(params) };
        },
        handler: (ctx, { which, run }) => run(async (candidatePath, opts) => {
          const { rootDir, canonicalRoot } = await files.root(ctx, which, candidatePath);
          return resolveWithDeps(rootDir, candidatePath, { ...opts, canonicalRoot });
        }, deps),
      });
    }

    const channel = `${files.name}.watch`;
    registerIfMissing<{ subscriptionId: string; which: TWhich; glob: string }, void>({
      method: channel,
      route: 'broker-main',
      permissions: files.watchPermissions,
      validateParams: (raw) => {
        const params = asPlainObject(raw);
        return {
          subscriptionId: requireSubscriptionId(params.subscriptionId),
          which: files.which(params, true),
          glob: requireRelativeGlob(params.glob),
        };
      },
      handler: (ctx, { subscriptionId, which, glob }) =>
        watchRegistry.start(ctx, channel, subscriptionId, async () => files.root(ctx, which), glob, deps),
    });
    registerIfMissing<{ subscriptionId: string }, void>({
      method: `${channel}.dispose`,
      route: 'broker-main',
      permissions: files.watchPermissions,
      validateParams: (raw) => ({ subscriptionId: requireSubscriptionId(asPlainObject(raw).subscriptionId) }),
      handler: (ctx, { subscriptionId }) => {
        watchRegistry.stop(ctx.activationId, channel, subscriptionId);
      },
    });
  };

  // The project (or the plugin's own data), or an external root the person chose in Settings.
  registerFiles<string | undefined>({
    name: 'files',
    permissions: ['files'],
    conditionalPermissions: (root) => (root !== undefined ? ['files.external'] : []),
    watchPermissions: ['files.watch'],
    which: ({ root }, toWatch) => {
      if (toWatch && root !== undefined) {
        throw new Error('watch() is not available on external roots');
      }
      return optionalRootArg(root);
    },
    root: (ctx, root, candidatePath) => resolveFilesRoot(ctx, root, candidatePath, deps),
  }, { readTree, readFile, readBinary, writeFile, stat, rename, copy, mkdir, delete: remove, showInFolder, search });

  registerFiles<void>({
    name: 'workspace',
    permissions: ['workspace'],
    watchPermissions: ['workspace.watch'],
    which: () => undefined,
    root: (ctx) => resolveOwnWorkspaceRoot(ctx, deps),
  }, { readFile, writeFile: writeInWorkspace, mkdir, delete: remove, stat, exists, listDir, readTree: readVisibleTree });

  // Another plugin's workspace is READ-ONLY.
  registerFiles<string>({
    name: 'workspace.forPlugin',
    permissions: ['workspace.cross-plugin'],
    watchPermissions: ['workspace.cross-plugin', 'workspace.watch'],
    which: ({ targetPluginId }) => {
      if (typeof targetPluginId !== 'string' || targetPluginId.length === 0) {
        throw new Error('targetPluginId must be a non-empty string');
      }
      return targetPluginId;
    },
    root: (ctx, targetPluginId) => resolveCrossPluginWorkspaceRoot(ctx, targetPluginId, deps),
  }, { readFile, stat, exists, listDir });

  registerFiles<string>({
    name: 'workspace.forProject',
    permissions: ['workspace.cross-project'],
    watchPermissions: ['workspace.cross-project', 'workspace.watch'],
    which: ({ targetProjectId }) => requireSafeKey(targetProjectId),
    root: (ctx, targetProjectId) => resolveCrossProjectWorkspaceRoot(ctx, targetProjectId, deps),
  }, { readFile, writeFile: writeInWorkspace, exists, listDir });

  return { watchRegistry };
}
