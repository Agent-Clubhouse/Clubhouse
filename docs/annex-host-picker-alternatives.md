# Native-picker alternatives on a selected host (HOST-15, #4005)

Features that open a native picker locally have a remote path through one review, single-submit
and GET-only recovery contract (`src/shared/remote-host-operation.ts`, engine
`src/main/services/annex-host-operations.ts`). Only a human click in a main-frame window of the
controlling desktop starts one. Every route uses mTLS, the original pairing and the original
transport lease, so a replaced pairing or link refuses the submit. Routes are `Cache-Control: no-store`.

1. Read the view. It carries a revision.
2. Review one change. The host validates it against current state and returns a single-use admission.
3. Submit the admission once. The host answers `202` with a receipt.
4. A lost reply is recovered only with `GET .../operations/:id`. A submit is never repeated.

A receipt has `applied: true`, `false` (refused before any effect, with a code) or `null` (the host
cannot say). Codes are `agent_icon_*` or `folder_setting_*`; the controller never shows host text.

## Agent icon upload and removal

The reusable path for the agent settings page and the later setup editor (#3993). Mount
`AgentIconField` (`src/renderer/features/agents/RemoteAgentIcon.tsx`) or call the four port methods
(`window.clubhouse.annexClient.agentIconRead / agentIconReview / agentIconSubmit / agentIconOutcome`).
Contract: `src/shared/remote-agent-icon.ts`.

| Step | Route |
|---|---|
| read | `GET /api/v1/projects/:id/agents/:id/icon` |
| review | `POST /api/v1/projects/:id/agents/:id/icon/reviews` with `{revision, action: 'set', image}` or `{revision, action: 'remove'}` |
| submit | `POST /api/v1/agent-icon/operations` |
| status | `GET /api/v1/agent-icon/operations/:id` |

The controller chooses a file and crops it with the same dialog as local. Only the cropped PNG data URL
is sent, bounded by the local limit (`ICON_DATA_URL_MAX_LENGTH`, 5 MiB of data URL) and 4096 pixels a
side. The host checks the bytes (PNG signature, header size), applies them with the local
`saveAgentIcon` / `removeAgentIcon`, and refreshes snapshots. As in the local card, an awake agent is
locked. The controller verifies the admission describes the bytes it sent (size and SHA-256).

## Folder settings

Contract: `src/shared/remote-folder-setting.ts`; panel `RemoteFolderSettings.tsx` in About settings.

| Step | Route |
|---|---|
| read | `GET /api/v1/folder-settings` |
| review | `POST /api/v1/folder-settings/reviews` with `{target, revision, expected, value}` |
| submit | `POST /api/v1/folder-settings/operations` |
| status | `GET /api/v1/folder-settings/operations/:id` |

Targets are the Goobers instance root and plugin settings declared `type: 'directory'` (app scope, and a
registered project's scope for project or dual plugins). The person types a path on the host. The host
requires a non-empty value to be absolute, free of control characters, existing, a directory and
readable by the app. An empty value clears the setting, as editing the local field does. Like local, a
folder that is not a Goobers instance root is saved and the row shows the host's check result.
Goobers uses the service's settings path (store, telemetry, change reaction). Plugin values are written to
the same plugin storage key the settings page writes, and open windows are told through
`plugin:setting-synced`, which updates only a settings entry the window already holds.

## Not covered

Choosing a folder by browsing the host's filesystem; emoji and name edits; the project icon (landed with
project management in #4037). Windows publication, real paired-device runtime proof and phone UI are not
claimed.
