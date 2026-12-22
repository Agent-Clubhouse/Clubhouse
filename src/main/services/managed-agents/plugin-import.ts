/** Inert, bounded format adapters used by the existing discovery/import pipeline. No provider, process or network APIs. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { AssetPayloadByKind, ManagedPluginFormat, ManagedPluginConstituent, ManagedPluginPayload, ManagedPluginScope, SkillFile, HookEvent, HookAssetPayload, RuleAssetPayload } from '../../../shared/asset-catalog-types';
import { readFrontMatterValue, stripFrontMatter } from '../../../shared/front-matter';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { collisionKey, confinedPluginPath, isCatalogId, safePluginMetadata, validatePayload } from '../asset-catalog/validation';
import { redactSecretValues } from '../../telemetry/diag-redaction';
import { entries, missing, readFile, refuseDuplicateKeys, safeName, sourcePath, SourceError, mcpServerContent } from './discovery';

export const PLUGIN_IMPORT_VERSION = 1;
export const PLUGIN_LIMITS = { candidates: 200, manifestBytes: 1024 * 1024, files: 1000, entries: 2000, depth: 16, fileBytes: 5 * 1024 * 1024, bundleBytes: 25 * 1024 * 1024 } as const;
export type PluginDiagnostic = { code: 'commandConverted' | 'commandConversionUnsupported' | 'droppedEnvValues' | 'nestedHooksInactive' | 'unknownHookEvent' | 'sourceDisabled' | 'unsupportedFields'; constituent?: string };
export interface RegisteredPluginSource {
  /** Main-resolved registered anchor. Never accepted as an MCP argument. */
  root: string;
  sourceKey: string;
  projectId?: string;
  scope?: ManagedPluginScope;
  /** Main-only file picker registration may select the bundle itself. */
  bundleRoot?: boolean;
  customizationRoot?: boolean;
}
export class PluginImportError extends SourceError {
  constructor(readonly code: 'plugin_path_refused' | 'plugin_limit' | 'plugin_schema' | 'plugin_secret' | 'plugin_source_changed', message: string, readonly diagnostics: PluginDiagnostic[] = []) { super(message); }
}
const refuse = (code: PluginImportError['code']): never => { throw new PluginImportError(code, {
  plugin_path_refused: 'The plugin contains an unsafe or ambiguous member path; the complete bundle was refused.',
  plugin_limit: 'The plugin exceeds an import resource limit; the complete bundle was refused.',
  plugin_schema: 'The plugin has an unsupported or invalid versioned schema; the complete bundle was refused.',
  plugin_secret: 'The plugin contains credentials or unsafe metadata; the complete bundle was refused.',
  plugin_source_changed: 'The plugin source changed while it was inspected. Preview again.',
}[code]); };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** Bundles read by Claude Code's plugin rules. Keyed by bundle format, not by CLI. */
const CLAUDE_PLUGIN_FORMAT_RULES: Partial<Record<ManagedPluginFormat, true>> = { 'claude-code': true };
const isClaudePluginFormat = (format: ManagedPluginFormat): boolean => Object.prototype.hasOwnProperty.call(CLAUDE_PLUGIN_FORMAT_RULES, format);
const join = (base: string, member: string) => base ? `${base}/${member}` : member;
const text = (file: SkillFile) => file.encoding === 'base64' ? refuse('plugin_schema') : file.content;
export function pluginJson(value: string): unknown {
  try { refuseDuplicateKeys(value); return JSON.parse(value); }
  catch { // telemetry-exempt: parser details and source values are never returned
    return refuse('plugin_schema');
  }
}
function safeText(v: unknown, fallback = ''): string {
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !safePluginMetadata(v)) return refuse('plugin_secret');
  return v;
}

export interface PluginCandidate {
  id: string;
  kind: 'plugin';
  nativeName: string;
  evidence: 'discovered';
  format: ManagedPluginFormat;
  state: 'available' | 'refused';
  problem?: string;
  diagnostics: PluginDiagnostic[];
}
interface Location { base: string; manifest: string; format: ManagedPluginFormat; name: string }
type ChildKind = 'skill' | 'rule' | 'mcp' | 'hook';
export type ImportedPluginChild = { [K in ChildKind]: { key: string; kind: K; name: string; payload: AssetPayloadByKind[K] } }[ChildKind];
export interface PluginSnapshot {
  /** Main-only immutable witness; never serialized into portable metadata or catalog payloads. */
  readonly sourceWitness: Readonly<{ check(): void }>;
  candidate: PluginCandidate;
  children: ImportedPluginChild[];
  existingConstituents: ManagedPluginConstituent[];
  constituentOrder: string[];
  plugin: Omit<ManagedPluginPayload, 'constituents'>;
  fingerprint: string;
  droppedEnvValues: string[];
  diagnostics: PluginDiagnostic[];
}
function candidateId(source: RegisteredPluginSource, loc: Location): string {
  return canonicalHash({ sourceKey: source.sourceKey, base: loc.base, format: loc.format });
}
async function locations(source: RegisteredPluginSource): Promise<Location[]> {
  if (!isCatalogId(source.sourceKey) || source.projectId !== undefined && !isCatalogId(source.projectId)) return refuse('plugin_schema');
  const found: Location[] = [];
  const add = (loc: Location) => { if (found.length >= PLUGIN_LIMITS.candidates) refuse('plugin_limit'); found.push(loc); };
  const exists = async (relative: string) => {
    try { await sourcePath(source.root, relative); return true; }
    catch (error) { // telemetry-exempt: absent conventional paths are ordinary; unsafe ones refuse the scan
      if (missing(error)) return false; throw error;
    }
  };
  if (await exists('.claude-plugin/plugin.json')) add({ base: '', manifest: '.claude-plugin/plugin.json', format: 'claude-code', name: 'plugin' });
  const roots = ['.agents', '.agent', '_agents', '_agent'];
  // Selecting a registered customization root directly is also supported.
  const folders = ['.clubhouse/plugins', ...roots.map(r => `${r}/plugins`), ...(source.customizationRoot ? ['plugins'] : [])];
  for (const folder of folders) {
    if (!await exists(folder)) continue;
    const list = await entries(source.root, folder, PLUGIN_LIMITS.candidates + 1);
    if (list.truncated || list.names.length > PLUGIN_LIMITS.candidates) refuse('plugin_limit');
    const seen = new Set<string>();
    for (const name of list.names) {
      if (!safeName(name) || seen.has(collisionKey(name))) refuse('plugin_path_refused');
      seen.add(collisionKey(name));
      const base = `${folder}/${name}`;
      if (await exists(`${base}/plugin.json`)) add({ base, manifest: 'plugin.json', format: folder === '.clubhouse/plugins' ? 'clubhouse' : 'antigravity', name });
    }
  }
  if (source.bundleRoot && await exists('plugin.json')) {
    const manifest = pluginJson((await readFile(source.root, 'plugin.json', PLUGIN_LIMITS.manifestBytes)).bytes.toString('utf8'));
    if (!record(manifest)) return refuse('plugin_schema');
    add({ base: '', manifest: 'plugin.json', format: manifest.schemaVersion === 1 && manifest.id !== undefined ? 'clubhouse' : 'antigravity', name: 'plugin' });
  }
  return found;
}

export async function discoverPluginCandidates(source: RegisteredPluginSource): Promise<PluginCandidate[]> {
  try { return await discoverPluginCandidatesImpl(source); }
  catch (error) { // telemetry-exempt: raw filesystem/parser exceptions cannot escape into previews or logs
    if (error instanceof PluginImportError) throw error;
    return refuse('plugin_path_refused');
  }
}
async function discoverPluginCandidatesImpl(source: RegisteredPluginSource): Promise<PluginCandidate[]> {
  const out: PluginCandidate[] = [];
  for (const loc of await locations(source)) {
    const candidate: PluginCandidate = { id: candidateId(source, loc), kind: 'plugin', nativeName: loc.name, evidence: 'discovered', format: loc.format, state: 'available', diagnostics: [] };
    try {
      const snapshot = await readLocation(source, loc, candidate);
      out.push(snapshot.candidate);
    } catch (error) { // telemetry-exempt: closed safe codes only, no paths/parser input/source values
      out.push({ ...candidate, state: 'refused', problem: error instanceof PluginImportError ? error.code : 'plugin_path_refused', diagnostics: error instanceof PluginImportError ? error.diagnostics : [] });
    }
  }
  return out;
}
export async function readPluginCandidate(source: RegisteredPluginSource, id: string): Promise<PluginSnapshot> {
  try {
    const loc = (await locations(source)).find(l => candidateId(source, l) === id);
    if (!loc) return refuse('plugin_source_changed');
    return await readLocation(source, loc, { id, kind: 'plugin', nativeName: loc.name, evidence: 'discovered', format: loc.format, state: 'available', diagnostics: [] });
  } catch (error) { // telemetry-exempt: closed errors only; never filesystem paths or source values
    if (error instanceof PluginImportError) throw error;
    return refuse('plugin_path_refused');
  }
}

async function readLocation(source: RegisteredPluginSource, loc: Location, candidate: PluginCandidate): Promise<PluginSnapshot> {
  const nativeFs = await import('node:fs');
  const sourceChecks = new Map<string, () => void>();
  const sourceSignature = (stat: import('node:fs').BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  const captureSource = (relative: string, kind: 'file' | 'directory') => {
    const full = path.resolve(source.root, relative);
    if (sourceChecks.has(full)) return;
    const original = nativeFs.lstatSync(full, { bigint: true });
    const valid = (stat: import('node:fs').BigIntStats) => !stat.isSymbolicLink()
      && (kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
    if (!valid(original)) return refuse('plugin_path_refused');
    const signature = sourceSignature(original);
    sourceChecks.set(full, () => {
      const current = nativeFs.lstatSync(full, { bigint: true });
      if (!valid(current) || sourceSignature(current) !== signature) return refuse('plugin_source_changed');
    });
  };
  // Pin the registered anchor and every ancestor of the selected bundle before asynchronous reads.
  captureSource('', 'directory');
  let ancestor = '';
  for (const segment of loc.base.split('/').filter(Boolean)) {
    ancestor = join(ancestor, segment);
    captureSource(ancestor, 'directory');
  }
  const inventory: SkillFile[] = [];
  const originals: Array<{ path: string; hash: string; mode: boolean; dev: number; ino: number; mtime: number; ctime: number }> = [];
  const diagnostics: PluginDiagnostic[] = [];
  const dropped = new Set<string>();
  const seen = new Set<string>();
  const folders: Array<{ path: string; dev: number; ino: number; mtime: number; ctime: number }> = [];
  let count = 0, bytes = 0;
  const anchor = await fs.lstat(source.root);
  if (!anchor.isDirectory() || anchor.isSymbolicLink()) return refuse('plugin_path_refused');
  const walk = async (base: string, depth: number): Promise<void> => {
    if (depth > PLUGIN_LIMITS.depth) return refuse('plugin_limit');
    captureSource(base, 'directory');
    const folderStat = await fs.lstat(base ? await sourcePath(source.root, base) : source.root);
    folders.push({ path: base, dev: folderStat.dev, ino: folderStat.ino, mtime: folderStat.mtimeMs, ctime: folderStat.ctimeMs });
    // entries requires at least one segment; the explicit bundle root is validated above.
    const names = base ? await entries(source.root, base, PLUGIN_LIMITS.entries) : await rootEntries();
    if (names.truncated) return refuse('plugin_limit');
    for (const name of names.names) {
      if (++count > PLUGIN_LIMITS.entries) return refuse('plugin_limit');
      if (!safeName(name)) return refuse('plugin_path_refused');
      const full = join(base, name);
      const relative = loc.base ? full.slice(loc.base.length + 1) : full;
      if (!confinedPluginPath(relative) || seen.has(collisionKey(relative))) return refuse('plugin_path_refused');
      seen.add(collisionKey(relative));
      const stat = await fs.lstat(await sourcePath(source.root, full));
      if (stat.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!stat.isFile() || stat.nlink !== 1) return refuse('plugin_path_refused');
      if (inventory.length >= PLUGIN_LIMITS.files) return refuse('plugin_limit');
      const limit = relative === loc.manifest ? PLUGIN_LIMITS.manifestBytes : PLUGIN_LIMITS.fileBytes;
      if (stat.size > limit || bytes + stat.size > PLUGIN_LIMITS.bundleBytes) return refuse('plugin_limit');
      captureSource(full, 'file');
      const read = await readFile(source.root, full, limit);
      bytes += read.bytes.length;
      const utf8 = !read.bytes.includes(0) && Buffer.from(read.bytes.toString('utf8')).equals(read.bytes);
      let content = read.bytes.toString(utf8 ? 'utf8' : 'base64');
      originals.push({ path: relative, hash: createHash('sha256').update(read.bytes).digest('hex'), mode: read.executable, dev: stat.dev, ino: stat.ino, mtime: stat.mtimeMs, ctime: stat.ctimeMs });
      // Configuration env values are removed before any catalog/preview object is built.
      if (utf8 && (relative.endsWith('.json'))) {
        const raw = pluginJson(content);
        let changed = false;
        const sanitize = (v: unknown, depth: number): unknown => {
          if (depth > PLUGIN_LIMITS.depth) return refuse('plugin_limit');
          if (Array.isArray(v)) return v.map(x => sanitize(x, depth + 1));
          if (!record(v)) return v;
          const clean: Record<string, unknown> = {};
          for (const [k, value] of Object.entries(v)) {
            if (k === 'env') {
              changed = true;
              if (!record(value) || !Object.values(value).every(x => typeof x === 'string')) return refuse('plugin_schema');
              const names = Object.keys(value);
              if (names.some(n => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(n))) return refuse('plugin_schema');
              names.forEach(n => dropped.add(n));
              const existing = v.envVars ?? v.env_vars ?? [];
              if (!Array.isArray(existing) || !existing.every(n => typeof n === 'string')) return refuse('plugin_schema');
              clean.envVars = [...new Set([...existing, ...names])];
            } else if ((k === 'envVars' || k === 'env_vars') && record(v.env)) continue;
            else clean[k] = sanitize(value, depth + 1);
          }
          return clean;
        };
        const sanitized = sanitize(raw, 0);
        if (changed) content = JSON.stringify(sanitized);
      }
      if (redactSecretValues(utf8 ? content : read.bytes.toString('latin1')) !== (utf8 ? content : read.bytes.toString('latin1'))) return refuse('plugin_secret');
      inventory.push({ path: relative, content, ...(!utf8 && { encoding: 'base64' as const }), ...(read.executable && { executable: true }) });
    }
  };
  const rootEntries = async () => {
    const dir = await fs.opendir(source.root); const names: string[] = []; let truncated = false;
    for await (const entry of dir) { if (names.length === PLUGIN_LIMITS.entries) { truncated = true; break; } names.push(entry.name); }
    return { names: names.sort(), truncated };
  };
  await walk(loc.base, 0);
  inventory.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const get = (member: string) => inventory.find(f => f.path === member);
  const json = (member: string) => { const file = get(member); return file ? pluginJson(text(file)) : undefined; };
  if (!validatePayload('hook', { event: 'unknown', sourceEvent: 'import-inventory', sourceContract: loc.format, files: inventory }).ok) return refuse('plugin_secret');
  const manifest = json(loc.manifest);
  if (!record(manifest)) return refuse('plugin_schema');
  if (isClaudePluginFormat(loc.format) && typeof manifest.name !== 'string') return refuse('plugin_schema');
  const name = safeText(manifest.name, loc.name);
  if (!safeName(name)) return refuse('plugin_secret');
  candidate = { ...candidate, nativeName: name, diagnostics };
  const description = safeText(manifest.description);
  const children: ImportedPluginChild[] = [];
  const existingConstituents: ManagedPluginConstituent[] = [];
  const constituentOrder: string[] = [];
  let canonicalBytes = 0;
  const add = <K extends ChildKind>(kind: K, key: string, payload: AssetPayloadByKind[K]) => {
    if (!isCatalogId(key) || constituentOrder.some(k => collisionKey(k) === collisionKey(key))) return refuse('plugin_schema');
    const checked = validatePayload(kind, payload);
    if (!checked.ok) return refuse('plugin_schema');
    canonicalBytes += Buffer.byteLength(JSON.stringify(checked.payload), 'utf8');
    if (canonicalBytes > PLUGIN_LIMITS.bundleBytes * 2) return refuse('plugin_limit');
    constituentOrder.push(key);
    children.push({ key, kind, name: key, payload: checked.payload } as ImportedPluginChild);
  };
  const ref = (value: unknown): string => {
    if (typeof value !== 'string') return refuse('plugin_path_refused');
    const clean = value.startsWith('./') ? value.slice(2) : value;
    if (!confinedPluginPath(clean)) return refuse('plugin_path_refused');
    if (!get(clean) && !inventory.some(f => f.path.startsWith(`${clean}/`))) return refuse('plugin_schema');
    return clean;
  };
  const paths = (value: unknown, defaults: string[]): string[] => [...new Set([...defaults, ...(value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(ref))])];
  const skill = (base: string, key: string) => {
    const files = inventory.filter(f => f.path.startsWith(`${base}/`)).map(f => ({ ...f, path: f.path.slice(base.length + 1) }));
    add('skill', key, { skillName: `${name}-${key.replace(/[^A-Za-z0-9_.-]/g, '-')}`.slice(0, 64), files });
  };
  const rule = (file: SkillFile, key: string) => {
    const content = text(file);
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    const trigger = readFrontMatterValue(content, 'trigger');
    const globs = readFrontMatterValue(content, 'globs');
    const directories = readFrontMatterValue(content, 'directories');
    const always = readFrontMatterValue(content, 'alwaysApply');
    let activation: RuleAssetPayload['activation'] = front ? 'manual' : 'always';
    if (always === true || trigger === 'always_on' || trigger === 'always') activation = 'always';
    else if (directories !== undefined) activation = 'directory';
    else if (globs !== undefined || trigger === 'glob') activation = 'glob';
    else if (trigger === 'model_decision' || trigger === 'model-decision') activation = 'model-decision';
    const list = (v: unknown): string[] => Array.isArray(v) ? v as string[] : typeof v === 'string' ? v.split(',').map(x => x.trim()) : [];
    add('rule', key, { content: stripFrontMatter(content), sourceLocation: file.path, activation, originalTrigger: front ? front[1] : null,
      ...(globs !== undefined && { globs: list(globs) }), ...(directories !== undefined && { directories: list(directories) }),
      ...(readFrontMatterValue(content, 'description') !== undefined && { description: safeText(readFrontMatterValue(content, 'description')) }) });
  };
  const mcps = (raw: unknown) => {
    if (!record(raw)) return refuse('plugin_schema');
    for (const key of Object.keys(raw).sort()) {
      const server = raw[key];
      if (!record(server)) return refuse('plugin_schema');
      const { envVars, ...native } = server;
      const { content } = mcpServerContent(key, { ...native, ...(envVars !== undefined && { env_vars: envVars }) });
      const { kind: _kind, ...payload } = content;
      add('mcp', `mcp:${key}`, payload);
    }
  };
  const eventMap: Record<string, HookEvent> = { SessionStart: 'session.start', PreToolUse: 'tool.before', PostToolUse: 'tool.after', PostToolUseFailure: 'tool.failure', Stop: 'turn.stop', SessionEnd: 'session.end', UserPromptSubmit: 'user.prompt', PermissionRequest: 'permission.request', PreCompact: 'unknown', PostCompact: 'context.after_compact', BeforeAgent: 'model.before', AfterAgent: 'model.after', BeforeTool: 'tool.before', AfterTool: 'tool.after', AfterModel: 'model.after', BeforeModel: 'model.before' };
  const hooks = (raw: unknown) => {
    if (!record(raw) || !record(raw.hooks)) return refuse('plugin_schema');
    let index = 0;
    for (const [sourceEvent, groups] of Object.entries(raw.hooks)) {
      if (!Array.isArray(groups)) return refuse('plugin_schema');
      for (const group of groups) {
        if (!record(group)) return refuse('plugin_schema');
        const handlers = Array.isArray(group.hooks) ? group.hooks : [group];
        for (const h of handlers) {
          if (!record(h)) return refuse('plugin_schema');
          const event = eventMap[sourceEvent] ?? 'unknown';
          const command = h.command;
          if (command !== undefined && typeof command !== 'string') return refuse('plugin_schema');
          for (const token of [typeof command === 'string' ? command : '', ...(Array.isArray(h.args) ? h.args : [])].join(' ').split(/\s+/)) {
            const path = token.replace(/^["']|["';]$/g, '').replace(/^\$\{?CLAUDE_PLUGIN_ROOT\}?\//, '');
            if (/^(?:https?:|file:|[A-Za-z]:|\\\\)/i.test(path) || path.split('/').includes('..')) return refuse('plugin_path_refused');
            if (/\.(?:sh|py|js|mjs|cjs|ts|ps1|bat|cmd)$/.test(path)) ref(path);
          }
          if (event === 'unknown') diagnostics.push({ code: 'unknownHookEvent' });
          const known = ['type', 'command', 'args', 'timeout', 'timeoutSeconds', 'async', 'envVars', 'matcher'];
          const unsupportedFields = Object.fromEntries(Object.entries(h).filter(([k]) => !known.includes(k)).map(([k]) => [k, 'unsupported']));
          if (h.type !== undefined && h.type !== 'command') unsupportedFields.type = 'unsupported';
          if (Object.keys(unsupportedFields).length) diagnostics.push({ code: 'unsupportedFields' });
          const matcher = group.matcher;
          const payload: HookAssetPayload = { event, sourceEvent, sourceContract: loc.format, files: inventory.map(f => ({ ...f })),
            ...(typeof h.command === 'string' && { command: h.command }), ...(Array.isArray(h.args) && { args: h.args as string[] }),
            ...(matcher !== undefined && { matcher: typeof matcher === 'string' ? { language: matcher === '*' ? 'all' : 'regex', dialect: loc.format, ...(matcher !== '*' && { pattern: matcher }) } : matcher as HookAssetPayload['matcher'] }),
            ...(h.timeoutSeconds !== undefined || h.timeout !== undefined ? { timeoutSeconds: (h.timeoutSeconds ?? h.timeout) as number } : {}),
            ...(h.async !== undefined && { async: h.async as boolean }), ...(Array.isArray(h.envVars) && { envVars: h.envVars as string[] }),
            cwdPolicy: 'bundle-root', outputContract: 'source-specific', ...(Object.keys(unsupportedFields).length && { unsupportedFields }) };
          add('hook', `hook:${index++}`, payload);
        }
      }
    }
  };
  if (loc.format === 'clubhouse') {
    const allowed = ['schemaVersion', 'id', 'name', 'description', 'version', 'constituents', 'repositoryUrl', 'commit'];
    if (manifest.schemaVersion !== 1 || !isCatalogId(manifest.id) || typeof manifest.name !== 'string' || typeof manifest.description !== 'string' || !Array.isArray(manifest.constituents) || Object.keys(manifest).some(k => !allowed.includes(k))) return refuse('plugin_schema');
    for (const item of manifest.constituents) {
      if (!record(item) || !['skill', 'rule', 'mcp', 'hook'].includes(String(item.kind)) || !isCatalogId(item.key)
        || Object.keys(item).some(k => !['key', 'kind', 'path', 'payload', 'assetId', 'revision', 'sha256'].includes(k))
        || [item.path !== undefined, item.payload !== undefined, item.assetId !== undefined].filter(Boolean).length !== 1) return refuse('plugin_schema');
      const kind = item.kind as ChildKind;
      if (item.assetId !== undefined) {
        const pin = { key: item.key, kind, assetId: item.assetId, revision: item.revision, sha256: item.sha256 } as ManagedPluginConstituent;
        if (constituentOrder.some(k => collisionKey(k) === collisionKey(pin.key))) return refuse('plugin_schema');
        existingConstituents.push(pin); constituentOrder.push(pin.key);
      } else if (item.revision !== undefined || item.sha256 !== undefined) return refuse('plugin_schema');
      else if (item.path !== undefined) {
        const member = ref(item.path);
        if (kind === 'skill') skill(member, item.key);
        else if (kind === 'rule') { const file = get(member); if (!file) return refuse('plugin_schema'); rule(file, item.key); }
        else add(kind, item.key, json(member) as AssetPayloadByKind[typeof kind]);
      } else add(kind, item.key, item.payload as AssetPayloadByKind[typeof kind]);
    }
  } else {
    if (loc.format === 'antigravity') {
      if (manifest.$schema !== 'https://antigravity.google/schemas/v1/plugin.json' || manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1
        || ['mcpServers', 'hooks', 'skills', 'rules', 'commands'].some(k => manifest[k] !== undefined)) return refuse('plugin_schema');
      if (manifest.disabled !== undefined && typeof manifest.disabled !== 'boolean') return refuse('plugin_schema');
      if (manifest.disabled === true) diagnostics.push({ code: 'sourceDisabled' });
      if (get('hooks/hooks.json')) diagnostics.push({ code: 'nestedHooksInactive' });
    }
    const skillRoots = paths(manifest.skills, ['skills']);
    for (const root of skillRoots) {
      const folders = [...new Set(inventory.filter(f => f.path.startsWith(`${root}/`) && f.path.endsWith('/SKILL.md')).map(f => f.path.slice(0, -9)))];
      if (get(`${root}/SKILL.md`)) skill(root, `skill:${root.split('/').pop()}`);
      else for (const folder of folders) skill(folder, `skill:${folder.split('/').pop()}`);
    }
    for (const root of paths(manifest.rules, ['rules'])) for (const file of inventory.filter(f => (f.path === root || f.path.startsWith(`${root}/`)) && /\.md$/i.test(f.path))) {
      rule(file, `rule:${file.path.replace(/[^A-Za-z0-9_.-]/g, '-')}`);
    }
    if (get('CLAUDE.md') && isClaudePluginFormat(loc.format)) rule(get('CLAUDE.md')!, 'rule:CLAUDE');
    if (isClaudePluginFormat(loc.format)) {
      for (const root of paths(manifest.commands, ['commands'])) for (const file of inventory.filter(f => (f.path === root || f.path.startsWith(`${root}/`)) && /\.md$/i.test(f.path))) {
        const content = text(file);
        if (/!`|\$\(|\$ARGUMENTS|\$\d|allowed-tools:|model:|disable-model-invocation:/.test(content)) { diagnostics.push({ code: 'commandConversionUnsupported' }); throw new PluginImportError('plugin_schema', 'The command requires an unsupported conversion; the complete plugin was refused without execution.', diagnostics); }
        const key = `command:${file.path.replace(/[^A-Za-z0-9_.-]/g, '-')}`;
        add('skill', key, { skillName: `${name}-${file.path.split('/').pop()!.replace(/\.md$/i, '')}`.slice(0, 64), files: [{ ...file, path: 'SKILL.md' }] });
        diagnostics.push({ code: 'commandConverted', constituent: key });
      }
    }
    const mcpFile = loc.format === 'antigravity' ? 'mcp_config.json' : '.mcp.json';
    const mcp = json(mcpFile);
    if (mcp !== undefined) { if (!record(mcp) || !record(mcp.mcpServers)) return refuse('plugin_schema'); mcps(mcp.mcpServers); }
    if (isClaudePluginFormat(loc.format) && manifest.mcpServers !== undefined) {
      if (record(manifest.mcpServers)) mcps(manifest.mcpServers);
      else for (const member of paths(manifest.mcpServers, [])) { const config = json(member); if (!record(config) || !record(config.mcpServers)) return refuse('plugin_schema'); mcps(config.mcpServers); }
    }
    const hookFile = loc.format === 'antigravity' ? 'hooks.json' : 'hooks/hooks.json';
    if (json(hookFile) !== undefined) hooks(json(hookFile));
    if (isClaudePluginFormat(loc.format) && manifest.hooks !== undefined) for (const member of paths(manifest.hooks, [])) {
      if (member !== hookFile) hooks(json(member));
    }
  }
  if (dropped.size) diagnostics.push({ code: 'droppedEnvValues' });
  // Recheck the whole inventory, including non-executable support files and directory membership.
  for (const file of originals) {
    const current = await fs.lstat(await sourcePath(source.root, join(loc.base, file.path)));
    if (!current.isFile() || current.nlink !== 1 || current.dev !== file.dev || current.ino !== file.ino || current.mtimeMs !== file.mtime || current.ctimeMs !== file.ctime) return refuse('plugin_source_changed');
  }
  for (const folder of folders) {
    const current = await fs.lstat(folder.path ? await sourcePath(source.root, folder.path) : source.root);
    if (!current.isDirectory() || current.dev !== folder.dev || current.ino !== folder.ino || current.mtimeMs !== folder.mtime || current.ctimeMs !== folder.ctime) return refuse('plugin_source_changed');
  }
  const after = await fs.lstat(source.root);
  if (after.dev !== anchor.dev || after.ino !== anchor.ino) return refuse('plugin_source_changed');
  const snapshotHash = canonicalHash(originals.map(f => ({ path: f.path, hash: f.hash, executable: f.mode })));
  const manifestOriginal = originals.find(f => f.path === loc.manifest);
  if (!manifestOriginal) return refuse('plugin_schema');
  const plugin: PluginSnapshot['plugin'] = { schemaVersion: 1, scope: source.scope ?? (source.projectId ? { kind: 'project', projectId: source.projectId } : { kind: 'app' }), description,
    ...(manifest.version !== undefined && { upstreamVersion: safeText(manifest.version) }),
    ...(loc.format === 'antigravity' && { sourceIntent: { ...(manifest.disabled !== undefined && { disabled: manifest.disabled as boolean }),
      metadata: Object.fromEntries(Object.entries(manifest).filter(([key]) => ['author', 'license', 'keywords', 'displayName'].includes(key))) } }),
    inventoryFiles: inventory.map(f => ({ ...f })),
    bundleSha256: canonicalHash({ version: PLUGIN_IMPORT_VERSION, format: loc.format, inventoryFiles: inventory, children, existingConstituents, constituentOrder }),
    provenance: { format: loc.format, importerVersion: PLUGIN_IMPORT_VERSION, sourceKey: source.sourceKey,
      ...(source.projectId && { projectId: source.projectId }), manifestSha256: manifestOriginal.hash, sourceSnapshotSha256: snapshotHash,
      ...(manifest.repositoryUrl !== undefined && { repositoryUrl: safeText(manifest.repositoryUrl) }), ...(manifest.commit !== undefined && { commit: safeText(manifest.commit) }) } };
  // Validation remains the canonical authority, even before children have catalog ids.
  if (!validatePayload('plugin', { ...plugin, constituents: existingConstituents }).ok) return refuse('plugin_schema');
  const checks = Object.freeze([...sourceChecks.values()]);
  const sourceWitness = Object.freeze({ check: () => {
    try { for (const check of checks) check(); }
    catch { // telemetry-exempt: native source changes become a safe refusal without host paths
      return refuse('plugin_source_changed');
    }
  } });
  sourceWitness.check();
  return { sourceWitness, candidate, children, existingConstituents, constituentOrder, plugin, diagnostics, droppedEnvValues: [...dropped].sort(), fingerprint: canonicalHash({ anchor: { dev: anchor.dev, ino: anchor.ino }, originals, folders, plugin, children, existingConstituents, constituentOrder }) };
}

/** Desktop main registers the selected anchor; handles are opaque, expiring, and never portable. */
const pickerSources = new Map<string, { source: RegisteredPluginSource; expires: number }>();
export async function registerPluginImportHandle(root: string, scope: ManagedPluginScope): Promise<string> {
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return refuse('plugin_path_refused');
  const handle = randomUUID();
  const now = Date.now();
  for (const [key, value] of pickerSources) if (value.expires <= now) pickerSources.delete(key);
  if (pickerSources.size >= 200) return refuse('plugin_limit');
  pickerSources.set(handle, { source: { root, scope, sourceKey: handle, bundleRoot: true, ...(scope.kind === 'project' && { projectId: scope.projectId }) }, expires: now + 10 * 60 * 1000 });
  return handle;
}
export function resolvePluginImportHandle(handle: string): RegisteredPluginSource {
  const found = pickerSources.get(handle);
  if (!found || found.expires <= Date.now()) { pickerSources.delete(handle); return refuse('plugin_source_changed'); }
  return { ...found.source };
}
