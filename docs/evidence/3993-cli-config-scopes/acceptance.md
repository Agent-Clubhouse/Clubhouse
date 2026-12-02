# Managed and global CLI file snapshots

Part of #3993. Part of #4013. Local read-only slice; independent review required.

Agent Settings General (and the classic combined settings shell) adds a separate
managed/admin and global/user section beside the existing project/agent controls.
Each source shows its full source-file provenance, scope owner, read-only label,
selected preferences and explicit read state. Scope ownership describes the CLI's
configuration layer, not a verification of OS ownership or policy enforcement.
An empty/missing managed file never means no organizational policy applies.

The CLI environment's configured CLAUDE_CONFIG_DIR, CODEX_HOME and COPILOT_HOME
are resolved using the same main-owned directory convention as existing providers.
Relative homes are refused instead of interpreted against an arbitrary cwd. The
view observes host environment locations, not per-session/profile overrides.
A cold POSIX shell environment cache refuses immediately with unavailable status,
without warming it or starting a shell; Windows retains passive process-env resolution.
No CLI, hook, policy helper or credential command runs; no directory/file is created,
recovered, migrated, backed up or written. Launch/chat preparation is unchanged.

## Source inventory and boundaries

- Claude: user `settings.json`; platform `managed-settings.json` under
  `/Library/Application Support/ClaudeCode`, `/etc/claude-code`, or
  `%ProgramFiles%/ClaudeCode`.
- Codex: user `config.toml`; platform `requirements.toml` and system defaults
  `config.toml` under `/etc/codex` or `%ProgramData%/OpenAI/Codex`. Unix legacy
  `/etc/codex/managed_config.toml` has its own explicit legacy-policy label.
- Copilot: user `settings.json` (JSONC); platform `managed-settings.json` under
  `/Library/Application Support/GitHubCopilot`, `/etc/github-copilot`, or
  `%ProgramFiles%/GitHubCopilot`. **Never opens `config.json`**, auth files, provider
  registries or credential stores. Older CLI versions may have no settings.json.

These are file snapshots, not a complete effective configuration, loaded/accepted
policy receipt, access decision or precedence merge. Native MDM/plist/registry,
cloud policy, policy-helper execution, Windows registry path overrides, selected
profiles and launch/runtime overrides remain uninspected. Copilot itself may reject
managed files for ownership/mode reasons; this view makes no acceptance claim.

Official source references checked 2026-12-02:
- https://code.claude.com/docs/en/settings
- https://code.claude.com/docs/en/managed-settings
- https://github.com/openai/codex/blob/main/codex-rs/config/src/loader/mod.rs
- https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference

## Privacy projection (review entry points)

The closed, provider-specific **top-level key allowlists** are in
`src/main/services/cli-config-scopes.ts` (`CLI_CONFIG_KEYS`). Only bounded scalars
and bounded scalar arrays can leave main. Unknown keys and nested objects are
omitted, including env, auth, MCP, hooks, providers, executable commands and URLs
outside those allowlists. Comments and raw file text are never sent over IPC.
Secret-looking values in allowed keys are replaced with `[redacted]`; oversize or
control-bearing strings are also redacted, including each original array string before serialization. Heuristics cannot identify every possible
secret disguised as an ordinary short preference; the closed allowlist is the first
boundary. This is no general configuration browser or raw-file preview.

`src/main/services/cli-config-scopes.test.ts` has one real-file fixture per provider,
with a secret-looking **allowed model value**, safe preference, and env/auth/MCP/
hooks/unknown canaries. It explicitly checks the serialized renderer payload contains
none of the canaries or omitted block names, that the model is redacted, that original
bytes/mtime and directory contents remain unchanged, and that Copilot config.json is
never opened. Additional cases exercise inherited/complex/secret/control values.

Telemetry uses only new bounded feature/action enums. Failures emit a new synthetic
Error with a fixed message, never the filesystem/parser error, source path, provider
values or file text. Renderer tests check this explicitly. The missing-file state is
informational, while invalid/unsafe/oversize/unreadable states remain visible failures.

## Passive read and identity evidence

Each fixed source uses the existing `readOnlyWorktreeFile` strict descriptor reader:
256 KiB limit, overflow byte, regular file checks, O_NOFOLLOW/O_NONBLOCK where the
platform supports them, pinned path/inode/mtime/ctime/size checks around bounded reads,
and strict UTF-8/native JSON/TOML parsing. The original parent namespace is checked
again before releasing a snapshot. Source changes, malformed data, links, directories,
missing files, oversize files and permission failures have explicit empty-value states.
No backup recovery occurs. The TOML parser is existing smol-toml; Copilot JSONC uses
jsonc-parser pinned exactly to 3.3.1 (MIT, zero runtime dependencies; installed license
checked), rather than a handwritten comment stripper or a permissive JSON5 parser.

IPC accepts only selected project/agent identity, never a provider/file/format/path.
Strict primary metadata and the existing synchronous target witness retain that
selection. The saved provider fallback uses bounded project-primary evidence and
refuses invalid sources; it never invokes permissive runtime configuration readers.
Navigation, destruction or target/provider drift withholds pending results. The
renderer withholds old selection/unmounted results and offers explicit retries.
No write IPC, edit control, grant change or remote/Annex route exists. The new read
remains legacy-unclassified by explicit review direction; its one baseline addition
records pending remote integration without claiming it is intrinsically host-only.

Tests use disposable files, inert metadata/provider state and synthetic UI/documents.
Existing Settings, descriptor-reader, IPC sync, source-pin, parity and telemetry suites
are included in the focused gate. Exact counts/head/typecheck/lint are recorded in the
PR. Packaged/live UI, Windows native ACL/policy acceptance and paired-host acceptance
remain deferred; no real user config or credentials were inspected during development.

Rebase follow-up: rebased onto main b112c840 after #4244 and the settings/parity reductions.
The reviewed service, IPC projector and scope component (including the mapped border
fix) remain byte-identical to 27a26814. Main's permission-rule import, Codex MCP editor and Settings
wiring are retained beside the scope component. LF-normalized source pins were
regenerated. The parity baseline retains all main reductions and contains exactly
one additional ID, agent:read-cli-config-scopes (390 total); ratchet checks are unchanged.
