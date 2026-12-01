# Terminal prompt visibility (#3992)

The host tracks CLI input separately from hook cards. Claude Code, Codex CLI and Copilot CLI use provider-specific recognition over the parsed visible screen (up to 80 rows, 512 columns per row, 16 KiB total). The tracker exports only a kind and fixed copy. It does not retain screen text, paths, commands, authentication codes or credentials.

A true 110-second hook deadline returns the existing `ask` fallback and moves the terminal to `waiting_input`. Early withdrawal does not create a prompt. Screen matches also identify permission, folder trust, confirmation and login prompts. Unmatched output, typed input and elapsed time do not prove a prompt was answered: the conservative state persists until a new permission request, resumed tool execution or terminal cleanup. This can retain a Needs you row after a person finishes a startup/login prompt until the CLI executes a tool.

No approval answer handler, terminal input path, command allowlist or injected-message hold was added or changed. Approval cards still use their existing human-click answer path; CLI prompts still use the existing terminal entry point.

## Compatibility

Snapshot shape 2 and its negotiation remain unchanged, as in #4016. The detailed wire status retains `needs_permission`. Its optional `terminalPrompt` adds `{ state: 'waiting_input', kind, label }`. Updated desktop stores decode it to `waiting_input`; older clients can ignore the field and retain the existing Needs you signal and safe message. Existing `hook:event` and `agent:status` events carry the same projection. The host computes optional `remainingMs` for permission snapshots and events; the controller anchors the countdown to receipt time, independent of host/controller wall-clock skew. Older hosts retain the previous timestamp fallback.

Agent terminal mirrors now run even when Annex is off. Reconnect avoids replaying output into an already-current mirror, local resizes keep it fitted, and terminal cleanup disposes it. Shell mirrors keep their existing Annex lifecycle.

## Automated evidence

The focused validation command includes provider/kind fixtures, split writes and ANSI screen redraws, timeout and early withdrawal, local mirror resize/reconnect/exit, unchanged input delivery, snapshot/event fields, shape-2 admission with the optional field, clock skew in both directions, decoded remote durable/quick status, local stale-status retention and local/remote Needs you rendering and navigation. No paid provider CLI is started by these tests.

The fixtures are sanitized representative screen-text samples, not captured provider runtime evidence. Validation results and the exact implementation head are recorded in the PR.

## Deferred device acceptance

APR-P-02, HOST-02 (also described as APR-P-08 in the assignment), and APR-P-09 have implementation and automated coverage. Their live acceptance remains unverified; this change is **Part of #3992**.

On two paired desktops and a phone, record the desktop head SHAs, phone build and CLI versions, then perform each row for Claude Code, Codex CLI and Copilot CLI:

| Row | Steps | Expected |
| --- | --- | --- |
| Hook handoff | Leave a terminal hook permission unanswered for 110 seconds. | The card settles to `ask`; host, controller and phone retain Needs you with a terminal entry point and correct computer. No automatic approval. |
| CLI prompts | Present folder trust, login, permission and y/n prompts. Inspect locally and remotely. | Safe fixed labels, prompt kind in status data, no screen content in prompt metadata. Type through the existing terminal to continue. |
| Clock skew | Skew controller clock in each direction during a fresh hook card and reconnect midway. | Countdown uses the host's remaining duration; host deadline remains authoritative. |
| Link failure | Drop the link during a hook card, allow the host deadline to pass, reconnect. Also stop the host. | Reconnect receives the current prompt state; disconnected/offline hosts are labeled unavailable rather than presented as fresh idle status. |
| Stale/competing answer | A person answers a hook card from one existing eligible surface; another person tries a stale card. Repeat at the deadline. | Existing host answer rules decide at most once. No new terminal approval answer route exists. |
| Startup completion | Finish trust/login and resume a tool call; stop/restart the disposable agent. | Tool execution or process cleanup clears the retained wait. Fresh sessions do not inherit it. |

Phone UI behavior and real provider wording must be checked on those builds; this repository change does not establish that evidence.
