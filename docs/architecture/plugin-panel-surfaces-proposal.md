# Panel Surface Plugin API proposal

Status: proposed for agreement under #6001 and #5994; no vNext SDK implementation is authorized by this document. The legacy navigation adapter can ship independently. Maintainer and Plugin API review must agree the contract below before implementation, with version negotiation reviewed under #2757 and isolation reviewed under #4939.

## Contribution and placement

Propose `contributes.panelSurfaces: [{ id, label, icon, preferredShortcutSlot?, order?, header?, targets? }]`. IDs are plugin-local and host-qualified as `plugin:<pluginId>:<surfaceId>`. Labels are required, icons use the existing sanitized SVG contract. Slots are preferences, never a reservation: core slots 1–5 remain fixed; conflicting plugin preferences resolve by order, plugin ID, then surface ID. Only unclaimed supported slots receive shortcuts, and the host exposes the resolved binding. Plugin surfaces sort by order (default 0), plugin ID, surface ID below one host-owned divider. Plugins cannot insert dividers among core surfaces or replace core shortcuts.

The host owns rail buttons, tooltip, accessible label, pressed state, keyboard navigation, panel resize, expand, close and Follow. A surface supplies content, rather than an independent window layout. Full project/app views remain left-nav contributions. Builtins use the same public contribution and lifecycle as community features (#5468), without privileged placement based on name.

## Context and lifecycle

`context.agentPanel` is an immutable capability bound by the host to `(hostId, projectId, agentId)` and a worktree descriptor including a revision. Routing aliases are not host identity. Worktree access still uses existing filesystem grants; receiving the descriptor grants no new file access. All state operations are namespaced by plugin and surface within that tuple. JSON state is bounded, versioned by the plugin and persisted by the host; transient subscriptions and request handles are never persisted.

Switching agent, host, project or worktree revision aborts outstanding requests, disposes subscriptions and unmounts the renderer before creating a new bound context. Late replies carry an epoch and are discarded. Returning to the same tuple restores persisted state, never live handles. Disable, unload and agent removal tear down renderers; unavailable selections fall back to Files without deleting plugin data. Legacy adapters preserve existing SDK state semantics; per-agent selection does not promise retroactive per-agent isolation of legacy plugin internals.

## Activity and header

`context.agentPanel.setDot(boolean)` and `setBadge({ text, accessibleLabel } | null)` update host-owned indicators for this surface only. Badges are bounded plain text with a required spoken label; calls are rate limited. Neither API opens a panel, changes selection nor moves focus. Acknowledging activity clears the dot by explicit plugin action; the host may clear its own unread marker when selected. Follow off queues requested content in the background with a dot, preserving the person's surface, inner tab, selection and focus.

An optional header slot accepts a constrained declarative list of buttons, toggles and selects with stable IDs, labels and event messages. Trusted React renderers may provide an equivalent bounded React slot, with an error boundary and the same host layout limits. No portals, arbitrary window controls or replacement of Follow/Close. Isolated plugins use declarative descriptors, never serialized React or executable callbacks.

## Agent targets

`targets` declares stable target IDs and bounded JSON schemas. `pane_state` and `pane_open` expose only enabled targets belonging to the calling agent's own bound panel. The host derives the tuple from authenticated invocation identity; a plugin or tool payload cannot supply another agent/host. Unknown targets, stale contexts and mismatched owners fail closed. No cross-agent listing or opening is supported. Follow on selects the target and surface; Follow off prepares it in the background and marks activity, even if the panel is closed. Neither path transfers browser control or bypasses browser grants.

## Versions, isolation and migration

Under #2757, allocate the next negotiated `apiVersion` only after agreement; do not silently add required methods to old versions. Capability discovery advertises panel surfaces and header/target support independently. Older hosts reject unsupported required versions with a clear compatibility message. Existing supported SDK versions remain supported, unchanged.

Retain automatic mapping of legacy `sidebar-content` tabs into rail surfaces and legacy `full` tabs into left-nav views, including original MainPanel and SidebarPanel hosts, API providers, activation and error handling. Project context wins for enabled dual-scope tabs; otherwise use enabled app context. Classic navigation remains unchanged until the #5994 cutover. Native Files, Changes, Terminal and Browser and core Canvas/Group Projects do not receive duplicate legacy entries. Current shipped tabs are Files, Git, Terminal, Browser and Canvas; Goobers is an app rail item, Group Project and Sticky Note supply widgets without tabs. Additional legacy tabs require no manifest edits.

For #4939, the same contract uses validated request/response messages across the worker/iframe boundary, scoped handles, epoch cancellation and explicit disposal. No host stores, DOM access or Node capabilities cross that boundary. Header messages and `pane_open` schemas use the same validation for builtins and isolated plugins. This proposal adds no Managed Plugins behavior, asset installation, agent configuration injection, or #6004 API.

## Agreement and proof required

Review must settle state size/rate limits, shortcut allocation, header descriptor schema and negotiated version before SDK code begins. Acceptance requires unchanged legacy SDK fixtures, per-agent/host/worktree teardown tests, stale-reply rejection, Follow-off focus tests, isolated bridge validation and builtin parity. Paired-host and runtime acceptance remain explicit gates; this written proposal does not claim agreement or execution evidence.
