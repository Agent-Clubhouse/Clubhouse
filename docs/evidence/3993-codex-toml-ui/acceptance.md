# Local Codex MCP values — IPC and renderer composition

Part of #4141. Part of #3993. Part of #4013. Builds on the merged planner/native writer foundation #4238.

The local Codex agent Settings page mounts a native TOML value editor for existing
MCP fields instead of the JSON editor. Non-Codex JSON behavior is unchanged. Labels
quote each native key component to distinguish quoted/dotted server and environment
names. Unknown fields and the whole native config are not exposed as editable text;
values containing comments are read-only. Missing/invalid/unsupported sources fail
explicitly; no JSON fallback, repair or file/server/field creation is attempted.

Read IPC requires a registered project and durable agent, the effective Codex
provider and fixed `.codex/config.toml` conventions, and the selected worktree.
It returns only a main-issued owner token and projected value rows. Stored env,
http_headers and env_http_headers values are replaced in main with an empty value
and a replaceOnly marker before IPC; their native source tokens remain only in the
main-owned editor. The renderer rejects unmasked private rows and shows an empty
replacement control. Untouched private fields never enter the patch. Explicitly
typed replacements are encoded as a TOML basic string; an intentionally cleared
replacement writes an empty string. Placeholder labels are never patch values.
Save IPC accepts that token plus value changes only: no caller destination, format,
raw config, range, provider or replacement filesystem path is accepted. Main retains
the original selection and revalidates project/agent/provider/worktree/source and
physical document identity across awaits and the native replacement fence. Saves
reserve the agent transition and refuse if it is running at the actual boundary;
reads remain available while running for the disabled/read-only UI. Navigation and
destruction retire owner tokens, pending reads and pending native saves. A different
window/frame cannot use the original token.

The section joins the existing dirty-page/save-bar/leave guard. It submits one save,
keeps a refused or uncertain draft visible, blocks replay until an explicit fresh
read/discard, and withholds late reads/outcomes after selection/unmount changes.
Saved means the native writer confirmed the original operation; a following read
can independently fail and is shown as unavailable. No runtime delivery/connectivity
claim or automatic retry is made. Cleanup warnings remain visible.

The existing JSON editor/writes and launch/chat preparation are unchanged. This is
a local-only slice; new IPC channels remain legacy-unclassified until reviewed remote
TOML parity is implemented, following the #4243 review yardstick. Their two explicit
baseline entries record that pending coverage without weakening the parity ratchet. AgentSettingsView and the new control receive normalized
source pins in the settings capability inventory. This slice is rebased onto main after #4204 landed, preserving both its
permission-rule integration and the native Codex section. The only source conflict
was the import list; the normalized AgentSettingsView source pin was refreshed.

Tests compose disposable real registered project/agent/config files, the actual
native planner/writer and IPC handler, with inert provider/runtime and synthetic
physical documents; renderer/preload tests use bounded synthetic views. They cover
original-target saves, running/target/provider/worktree/document drift, late reads,
malformed/injected changes, owner isolation, single-submit/uncertain-result UX and
inert rendering. Exact-head counts/typecheck/lint are recorded in the PR. No real
user config, provider execution or paired device was used. Windows/packaged/live UI
acceptance and remote editing remain deferred. Native race/ACL/durability limits
remain those documented in the #4238 evidence file.

Review regression evidence: each of env/http_headers/env_http_headers has a native
IPC fixture with REVIEW_EXISTING_SECRET. The serialized DTO excludes it; unrelated
command edits preserve the exact secret token and surrounding bytes; explicit
replacements update only that value; fresh reads hide replacements again. Renderer
cases prove absence from DOM, untouched-secret patch omission, replace-only and empty
replacement behavior, and refusal of an unmasked DTO. The mapped border-surface-1
class is covered by the repository Tailwind theme scan and the source pin is updated.
