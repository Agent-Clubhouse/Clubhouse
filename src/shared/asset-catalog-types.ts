/**
 * The asset catalog (#2737): reusable MCP definitions, skill bundles and
 * instruction blocks, kept once per installation. They're the parts managed
 * agents are set up from.
 *
 * Stable ids and immutable revisions. Revision history is linear.
 *
 * No user-facing strings. Issues and errors carry codes and structured details,
 * never payload values, so they can't echo what a validator rejected.
 */

export type AssetKind = 'mcp' | 'skill' | 'block' | 'rule' | 'hook' | 'plugin';

// ── Payloads: what a revision holds ──────────────────────────────────────

/** A package's own version. Separate from catalog revisions: a floating spec stays floating. */
export interface UpstreamPackage {
  package: string;
  version?: string;
}

export interface McpAssetPayload {
  /** The server key it projects to. Changing it takes a new revision; renaming the asset doesn't touch it. */
  serverKey: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  /** Literal, non-secret values only. */
  env?: Record<string, string>;
  /** Names the CLI forwards from its own environment: the runtime-owned reference for a secret (`McpServerDef.env_vars`). */
  envVars?: string[];
  /** Signs in through something outside the catalog. Says nothing about whether that sign-in works. */
  auth?: 'external';
  upstream?: UpstreamPackage;
}

export interface SkillFile {
  /** Relative to the bundle, with `/` separators. */
  path: string;
  content: string;
  encoding?: 'utf8' | 'base64';
  executable?: boolean;
}

export interface SkillAssetPayload {
  skillName: string;
  /** The complete bundle: `SKILL.md` and its supporting files. */
  files: SkillFile[];
}

/** Text only. A block's name or text grants no role, tool or access. A whole document is one block. */
export interface BlockAssetPayload {
  content: string;
}

export type ManagedPluginFormat = 'claude-code' | 'antigravity' | 'clubhouse';
export type ManagedPluginScope = { kind: 'app' } | { kind: 'project'; projectId: string };

export interface RuleAssetPayload {
  content: string;
  /** Confined relative member location, never a host path. */
  sourceLocation: string;
  originalTrigger: unknown;
  activation: 'always' | 'directory' | 'glob' | 'manual' | 'model-decision';
  globs?: string[];
  directories?: string[];
  description?: string;
}

export type HookEvent = 'session.start' | 'tool.before' | 'tool.after' | 'tool.failure' | 'turn.stop' | 'session.end'
  | 'user.prompt' | 'model.before' | 'model.after' | 'permission.request' | 'context.after_compact' | 'unknown';
export interface HookAssetPayload {
  event: HookEvent;
  sourceEvent: string;
  sourceContract: ManagedPluginFormat | 'copilot' | 'codex';
  matcher?: { language: 'all' | 'exact' | 'regex'; dialect?: string; pattern?: string };
  command?: string;
  args?: string[];
  files: SkillFile[];
  timeoutSeconds?: number;
  async?: boolean;
  cwdPolicy?: 'bundle-root' | 'worktree';
  envVars?: string[];
  outputContract?: 'observational' | 'restrictive' | 'source-specific';
  /** Sanitized diagnostics only; never passed through to provider settings. */
  unsupportedFields?: Record<string, unknown>;
}

export interface ManagedPluginConstituent {
  key: string;
  kind: 'skill' | 'rule' | 'mcp' | 'hook';
  assetId: string;
  revision: number;
  sha256: string;
}
export interface ManagedPluginProvenance {
  format: ManagedPluginFormat;
  importerVersion: number;
  projectId?: string;
  sourceKey: string;
  manifestSha256: string;
  sourceSnapshotSha256: string;
  repositoryUrl?: string;
  commit?: string;
}
export interface ManagedPluginPayload {
  schemaVersion: 1;
  scope: ManagedPluginScope;
  description: string;
  upstreamVersion?: string;
  /** Import intent only; grants no activation authority. */
  sourceIntent?: { disabled?: boolean; metadata?: Record<string, unknown> };
  constituents: ManagedPluginConstituent[];
  /** Complete immutable sanitized bundle inventory, including manifests and non-executable support data. Never projected. */
  inventoryFiles: SkillFile[];
  bundleSha256: string;
  provenance: ManagedPluginProvenance;
}
export type ManagedPluginRevision = ManagedPluginPayload;

export interface AssetPayloadByKind {
  mcp: McpAssetPayload;
  skill: SkillAssetPayload;
  block: BlockAssetPayload;
  rule: RuleAssetPayload;
  hook: HookAssetPayload;
  plugin: ManagedPluginPayload;
}

export type AssetPayload = AssetPayloadByKind[AssetKind];

// ── Catalog records ──────────────────────────────────────────────────────

/** Who an asset belongs to. `project` is representable and not decided: nothing here assigns a project's blocks to its agents. */
export type AssetOwner = { kind: 'library' } | { kind: 'agent'; agentId: string } | { kind: 'project'; projectId: string };

export type AssetSource =
  | { kind: 'user' }
  | { kind: 'managed-plugin-import'; format: ManagedPluginFormat; sourceKey: string; projectId?: string }
  | { kind: 'builtin'; builtinId: string }
  /** Ids and names, never a path. */
  | { kind: 'import'; from: 'native-mcp' | 'project-skill' | 'persona' | 'native-subagent' | 'project-defaults'; projectId?: string; nativeName?: string }
  /**
   * Contributed by a plugin through its agentConfig API (#3245), for one
   * project: `key` is `instructions`, or `mcp:<serverKey>`. The plugin's next
   * write updates the same part. Ids only, never a path.
   */
  | { kind: 'plugin'; pluginId: string; projectId: string; key: string }
  /**
   * Checked into a project's repository under `.clubhouse/parts/` and added to
   * the library by a person. `key` is `skill:<folder>`,
   * `block:<file name>` or `mcp:<serverKey>`. The repository's copy never
   * updates the part by itself. Ids only, never a path.
   */
  | { kind: 'project'; projectId: string; key: string }
  /** A copy of another part, with the revision it started from. Nothing makes one now; a saved one keeps that revision readable. */
  | { kind: 'copy'; originAssetId: string; originRevision: number };

/** What listing and delivery need from a revision, without reading its payload. Holds no file content, instruction text or env values. */
export type AssetProjection =
  | {
    kind: 'mcp';
    serverKey: string;
    transport: McpAssetPayload['transport'];
    envVars: string[];
    auth?: 'external';
    upstream?: UpstreamPackage & { floating: boolean };
  }
  | { kind: 'skill'; skillName: string; filePaths: string[] }
  | { kind: 'block'; bytes: number }
  | { kind: 'rule'; bytes: number; activation: RuleAssetPayload['activation'] }
  | { kind: 'hook'; event: HookEvent; sourceContract: HookAssetPayload['sourceContract']; filePaths: string[]; envVars: string[] }
  | { kind: 'plugin'; scope: ManagedPluginScope; constituents: ManagedPluginConstituent[]; bundleSha256: string };

export interface AssetRevisionRecord {
  revision: number;
  savedAt: string;
  contentHash: string;
  projection: AssetProjection;
}

export interface CatalogEntry {
  id: string;
  kind: AssetKind;
  name: string;
  owner: AssetOwner;
  source: AssetSource;
  createdAt: string;
  headRevision: number;
  /** Ascending. After a deletion, only the revisions something still refers to. */
  revisions: AssetRevisionRecord[];
  /** Set when deleted but still kept, such as for a copy's origin. */
  deletedAt?: string;
}

export const ASSET_CATALOG_VERSION = 3;

export interface CatalogIndex {
  version: typeof ASSET_CATALOG_VERSION;
  assets: Record<string, CatalogEntry>;
  /** From a composition model that was never connected (#4361). Not read; written back as found. */
  compositions: Record<string, unknown>;
  /** As `compositions`. */
  runs: Record<string, unknown>;
}

// ── Errors, validation ───────────────────────────────────────────────────

export type ValidationCode =
  | 'invalid_shape'
  | 'unknown_field'
  | 'invalid_name'
  | 'invalid_identifier'
  | 'reserved_namespace'
  | 'invalid_transport_fields'
  | 'invalid_url'
  | 'invalid_skill_path'
  | 'duplicate_skill_path'
  | 'missing_skill_entrypoint'
  | 'too_large'
  | 'invalid_encoding'
  | 'secret_value'
  | 'credential_file'
  | 'launch_settings_in_instruction'
  | 'unsupported_native_field';

export interface ValidationIssue {
  code: ValidationCode;
  /** Where it is, such as `env.GITHUB_TOKEN` or `files[2].path`. Never the value. */
  path: string;
}

export type AssetCatalogErrorCode =
  | 'invalid_payload'
  | 'asset_missing'
  | 'asset_deleted'
  | 'asset_exists'
  | 'stale_revision'
  | 'stale_name'
  | 'revision_unavailable'
  | 'payload_corrupt'
  | 'catalog_corrupt'
  | 'catalog_version_unsupported'
  | 'builtin_read_only'
  | 'agent_not_permitted';
