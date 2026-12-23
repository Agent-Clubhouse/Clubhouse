/**
 * What may enter the asset catalog (#2737). Schemas are closed: an unknown field
 * is an error, so a provider, a credential or a worktree can't arrive under a
 * name nobody thought of. Saved revisions are immutable and kept, so a secret
 * that got in could never be taken back out: secrets are refused here, not
 * scrubbed later. Issues name a location and never a value.
 */

import { frontMatterLaunchSettings } from '../../../shared/front-matter';
import type {
  AssetKind,
  AssetPayload,
  AssetPayloadByKind,
  AssetProjection,
  BlockAssetPayload,
  McpAssetPayload,
  RuleAssetPayload,
  HookAssetPayload,
  ManagedPluginPayload,
  SkillAssetPayload,
  SkillFile,
  UpstreamPackage,
  ValidationCode,
  ValidationIssue,
} from '../../../shared/asset-catalog-types';
import { MANAGED_HOOK_EVENTS } from '../../../shared/managed-hook-types';
import { isSafeSkillPathSegment, MAX_SKILL_PATH_CHARS, SKILL_ENTRYPOINT } from '../../../shared/skill-paths';
import { containsSecretToken, isSecretKey, redactSecretValues } from '../../telemetry/diag-redaction';
import { isRecord } from '../../../shared/records';
import { isPositive, oneOfText } from '../../../shared/remote-page';
import { closedRecord, either, exactRecord, isBoolean, isString, matching, oneOf, openRecord, optional, text, whole, type Check } from '../../../shared/shapes';

export const MAX_BLOCK_BYTES = 1024 * 1024;
export const MAX_SKILL_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_SKILL_BUNDLE_BYTES = 25 * 1024 * 1024;
export const MAX_SKILL_FILES = 500;

const MAX_NAME_CHARS = 120;

const OBJECT_KEY_TRAPS = new Set(['__proto__', 'constructor', 'prototype']);
const ID_RE = /^[A-Za-z0-9][\w.:-]{0,127}$/;
/** An asset id is also a directory name, so it has to be a safe one on every platform. */
const ASSET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SERVER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
// eslint-disable-next-line no-control-regex -- Catalog names must reject ASCII control characters, including DEL.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;

/** Clubhouse's own: its MCP bridge, its skills, and the variables it sets. Only a built-in may project here. */
const RESERVED_NAME_RE = /^clubhouse(?:[-_.].*)?$/i;
const RESERVED_ENV_RE = /^CLUBHOUSE_/i;

/** Files that hold credentials by convention. A skill bundle never carries them. */
const CREDENTIAL_FILE_RE = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.json)?|.*\.(?:pem|key|p12|pfx))$/i;

/** How file systems and CLIs may see two spellings as one. */
export function collisionKey(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

/** An agent, run, project or built-in id: only ever a key or a value in the index. Never something shaped like a credential. */
export function isCatalogId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value) && !OBJECT_KEY_TRAPS.has(value) && !containsSecretToken(value);
}

/** Lower case only: on macOS and Windows, two ids that differ by case would be one directory. */
export function isAssetId(value: unknown): value is string {
  return typeof value === 'string' && ASSET_ID_RE.test(value) && !WINDOWS_DEVICE_RE.test(value) && !OBJECT_KEY_TRAPS.has(value) && !containsSecretToken(value);
}

/** Ids arrive from outside, so index lookups can't fall through to a prototype. */
export function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

class Issues {
  readonly list: ValidationIssue[] = [];

  add(code: ValidationCode, path: string): void {
    this.list.push({ code, path });
  }

  /** Every key must be one of `allowed`. */
  closed(raw: Record<string, unknown>, allowed: readonly string[], prefix: string): void {
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) this.add('unknown_field', `${prefix}${safeKey(key)}`);
    }
  }
}

/** A key from a payload can be anything, including a credential pasted in the wrong place. */
function safeKey(key: string): string {
  return /^[\w.-]{1,64}$/.test(key) && !containsSecretToken(key) ? key : '<key>';
}

function optionalString(raw: Record<string, unknown>, key: string, issues: Issues): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value) {
    issues.add('invalid_shape', key);
    return undefined;
  }
  return value;
}

function stringList(value: unknown, path: string, issues: Issues): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    issues.add('invalid_shape', path);
    return [];
  }
  return value as string[];
}

function hasSecretValue(value: string): boolean {
  return redactSecretValues(value) !== value;
}

// ── MCP ──────────────────────────────────────────────────────────────────

const MCP_FIELDS = ['serverKey', 'transport', 'command', 'args', 'url', 'env', 'envVars', 'auth', 'upstream'] as const;

/** A flag named like a secret takes its value from the next argument or after `=`, and the value is literal. */
const SECRET_FLAG_RE = /^--?([A-Za-z][\w-]*)(?:=(.*))?$/;
/** Flags too short or common for the shared list of secret names. */
const SECRET_FLAG_NAME_RE = /^(?:pass|pwd|pat|cred|creds|key)$/i;

function isSecretFlag(name: string): boolean {
  return isSecretKey(name) || SECRET_FLAG_NAME_RE.test(name);
}

/** Env names that hold secrets: the secret flag names, plus `OPENAI_KEY`, `DB_PASS`, `DB_PWD`, `GH_PAT`, `X_TOKEN`. */
const SECRET_ENV_SUFFIX_RE = /_(?:key|pass|pwd|pat|token)$/i;

export function isSecretEnvName(name: string): boolean {
  return isSecretFlag(name) || SECRET_ENV_SUFFIX_RE.test(name);
}

/**
 * Which arguments give a secret away. A secret flag's next argument counts even
 * if it starts with a dash: a password can. Whole-number values pass, for
 * `--max-tokens 4000`.
 */
function secretArgs(args: readonly string[]): number[] {
  return args.flatMap((arg, index) => {
    const flag = SECRET_FLAG_RE.exec(arg);
    if (hasSecretValue(arg)) return [index];
    if (!flag || !isSecretFlag(flag[1])) return [];
    const value = flag[2] ?? args[index + 1];
    return value !== undefined && !/^\d{1,9}$/.test(value) ? [index] : [];
  });
}

function checkArgs(args: string[], issues: Issues): void {
  for (const index of secretArgs(args)) issues.add('secret_value', `args[${index}]`);
}

/** Webhook URLs are the credential: whoever holds one can post. */
const WEBHOOK_URL_RE = /\/\/(?:hooks\.slack\.com\/(?:services|workflows)\/|(?:[\w-]+\.)?discord(?:app)?\.com\/api\/webhooks\/|[\w.-]+\.webhook\.office\.com\/)/i;

function checkUrl(url: string, issues: Issues): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // telemetry-exempt: reported to the caller as a validation issue
    issues.add('invalid_url', 'url');
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') issues.add('invalid_url', 'url');
  if (parsed.username || parsed.password) issues.add('secret_value', 'url');
  for (const key of parsed.searchParams.keys()) {
    if (isSecretFlag(key)) issues.add('secret_value', 'url');
  }
  if (WEBHOOK_URL_RE.test(url)) issues.add('secret_value', 'url');
  // Fragments and matrix parameters aren't query strings, and carry tokens too.
  if (hasSecretValue(url)) issues.add('secret_value', 'url');
}

function checkUpstream(raw: unknown, issues: Issues): UpstreamPackage | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || typeof raw.package !== 'string' || !raw.package || (raw.version !== undefined && typeof raw.version !== 'string')) {
    issues.add('invalid_shape', 'upstream');
    return undefined;
  }
  issues.closed(raw, ['package', 'version'], 'upstream.');
  if (hasSecretValue(raw.package) || (typeof raw.version === 'string' && hasSecretValue(raw.version))) issues.add('secret_value', 'upstream');
  return { package: raw.package, ...(raw.version !== undefined && { version: raw.version as string }) };
}

function validateMcp(raw: Record<string, unknown>, issues: Issues, reservedAllowed: boolean): McpAssetPayload | null {
  issues.closed(raw, MCP_FIELDS, '');
  const { serverKey, transport } = raw;
  if (typeof serverKey !== 'string' || !SERVER_KEY_RE.test(serverKey) || OBJECT_KEY_TRAPS.has(serverKey) || containsSecretToken(serverKey)) {
    issues.add('invalid_identifier', 'serverKey');
  } else if (RESERVED_NAME_RE.test(serverKey) && !reservedAllowed) {
    issues.add('reserved_namespace', 'serverKey');
  }
  if (transport !== 'stdio' && transport !== 'http' && transport !== 'sse') issues.add('invalid_shape', 'transport');

  const command = optionalString(raw, 'command', issues);
  const url = optionalString(raw, 'url', issues);
  const args = stringList(raw.args, 'args', issues);
  if (transport === 'stdio' && (!command || url)) issues.add('invalid_transport_fields', 'transport');
  if ((transport === 'http' || transport === 'sse') && (!url || command || args.length > 0)) issues.add('invalid_transport_fields', 'transport');
  if (command && hasSecretValue(command)) issues.add('secret_value', 'command');
  checkArgs(args, issues);
  if (url) checkUrl(url, issues);

  const env: Record<string, string> = {};
  if (raw.env !== undefined && !isRecord(raw.env)) issues.add('invalid_shape', 'env');
  for (const [name, value] of Object.entries(isRecord(raw.env) ? raw.env : {})) {
    const at = `env.${safeKey(name)}`;
    if (!ENV_NAME_RE.test(name) || OBJECT_KEY_TRAPS.has(name) || containsSecretToken(name)) issues.add('invalid_identifier', at);
    else if (RESERVED_ENV_RE.test(name)) issues.add('reserved_namespace', at);
    if (typeof value !== 'string') {
      issues.add('invalid_shape', at);
      continue;
    }
    if ((isSecretEnvName(name) && !/^\d{1,9}$/.test(value)) || hasSecretValue(value)) issues.add('secret_value', at);
    env[name] = value;
  }

  const envVars = stringList(raw.envVars, 'envVars', issues);
  envVars.forEach((name, index) => {
    if (!ENV_NAME_RE.test(name) || OBJECT_KEY_TRAPS.has(name) || containsSecretToken(name)) issues.add('invalid_identifier', `envVars[${index}]`);
    else if (RESERVED_ENV_RE.test(name)) issues.add('reserved_namespace', `envVars[${index}]`);
    else if (name in env) issues.add('invalid_shape', `envVars[${index}]`);
  });
  if (new Set(envVars).size !== envVars.length) issues.add('invalid_shape', 'envVars');

  if (raw.auth !== undefined && raw.auth !== 'external') issues.add('invalid_shape', 'auth');
  const upstream = checkUpstream(raw.upstream, issues);

  return {
    serverKey: serverKey as string,
    transport: transport as McpAssetPayload['transport'],
    ...(command !== undefined && { command }),
    ...(args.length > 0 && { args }),
    ...(url !== undefined && { url }),
    ...(Object.keys(env).length > 0 && { env }),
    ...(envVars.length > 0 && { envVars }),
    ...(raw.auth === 'external' && { auth: 'external' as const }),
    ...(upstream && { upstream }),
  };
}

// ── Skills ───────────────────────────────────────────────────────────────

/** The same rule the skill editors check before saving (#3247). */
const isSafePathSegment = isSafeSkillPathSegment;

function decodedSize(file: SkillFile): number {
  return file.encoding === 'base64' ? Buffer.from(file.content, 'base64').byteLength : Buffer.byteLength(file.content, 'utf8');
}

function isCanonicalBase64(content: string): boolean {
  return /^[A-Za-z0-9+/]*={0,2}$/.test(content) && content.length % 4 === 0;
}

function validateSkill(raw: Record<string, unknown>, issues: Issues, reservedAllowed: boolean, entrypointRequired = true): SkillAssetPayload | null {
  issues.closed(raw, ['skillName', 'files'], '');
  const { skillName, files } = raw;
  if (typeof skillName !== 'string' || !isSafePathSegment(skillName) || skillName.length > 64 || OBJECT_KEY_TRAPS.has(skillName) || containsSecretToken(skillName)) {
    issues.add('invalid_identifier', 'skillName');
  } else if (RESERVED_NAME_RE.test(skillName) && !reservedAllowed) {
    issues.add('reserved_namespace', 'skillName');
  }
  if (!Array.isArray(files)) {
    issues.add('invalid_shape', 'files');
    return null;
  }
  if (files.length > (entrypointRequired ? MAX_SKILL_FILES : 1000)) issues.add('too_large', 'files');

  const seen = new Set<string>();
  const clean: SkillFile[] = [];
  let total = 0;
  files.forEach((file: unknown, index) => {
    const at = `files[${index}]`;
    if (!isRecord(file) || typeof file.path !== 'string' || typeof file.content !== 'string') {
      issues.add('invalid_shape', at);
      return;
    }
    issues.closed(file, ['path', 'content', 'encoding', 'executable'], `${at}.`);
    const segments = file.path.split('/');
    if (file.path.length > MAX_SKILL_PATH_CHARS || !segments.every(isSafePathSegment)) {
      issues.add('invalid_skill_path', `${at}.path`);
      return;
    }
    if (segments.some((segment) => CREDENTIAL_FILE_RE.test(segment))) issues.add('credential_file', `${at}.path`);
    if (containsSecretToken(file.path)) issues.add('secret_value', `${at}.path`);
    const key = collisionKey(file.path);
    if (seen.has(key)) issues.add('duplicate_skill_path', `${at}.path`);
    seen.add(key);

    if (file.encoding !== undefined && file.encoding !== 'utf8' && file.encoding !== 'base64') issues.add('invalid_encoding', `${at}.encoding`);
    if (file.encoding === 'base64' && !isCanonicalBase64(file.content)) issues.add('invalid_encoding', `${at}.content`);
    if (file.executable !== undefined && typeof file.executable !== 'boolean') issues.add('invalid_shape', `${at}.executable`);

    const entry: SkillFile = {
      path: file.path,
      content: file.content,
      ...(file.encoding === 'base64' && { encoding: 'base64' as const }),
      ...(file.executable === true && { executable: true }),
    };
    const size = decodedSize(entry);
    total += size;
    if (size > MAX_SKILL_FILE_BYTES) issues.add('too_large', `${at}.content`);
    const text = entry.encoding === 'base64' ? Buffer.from(entry.content, 'base64').toString('latin1') : entry.content;
    if (containsSecretToken(text)) issues.add('secret_value', `${at}.content`);
    clean.push(entry);
  });
  if (total > MAX_SKILL_BUNDLE_BYTES) issues.add('too_large', 'files');

  // A path can't be both a file and a directory: `a` beside `a/b`.
  for (const key of seen) {
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join('/'))) issues.add('duplicate_skill_path', 'files');
    }
  }
  if (entrypointRequired && !clean.some((file) => file.path === SKILL_ENTRYPOINT)) issues.add('missing_skill_entrypoint', 'files');
  clean.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { skillName: skillName as string, files: clean };
}

// ── Blocks ───────────────────────────────────────────────────────────────

function validateBlock(raw: Record<string, unknown>, issues: Issues): BlockAssetPayload | null {
  issues.closed(raw, ['content'], '');
  const { content } = raw;
  if (typeof content !== 'string' || !content.trim()) {
    issues.add('invalid_shape', 'content');
    return null;
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_BLOCK_BYTES) issues.add('too_large', 'content');
  if (containsSecretToken(content)) issues.add('secret_value', 'content');
  // Front matter like the old persona files' carries model and orchestrator. An import splits them out, so a block can't smuggle them in.
  if (frontMatterLaunchSettings(content).length > 0) issues.add('launch_settings_in_instruction', 'content');
  return { content };
}

/** Inert metadata is still persisted: refuse credentials, host paths and prototype keys. */
export function safePluginMetadata(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= MAX_BLOCK_BYTES && !hasSecretValue(value)
    && !/(?:^|[\s"'=])(?:[A-Za-z]:[\\/]|\\\\|\/(?!\/)|~[\\/])/.test(value);
  if (Array.isArray(value)) return value.length <= 2000 && value.every(v => safePluginMetadata(v, depth + 1));
  return isRecord(value) && Object.keys(value).length <= 2000 && Object.entries(value).every(([k, v]) =>
    !OBJECT_KEY_TRAPS.has(k) && !['env', 'environment', 'headers'].includes(k) && !isSecretKey(k) && safePluginMetadata(k, depth + 1) && safePluginMetadata(v, depth + 1));
}

export function confinedPluginPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_SKILL_PATH_CHARS && value.split('/').every(isSafePathSegment);
}
export const isSha256 = matching(/^[0-9a-f]{64}$/);
export const HOOK_EVENTS = [...MANAGED_HOOK_EVENTS, 'unknown'] as const;

export const isActivation = oneOfText('always', 'directory', 'glob', 'manual', 'model-decision');
const isPluginFormat = oneOfText('claude-code', 'antigravity', 'clubhouse');
export const isSourceContract = oneOfText('claude-code', 'antigravity', 'copilot', 'codex', 'clubhouse');
const metadataText = (max: number, min = 0) => (value: unknown): value is string => text(max, min)(value) && safePluginMetadata(value);

function validateRule(raw: Record<string, unknown>, issues: Issues): RuleAssetPayload | null {
  issues.closed(raw, ['content', 'sourceLocation', 'originalTrigger', 'activation', 'globs', 'directories', 'description'], '');
  const block = validateBlock({ content: raw.content }, issues);
  if (!confinedPluginPath(raw.sourceLocation)) issues.add('invalid_skill_path', 'sourceLocation');
  if (!isActivation(raw.activation)) issues.add('invalid_shape', 'activation');
  if (!hasOwn(raw, 'originalTrigger') || !safePluginMetadata(raw.originalTrigger)) issues.add('invalid_shape', 'originalTrigger');
  for (const field of ['globs', 'directories']) {
    const values = stringList(raw[field], field, issues);
    if (values.length > 200 || values.some(v => !v || v.length > MAX_SKILL_PATH_CHARS || /^[\\/]|^[A-Za-z]:/.test(v)
      || v.split(/[\\/]/).includes('..') || !safePluginMetadata(v))) issues.add('invalid_skill_path', field);
    if (field === 'directories' && values.some(v => !confinedPluginPath(v))) issues.add('invalid_skill_path', field);
  }
  if (raw.activation === 'glob' && (!Array.isArray(raw.globs) || raw.globs.length === 0)) issues.add('invalid_shape', 'globs');
  if (raw.activation === 'directory' && (!Array.isArray(raw.directories) || raw.directories.length === 0)) issues.add('invalid_shape', 'directories');
  if (!optional(metadataText(Infinity))(raw.description)) issues.add('invalid_shape', 'description');
  return block ? raw as unknown as RuleAssetPayload : null;
}

const isMatcher = openRecord({ language: oneOfText('all', 'exact', 'regex'), pattern: optional(text(1024)), dialect: optional(isString) });

function validateHook(raw: Record<string, unknown>, issues: Issues): HookAssetPayload | null {
  issues.closed(raw, ['event', 'sourceEvent', 'sourceContract', 'matcher', 'command', 'args', 'files', 'timeoutSeconds', 'async', 'cwdPolicy', 'envVars', 'outputContract', 'unsupportedFields'], '');
  if (!(HOOK_EVENTS as readonly unknown[]).includes(raw.event)) issues.add('invalid_shape', 'event');
  if (!isSourceContract(raw.sourceContract)) issues.add('invalid_shape', 'sourceContract');
  if (!metadataText(120, 1)(raw.sourceEvent)) issues.add('invalid_shape', 'sourceEvent');
  if (raw.matcher !== undefined) {
    if (!isRecord(raw.matcher)) issues.add('invalid_shape', 'matcher');
    else {
      issues.closed(raw.matcher, ['language', 'dialect', 'pattern'], 'matcher.');
      if (!isMatcher(raw.matcher) || !safePluginMetadata(raw.matcher)
        || raw.matcher.language !== 'all' && raw.matcher.pattern === undefined) issues.add('invalid_shape', 'matcher');
    }
  }
  const command = optionalString(raw, 'command', issues);
  if (command && !safePluginMetadata(command)) issues.add('secret_value', 'command');
  const args = stringList(raw.args, 'args', issues); checkArgs(args, issues);
  if (args.length > 200 || !safePluginMetadata(args)) issues.add('invalid_shape', 'args');
  const envVars = stringList(raw.envVars, 'envVars', issues);
  if (new Set(envVars).size !== envVars.length || envVars.some(v => !ENV_NAME_RE.test(v) || RESERVED_ENV_RE.test(v))) issues.add('invalid_identifier', 'envVars');
  if (raw.timeoutSeconds !== undefined && (!isPositive(raw.timeoutSeconds) || raw.timeoutSeconds > 3600)) issues.add('invalid_shape', 'timeoutSeconds');
  if (!optional(isBoolean)(raw.async)) issues.add('invalid_shape', 'async');
  if (!optional(oneOf('bundle-root', 'worktree'))(raw.cwdPolicy)) issues.add('invalid_shape', 'cwdPolicy');
  if (!optional(oneOfText('observational', 'restrictive', 'source-specific'))(raw.outputContract)) issues.add('invalid_shape', 'outputContract');
  if (raw.unsupportedFields !== undefined && (!isRecord(raw.unsupportedFields) || !safePluginMetadata(raw.unsupportedFields))) issues.add('invalid_shape', 'unsupportedFields');
  const bundle = validateSkill({ skillName: 'hook-bundle', files: raw.files }, issues, false, false);
  return bundle ? { ...raw, files: bundle.files } as unknown as HookAssetPayload : null;
}

const isScope = either(exactRecord({ kind: oneOf('app') }), exactRecord({ kind: oneOf('project'), projectId: isCatalogId }));
const isSourceIntent = closedRecord({ disabled: optional(isBoolean), metadata: optional(isRecord) });
const isConstituent = openRecord({
  key: isCatalogId, kind: oneOfText('skill', 'rule', 'mcp', 'hook'), assetId: isAssetId, revision: whole(1), sha256: isSha256,
});
const isProvenance = openRecord({
  format: isPluginFormat, importerVersion: whole(1), sourceKey: isCatalogId, projectId: optional(isCatalogId),
  manifestSha256: isSha256, sourceSnapshotSha256: isSha256, commit: optional(matching(/^[0-9a-f]{40,64}$/)),
});

function validatePlugin(raw: Record<string, unknown>, issues: Issues): ManagedPluginPayload | null {
  issues.closed(raw, ['schemaVersion', 'scope', 'description', 'upstreamVersion', 'sourceIntent', 'constituents', 'inventoryFiles', 'bundleSha256', 'provenance'], '');
  if (raw.schemaVersion !== 1) issues.add('invalid_shape', 'schemaVersion');
  if (!isScope(raw.scope)) issues.add('invalid_shape', 'scope');
  if (!metadataText(4096)(raw.description)) issues.add('invalid_shape', 'description');
  if (!optional(metadataText(120))(raw.upstreamVersion)) issues.add('invalid_shape', 'upstreamVersion');
  if (!isSha256(raw.bundleSha256)) issues.add('invalid_shape', 'bundleSha256');
  if (raw.sourceIntent !== undefined && (!isSourceIntent(raw.sourceIntent) || !safePluginMetadata(raw.sourceIntent))) issues.add('invalid_shape', 'sourceIntent');
  const keys = new Set<string>();
  if (!Array.isArray(raw.constituents) || raw.constituents.length > 1000) issues.add('invalid_shape', 'constituents');
  else for (const child of raw.constituents) {
    if (!isRecord(child)) { issues.add('invalid_shape', 'constituents'); continue; }
    issues.closed(child, ['key', 'kind', 'assetId', 'revision', 'sha256'], 'constituents.');
    if (!isConstituent(child)) issues.add('invalid_shape', 'constituents');
    const key = collisionKey(String(child.key));
    if (keys.has(key)) issues.add('invalid_shape', 'constituents'); keys.add(key);
  }
  if (!isRecord(raw.provenance)) issues.add('invalid_shape', 'provenance');
  else {
    const p = raw.provenance;
    issues.closed(p, ['format', 'importerVersion', 'projectId', 'sourceKey', 'manifestSha256', 'sourceSnapshotSha256', 'repositoryUrl', 'commit'], 'provenance.');
    if (!isProvenance(p) || !safePluginMetadata(p)) issues.add('invalid_shape', 'provenance');
    if (p.repositoryUrl !== undefined) {
      if (typeof p.repositoryUrl !== 'string') issues.add('invalid_url', 'provenance.repositoryUrl');
      else {
        checkUrl(p.repositoryUrl, issues);
        try {
          const url = new URL(p.repositoryUrl);
          if (url.protocol !== 'https:' || url.search || url.hash || /^(?:localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|\[|.*\.(?:local|internal)$)/i.test(url.hostname)) issues.add('invalid_url', 'provenance.repositoryUrl');
        } catch { // telemetry-exempt: invalid URL is a safe validation issue
          issues.add('invalid_url', 'provenance.repositoryUrl');
        }
      }
    }
  }
  const inventory = validateSkill({ skillName: 'plugin-inventory', files: raw.inventoryFiles }, issues, false, false);
  if (inventory) {
    const entries = new Set<string>();
    for (const file of inventory.files) {
      const segments = file.path.split('/');
      if (segments.length - 1 > 16) issues.add('too_large', 'inventoryFiles');
      for (let i = 1; i <= segments.length; i++) entries.add(collisionKey(segments.slice(0, i).join('/')));
      if ((file.path === 'plugin.json' || file.path === '.claude-plugin/plugin.json') && decodedSize(file) > 1024 * 1024) issues.add('too_large', 'inventoryFiles');
    }
    if (entries.size > 2000) issues.add('too_large', 'inventoryFiles');
  }
  return inventory ? { ...raw, inventoryFiles: inventory.files } as unknown as ManagedPluginPayload : null;
}

// ── Entry points ─────────────────────────────────────────────────────────

export type PayloadValidation<K extends AssetKind> =
  | { ok: true; payload: AssetPayloadByKind[K]; projection: AssetProjection }
  | { ok: false; issues: ValidationIssue[] };

export function projectionOf(kind: AssetKind, payload: AssetPayload): AssetProjection {
  switch (kind) {
    case 'mcp': {
      const mcp = payload as McpAssetPayload;
      return {
        kind,
        serverKey: mcp.serverKey,
        transport: mcp.transport,
        envVars: [...(mcp.envVars ?? [])].sort(),
        ...(mcp.auth && { auth: mcp.auth }),
        ...(mcp.upstream && {
          upstream: { ...mcp.upstream, floating: !mcp.upstream.version || !EXACT_VERSION_RE.test(mcp.upstream.version) },
        }),
      };
    }
    case 'skill': {
      const skill = payload as SkillAssetPayload;
      return { kind, skillName: skill.skillName, filePaths: skill.files.map((file) => file.path) };
    }
    case 'rule': {
      const rule = payload as RuleAssetPayload;
      return { kind, bytes: Buffer.byteLength(rule.content, 'utf8'), activation: rule.activation };
    }
    case 'hook': {
      const hook = payload as HookAssetPayload;
      return { kind, event: hook.event, sourceContract: hook.sourceContract, filePaths: hook.files.map(f => f.path), envVars: [...(hook.envVars ?? [])] };
    }
    case 'plugin': {
      const plugin = payload as ManagedPluginPayload;
      return { kind, scope: plugin.scope, constituents: plugin.constituents, bundleSha256: plugin.bundleSha256 };
    }
    case 'block':
      return { kind, bytes: Buffer.byteLength((payload as BlockAssetPayload).content, 'utf8') };
  }
}

/** `reservedAllowed`: only a built-in may project into Clubhouse's namespaces. */
export function validatePayload<K extends AssetKind>(kind: K, raw: unknown, reservedAllowed = false): PayloadValidation<K> {
  const issues = new Issues();
  if (!isRecord(raw)) return { ok: false, issues: [{ code: 'invalid_shape', path: '' }] };
  let payload: AssetPayload | null = null;
  switch (kind) {
    case 'mcp': payload = validateMcp(raw, issues, reservedAllowed); break;
    case 'skill': payload = validateSkill(raw, issues, reservedAllowed); break;
    case 'block': payload = validateBlock(raw, issues); break;
    case 'rule': payload = validateRule(raw, issues); break;
    case 'hook': payload = validateHook(raw, issues); break;
    case 'plugin': payload = validatePlugin(raw, issues); break;
    default: issues.add('invalid_shape', 'kind');
  }
  if (issues.list.length > 0 || !payload) return { ok: false, issues: issues.list };
  return { ok: true, payload: payload as AssetPayloadByKind[K], projection: projectionOf(kind, payload) };
}

export function nameIssues(name: unknown): ValidationIssue[] {
  if (typeof name !== 'string' || !name.trim() || name.length > MAX_NAME_CHARS || CONTROL_CHARS_RE.test(name)) {
    return [{ code: 'invalid_name', path: 'name' }];
  }
  return containsSecretToken(name) ? [{ code: 'secret_value', path: 'name' }] : [];
}

export const isAssetOwner = either(
  either(exactRecord({ kind: oneOf('library') }), exactRecord({ kind: oneOf('agent'), agentId: isCatalogId })),
  exactRecord({ kind: oneOf('project'), projectId: isCatalogId }),
);
/** Closed, so nothing extra reaches the index. A project owner is representable; nothing here decides what one means. */
export const ownerIssues = (raw: unknown): ValidationIssue[] => (isAssetOwner(raw) ? [] : [{ code: 'invalid_shape', path: 'owner' }]);

/** Per kind. Ids and short names only, so provenance can't carry a path or a value. */
const SOURCES = new Map<unknown, Check<unknown>>([
  ['user', exactRecord({ kind: isString })],
  ['builtin', exactRecord({ kind: isString, builtinId: isCatalogId })],
  ['managed-plugin-import', closedRecord({ kind: isString, format: isPluginFormat, sourceKey: isCatalogId, projectId: optional(isCatalogId) })],
  ['import', closedRecord({
    kind: isString, from: oneOf('native-mcp', 'project-skill', 'persona', 'native-subagent', 'project-defaults'),
    projectId: optional(isCatalogId), nativeName: optional(isCatalogId),
  })],
  // A manifest plugin id (lower case, digits and dashes), a project id and its key.
  ['plugin', exactRecord({ kind: isString, pluginId: (id: unknown): id is string => isCatalogId(id) && /^[a-z0-9-]+$/.test(id), projectId: isCatalogId, key: isCatalogId })],
  ['project', exactRecord({ kind: isString, projectId: isCatalogId, key: isCatalogId })],
]);

/** Built-ins come only from the installer, and a copy can't be claimed. */
export function sourceIssues(raw: unknown, allowBuiltin = false): ValidationIssue[] {
  const known = isRecord(raw) && (allowBuiltin || raw.kind !== 'builtin') && SOURCES.get(raw.kind)?.(raw);
  return known ? [] : [{ code: 'invalid_shape', path: 'source' }];
}

// ── Native adoption ──────────────────────────────────────────────────────

const NATIVE_REFERENCE_RE = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/;

function nativeTransport(raw: Record<string, unknown>): McpAssetPayload['transport'] | null {
  switch (raw.type) {
    case undefined: return raw.url !== undefined ? 'http' : 'stdio';
    case 'stdio': return 'stdio';
    case 'sse': return 'sse';
    case 'http':
    case 'streamable-http': return 'http';
    default: return null;
  }
}

/**
 * An MCP entry from a native config file, as a payload. A value that names the
 * same variable (`GITHUB_TOKEN: "${GITHUB_TOKEN}"`) becomes the forwarded
 * reference every provider supports. A secret-named literal, a reference under a
 * different name and any other field block adoption: nothing is dropped quietly,
 * so nothing that matters for sign-in is lost or copied.
 */
export function adoptNativeMcpServer(serverKey: string, raw: unknown): PayloadValidation<'mcp'> {
  if (!isRecord(raw)) return { ok: false, issues: [{ code: 'invalid_shape', path: '' }] };
  const issues: ValidationIssue[] = [];
  for (const key of Object.keys(raw)) {
    if (['command', 'args', 'env', 'env_vars', 'type', 'url'].includes(key)) continue;
    issues.push({ code: isSecretKey(key) || key === 'headers' ? 'secret_value' : 'unsupported_native_field', path: safeKey(key) });
  }

  if (raw.env !== undefined && !isRecord(raw.env)) issues.push({ code: 'invalid_shape', path: 'env' });
  if (raw.env_vars !== undefined && !Array.isArray(raw.env_vars)) issues.push({ code: 'invalid_shape', path: 'env_vars' });

  const env: Record<string, string> = {};
  const envVars = new Set(Array.isArray(raw.env_vars) ? raw.env_vars as string[] : []);
  for (const [name, value] of Object.entries(isRecord(raw.env) ? raw.env : {})) {
    const reference = typeof value === 'string' ? NATIVE_REFERENCE_RE.exec(value) : null;
    if (reference && reference[1] === name) envVars.add(name);
    else if (reference) issues.push({ code: 'secret_value', path: `env.${safeKey(name)}` });
    else env[name] = value as string;
  }

  const transport = nativeTransport(raw);
  if (!transport) issues.push({ code: 'unsupported_native_field', path: 'type' });
  const result = validatePayload('mcp', {
    serverKey,
    transport,
    ...(raw.command !== undefined && { command: raw.command }),
    ...(raw.args !== undefined && { args: raw.args }),
    ...(raw.url !== undefined && { url: raw.url }),
    ...(Object.keys(env).length > 0 && { env }),
    ...(envVars.size > 0 && { envVars: [...envVars] }),
  });
  if (result.ok === false) return { ok: false, issues: [...issues, ...result.issues] };
  return issues.length > 0 ? { ok: false, issues } : result;
}
