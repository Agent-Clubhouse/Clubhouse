# Annex parity #4013 remaining-work ledger

Audited local `origin/main` **25dbd06c9f5fb459f19fcd7448905744873204b0**. Read-only git/gh audit; no fetch, tests, branch, PR, code or issue changes. GitHub issue/PR JSON snapshots are adjacent to this ledger. The remote ref can advance after this snapshot.

DONE means static implementation only; no device/runtime acceptance is asserted. IN OPEN PR means proposed coverage, not merged completion; partial coverage is explicitly described. REMAINING means an evidenced uncovered part. UNSURE means no sufficient exact-source proof; it must not be treated as done. Issues without official gap IDs use labelled acceptance/scope rows. PR search results were inspected and unrelated dependency-bump #1584 excluded. No open PR was found for #3990 in the supplied list.


## #3986 — [MEDIUM] Remote approvals: a paired computer's deletion-batch approval shows only as 'Waiting on <computer>' and can't be answered where the user is

Merged search results: [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989).

| Gap ID | Status | Evidence |

|---|---|---|

| AC1-2/5 | UNSURE | [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) adds structured desktop review and digest validation; `src/renderer/features/dispatcher/RemoteApprovals.tsx:187` (`{item.request.deleteReview && <DeleteAgentsReview review={item.request.deleteReview} />}`); ordinary eligibility/lead routing still limited by #3990; phone implementation is explicitly handed off, and docs/current full criteria not established. |

| AC3 | UNSURE | IDs-only diagnostics acceptance not independently traced. |

| AC4 | DONE | [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989); `src/main/services/agent-config.ts:3847` (`return { ok: true, message: agent?.worktreePath ? 'Deleted the agent and its worktree' : 'Deleted the agent', ...(branch && { branch }) };`) |


## #3990 — [HIGH] Allow every paired desktop to see and answer all Clubhouse approval classes

Merged search results: none.

| Gap ID | Status | Evidence |

|---|---|---|

| APR-G-01 | REMAINING | `src/renderer/features/dispatcher/leadStore.ts:136` (`const all = state?.role === 'lead'  /  /  state?.role === 'peer' && state.lead === null;`); lead restriction remains for ordinary grants. Original issue pointer (historical, not current proof): `src/renderer/features/dispatcher/leadStore.ts:136`. |

| APR-G-02 | IN OPEN PR | [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) covers desktop helper start/dispose human controls; full paired/phone acceptance remains. Original issue pointer (historical, not current proof): `src/renderer/chrome/sidebar/treeModel.ts:111`. |

| APR-G-04 | UNSURE | No merged PR search match for #3990. [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) covers reviewed deletion/create only; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) helper UI is partial. Original issue evidence retained below; requires exact current routing/phone review before claiming complete or assigning a duplicate fix. Original issue pointer (historical, not current proof): `src/renderer/chrome/ChromeSidebar.tsx:613`. |

| APR-G-05 | UNSURE | No merged PR search match for #3990. [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) covers reviewed deletion/create only; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) helper UI is partial. Original issue evidence retained below; requires exact current routing/phone review before claiming complete or assigning a duplicate fix. Original issue pointer (historical, not current proof): `src/renderer/features/dispatcher/RemoteApprovals.tsx:54`. |

| APR-G-06 | UNSURE | No merged PR search match for #3990. [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) covers reviewed deletion/create only; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) helper UI is partial. Original issue evidence retained below; requires exact current routing/phone review before claiming complete or assigning a duplicate fix. Original issue pointer (historical, not current proof): `src/main/services/group-project-remote-create.ts:318`. |

| APR-G-07 | REMAINING | `src/main/services/group-project-remote-grants.ts:5` (`* project. Ask first can't be asked here (no person sees a remote write on the`); origin ask-first pipeline still missing. Original issue pointer (historical, not current proof): `src/main/services/group-project-remote-grants.ts:15`. |

| APR-G-08 | UNSURE | No merged PR search match for #3990. [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) covers reviewed deletion/create only; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) helper UI is partial. Original issue evidence retained below; requires exact current routing/phone review before claiming complete or assigning a duplicate fix. Original issue pointer (historical, not current proof): `src/main/services/dispatcher-lead-approvals.ts:40`. |

| APR-G-09 | UNSURE | No merged PR search match for #3990. [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) covers reviewed deletion/create only; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) helper UI is partial. Original issue evidence retained below; requires exact current routing/phone review before claiming complete or assigning a duplicate fix. Original issue pointer (historical, not current proof): `src/main/services/mobile-grant-requests.ts:141`. |

| APR-G-10 | UNSURE | No merged PR search match for #3990. [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) covers reviewed deletion/create only; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) helper UI is partial. Original issue evidence retained below; requires exact current routing/phone review before claiming complete or assigning a duplicate fix. Original issue pointer (historical, not current proof): `src/renderer/features/dispatcher/RemoteApprovals.tsx:188`. |

| APR-G-11 | UNSURE | No merged PR search match for #3990. [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) covers reviewed deletion/create only; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) helper UI is partial. Original issue evidence retained below; requires exact current routing/phone review before claiming complete or assigning a duplicate fix. Original issue pointer (historical, not current proof): `src/main/services/mobile-grant-requests.ts:107`. |

| APR-G-12 | UNSURE | No merged PR search match for #3990. [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) covers reviewed deletion/create only; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) helper UI is partial. Original issue evidence retained below; requires exact current routing/phone review before claiming complete or assigning a duplicate fix. Original issue pointer (historical, not current proof): `src/shared/approval-routing.ts:39`. |

| PHONE-17 | UNSURE | No merged PR search match for #3990. [#3989](https://github.com/Agent-Clubhouse/Clubhouse/pull/3989) covers reviewed deletion/create only; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) helper UI is partial. Original issue evidence retained below; requires exact current routing/phone review before claiming complete or assigning a duplicate fix. Original issue pointer (historical, not current proof): `src/main/services/mobile-helper-requests.ts:181`. |


## #3991 — [HIGH] Forward Browser evaluate approval through Annex with a finite lifecycle

Merged search results: [#1584](https://github.com/Agent-Clubhouse/Clubhouse/pull/1584).

| Gap ID | Status | Evidence |

|---|---|---|

| APR-G-03 | REMAINING | `src/main/services/clubhouse-mcp/tools/browser-tools.ts:411` (`const { response } = await dialog.showMessageBox(parentWindow, {`); native modal still used; merged search #1584 is unrelated. Original issue pointer (historical, not current proof): `src/main/services/clubhouse-mcp/tools/browser-tools.ts:411`. |


## #3992 — [HIGH] Keep terminal approval and CLI-input status visible remotely

Merged search results: [#4035](https://github.com/Agent-Clubhouse/Clubhouse/pull/4035).

| Gap ID | Status | Evidence |

|---|---|---|

| APR-P-02 | DONE | [#4035](https://github.com/Agent-Clubhouse/Clubhouse/pull/4035); `src/main/services/annex-server.ts:456` (`if (terminalPrompt) return { ...terminalPrompt, state: 'needs_permission' };`). Device/real CLI acceptance pending. Original issue pointer (historical, not current proof): `src/main/services/annex-permission-queue.ts:39`, `src/main/services/annex-server.ts:408`. |

| HOST-02 | DONE | [#4035](https://github.com/Agent-Clubhouse/Clubhouse/pull/4035); `src/main/services/agent-runtime/pty-runtime.ts:73` (`return this.isRunning() ? (terminalPromptState.get(this.agentId) ? 'waiting_input' : 'idle') : 'sleeping';`). Device/real CLI acceptance pending. Original issue pointer (historical, not current proof): `src/main/services/agent-runtime/pty-runtime.ts:70`. |

| APR-P-09 | DONE | [#4035](https://github.com/Agent-Clubhouse/Clubhouse/pull/4035); `src/renderer/stores/annexClientStore.ts:68` (`? Date.now() + p.remainingMs - timeoutMs`). Device/real CLI acceptance pending. Original issue pointer (historical, not current proof): `src/renderer/stores/annexClientStore.ts:61-71`. |


## #3993 — [HIGH] Give controller desktops the full phone command and agent configuration surface

Merged search results: [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015), [#4016](https://github.com/Agent-Clubhouse/Clubhouse/pull/4016).

| Gap ID | Status | Evidence |

|---|---|---|

| REST-03 | IN OPEN PR | [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) explicitly covers this row. DESK-03 already has a safe unavailable guard from [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015), not full editing. Original issue pointer (historical, not current proof): `src/main/services/annex-client.ts:2861`. |

| DESK-02 | IN OPEN PR | [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) explicitly covers this row. DESK-03 already has a safe unavailable guard from [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015), not full editing. Original issue pointer (historical, not current proof): `src/renderer/features/agents/details/RemoteSettingsCard.tsx:106`. |

| DESK-03 | IN OPEN PR | [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) explicitly covers this row. DESK-03 already has a safe unavailable guard from [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015), not full editing. Original issue pointer (historical, not current proof): `src/renderer/features/agents/AgentSettingsView.tsx:173`, `446-455`. |

| DESK-04 | IN OPEN PR | [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) explicitly covers this row. DESK-03 already has a safe unavailable guard from [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015), not full editing. Original issue pointer (historical, not current proof): `src/renderer/chrome/startPage.ts:48-62`. |

| ACT-11 | REMAINING | Restart Dispatcher lacks a real host command; setup/clear/model controls in #4040; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) Original issue pointer (historical, not current proof): `src/renderer/features/agents/useAgentRowActions.tsx:312-358`. |

| PHONE-16 | REMAINING | instructions/skills/MCP/rules/sandbox/image writes and phone UI deferred by #4040; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) Original issue pointer (historical, not current proof): `docs/mobile-control-v1.md:1054`. |

| REST-12 | UNSURE | [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) reports current main already permits these reads and adds tests, but no independent complete four-route proof was established in this audit. Do not schedule a duplicate implementation before confirming. Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:4394-4398`. |

| REST-19 | UNSURE | exact seven routes/message inventory and Go consumers not identified by #4040; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:5138-5221`; `src/main/services/annex-client.ts:3154` (route/caller inventory). |

| PHONE-04 | REMAINING | phone lead selection deferred to Go owner by #4040; [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040) Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:1430-1434`. |


## #3994 — [HIGH] Report remote lifecycle failures and preserve drafts until success

Merged search results: [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015).

| Gap ID | Status | Evidence |

|---|---|---|

| DESK-01 | DONE | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015); `src/main/services/annex-client.ts:3309` (`if (receipt?.status !== 'completed') throw new Error(receipt?.error?.message  /  /  receipt?.error?.code  /  /  'The host did not confirm this actio`). PR scope reports this row implemented; runtime acceptance pending. Original issue pointer (historical, not current proof): `src/renderer/stores/annexClientStore.ts:605-683`, `801-1106`. |

| DESK-12 | DONE | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015); `src/renderer/features/popout/PopoutAgentView.tsx:20` (`const agent = agentId && isRemoteAgentId(agentId) ? remoteAgent : localAgent;`). PR scope reports this row implemented; runtime acceptance pending. Original issue pointer (historical, not current proof): `src/renderer/features/popout/PopoutAgentView.tsx:29-35`. |

| DESK-18 | DONE | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015); `src/renderer/features/agents/useAgentRowActions.tsx:157` (`type: 'quick.dismiss', projectId: project.agentId, agentId: remoteParts.agentId,`). Runtime acceptance pending. Original issue pointer (historical, not current proof): `src/renderer/features/agents/useAgentRowActions.tsx:149-151`. |

| DESK-19 | DONE | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015); `src/renderer/features/agents/chat/AgentView.tsx:27` (`const agent = isRemoteAgentId(agentId) ? remoteAgent : localAgent;`). PR scope reports this row implemented; runtime acceptance pending. Original issue pointer (historical, not current proof): `src/renderer/features/agents/chat/AgentView.tsx:23-27`. |

| DESK-20 | DONE | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015); `src/renderer/features/agents/pane/AgentPaneToolbar.tsx:239` (`{computerName && <span className="truncate" title={computerName} data-testid="pane-computer">On {computerName}</span>}`). Delete dialog/permission labeling also in PR scope; runtime acceptance pending. Original issue pointer (historical, not current proof): `src/renderer/features/agents/pane/AgentPaneToolbar.tsx:259-272`. |

| DESK-21 | REMAINING | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015) implements reorder/terminal/feedback but explicitly defers managed Restart and general file drop; `src/renderer/features/agents/useAgentRowActions.tsx`, `src/renderer/chrome/sidebar/ProjectTree.tsx` remain integration points. Original issue pointer (historical, not current proof): `src/renderer/chrome/sidebar/ProjectTree.tsx:436-454`. |

| REST-17 | DONE | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015); `src/main/services/remote-shell-commands.ts:8` (`export function retireRemoteShellRequests(satelliteId: string): void {`). PR scope reports this row implemented; runtime acceptance pending. Original issue pointer (historical, not current proof): `src/main/ipc/annex-client-handlers.ts:265-273`. |


## #3995 — [HIGH] Deliver attention and failure notifications to connected remote users

Merged search results: none.

| Gap ID | Status | Evidence |

|---|---|---|

| HOST-01 | UNSURE | No merged implementation demonstrated; no supplied open PR covers this row. Current completion requires targeted source/phone verification. Original issue pointer (historical, not current proof): `src/main/services/clubhouse-mcp/tools/notify-tools.ts:73`. |

| APR-P-07 | UNSURE | No merged implementation demonstrated; no supplied open PR covers this row. Current completion requires targeted source/phone verification. Original issue pointer (historical, not current proof): `src/renderer/stores/annexClientStore.ts:857-862`. |

| HOST-10 | UNSURE | No merged implementation demonstrated; no supplied open PR covers this row. Current completion requires targeted source/phone verification. Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:6065`. |


## #3996 — [HIGH] Include locally started quick agents in the Annex catalog

Merged search results: [#4031](https://github.com/Agent-Clubhouse/Clubhouse/pull/4031).

| Gap ID | Status | Evidence |

|---|---|---|

| PHONE-01 | DONE | [#4031](https://github.com/Agent-Clubhouse/Clubhouse/pull/4031); `src/main/services/annex-server.ts:634` (`function reconcileLocalQuickAgents(projects: Awaited<ReturnType<typeof projectStore.list>>): void {`); `src/main/services/annex-server.ts:1417` (`reconcileLocalQuickAgents(sources.localQuickProjects.filter((local) => projects.some((project) => project.id === local.id && project.path ==`). Runtime acceptance pending. Original issue pointer (historical, not current proof): `src/main/ipc/agent-handlers.ts:594`, `src/main/services/annex-server.ts:636-649`. |


## #3997 — [HIGH] Handle sleeping remote recipients and tool permissions like local connections

Merged search results: [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015).

| Gap ID | Status | Evidence |

|---|---|---|

| MCP-01 | REMAINING | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015) changes truthful queue wording only, not wake/delivery authority. `src/main/services/clubhouse-mcp/tool-registry.ts:1036` (`return refuse('tool_denied', remoteMachineOf(binding.targetId) ? 'Only the Dispatcher can wake an agent on another computer.' : WAKE_OFF_MES`) Original issue pointer (historical, not current proof): `src/main/services/annex-agent-calls.ts:322-330`. |

| MCP-04 | REMAINING | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015) changes truthful queue wording only, not wake/delivery authority. `src/main/services/clubhouse-mcp/tool-registry.ts:1036` (`return refuse('tool_denied', remoteMachineOf(binding.targetId) ? 'Only the Dispatcher can wake an agent on another computer.' : WAKE_OFF_MES`) Original issue pointer (historical, not current proof): `src/main/services/annex-agent-calls.ts:752`. |

| MCP-05 | REMAINING | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015) changes truthful queue wording only, not wake/delivery authority. `src/main/services/clubhouse-mcp/tool-registry.ts:1036` (`return refuse('tool_denied', remoteMachineOf(binding.targetId) ? 'Only the Dispatcher can wake an agent on another computer.' : WAKE_OFF_MES`) Original issue pointer (historical, not current proof): `src/main/services/clubhouse-mcp/tool-registry.ts:489`. |

| MCP-11 | REMAINING | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015) changes truthful queue wording only, not wake/delivery authority. `src/main/services/clubhouse-mcp/tool-registry.ts:1036` (`return refuse('tool_denied', remoteMachineOf(binding.targetId) ? 'Only the Dispatcher can wake an agent on another computer.' : WAKE_OFF_MES`) Original issue pointer (historical, not current proof): `src/main/services/clubhouse-mcp/agent-addresses.ts:77`. |

| MCP-12 | REMAINING | [#4015](https://github.com/Agent-Clubhouse/Clubhouse/pull/4015) changes truthful queue wording only, not wake/delivery authority. `src/main/services/clubhouse-mcp/tool-registry.ts:1036` (`return refuse('tool_denied', remoteMachineOf(binding.targetId) ? 'Only the Dispatcher can wake an agent on another computer.' : WAKE_OFF_MES`) Original issue pointer (historical, not current proof): `src/main/services/clubhouse-mcp/agent-addresses.ts:27`. |


## #3998 — [HIGH] Explain provider sign-out and offer the remote recovery flow

Merged search results: none.

| Gap ID | Status | Evidence |

|---|---|---|

| HOST-03 | IN OPEN PR | [#4033](https://github.com/Agent-Clubhouse/Clubhouse/pull/4033); Desktop recovery status/selected terminal implemented in proposed change; phone UI and real login proof outstanding. Original issue pointer (historical, not current proof): `src/main/services/agent-runtime/chat-spawn.ts:587`. |


## #3999 — [MEDIUM] Manage remote connections, group projects and handoffs by hand

Merged search results: [#1584](https://github.com/Agent-Clubhouse/Clubhouse/pull/1584).

| Gap ID | Status | Evidence |

|---|---|---|

| ACT-07 | UNSURE | No merged implementation demonstrated; no supplied open PR covers this row. Current completion requires targeted source/phone verification. Original issue pointer (historical, not current proof): `src/main/ipc/project-handlers.ts:48-51`. |

| ACT-08 | UNSURE | No merged implementation demonstrated; no supplied open PR covers this row. Current completion requires targeted source/phone verification. Original issue pointer (historical, not current proof): `src/renderer/features/agents/details/RemoteConnectionsCard.tsx:56-70`. |

| ACT-10 | UNSURE | No merged implementation demonstrated; no supplied open PR covers this row. Current completion requires targeted source/phone verification. Original issue pointer (historical, not current proof): `src/main/services/group-project-host.ts:1361-1363`. |

| PHONE-14 | UNSURE | No merged implementation demonstrated; no supplied open PR covers this row. Current completion requires targeted source/phone verification. Original issue pointer (historical, not current proof): `src/shared/mobile-control.ts:8`. |

| MCP-07 | IN OPEN PR | [#4043](https://github.com/Agent-Clubhouse/Clubhouse/pull/4043); Retained refusal and explicit successor intents only. Original issue pointer (historical, not current proof): `src/main/services/dispatcher-federation-requests.ts:304-306`. |


## #4000 — [MEDIUM] Manage Actions and managed-agent/helper settings remotely

Merged search results: [#2004](https://github.com/Agent-Clubhouse/Clubhouse/pull/2004).

| Gap ID | Status | Evidence |

|---|---|---|

| ACT-09 | IN OPEN PR | [#4039](https://github.com/Agent-Clubhouse/Clubhouse/pull/4039); Actions management slice. Original issue pointer (historical, not current proof): `src/main/ipc/actions-handlers.ts:17-39`. |

| DESK-17 | REMAINING | [#4039](https://github.com/Agent-Clubhouse/Clubhouse/pull/4039) covers Actions only; managed-agent/helper settings explicitly excluded. `src/renderer/features/actions/ActionsSettingsView.tsx:174` (`{remoteActions.length > 0 && <section className="mt-5" aria-label="Actions on other computers"><h2 className="text-sm font-medium text-ctp-t`) Original issue pointer (historical, not current proof): `src/renderer/features/actions/ActionsSettingsView.tsx:174-178`. |


## #4001 — [MEDIUM] Expose full agent-worktree git operations remotely

Merged search results: [#4026](https://github.com/Agent-Clubhouse/Clubhouse/pull/4026).

| Gap ID | Status | Evidence |

|---|---|---|

| REST-04 | DONE | [#4026](https://github.com/Agent-Clubhouse/Clubhouse/pull/4026); `src/main/services/annex-git-target.ts:27` (`if (cwd !== selection.expectedWorktreePath) throw new GitTargetError(409, 'git_target_changed');`); `src/main/services/annex-server.ts:3666` (`case 'push': result = await gitService.push(cwd, beforeEffect); break;`). Desktop selected-worktree operations implemented; runtime acceptance pending. Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:3411-3439`. |

| DESK-10 | DONE | [#4026](https://github.com/Agent-Clubhouse/Clubhouse/pull/4026); `src/renderer/plugins/builtin/git/manifest.ts:13` (`permissions: ['git', 'files', 'commands', 'notifications', 'storage', 'canvas', 'projects', 'annex'],`). Remote Git/Changes targeting is the explicit merged PR scope; full conflict resolution remains deferred outside this original row. Original issue pointer (historical, not current proof): `src/renderer/plugins/builtin/git/manifest.ts:13`. |

| PHONE-09 | REMAINING | [#4026](https://github.com/Agent-Clubhouse/Clubhouse/pull/4026) explicitly defers phone UI adoption; server targeting alone does not change phone counts-only UI. Original issue pointer (historical, not current proof): `src/main/services/mobile-agents.ts:375`. |


## #4002 — [MEDIUM] Edit and manage remote project files with local feature parity

Merged search results: none.

| Gap ID | Status | Evidence |

|---|---|---|

| REST-05 | IN OPEN PR | [#4023](https://github.com/Agent-Clubhouse/Clubhouse/pull/4023) / [#4027](https://github.com/Agent-Clubhouse/Clubhouse/pull/4027); Desktop files/worktrees/paging and bounded macOS staged saves; phone UI, watch/external editor, Linux/Windows large saves remain uncovered. Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:3294-3330`. |


## #4003 — [MEDIUM] Remove remote-only delete and quick-start restrictions

Merged search results: [#1584](https://github.com/Agent-Clubhouse/Clubhouse/pull/1584).

| Gap ID | Status | Evidence |

|---|---|---|

| ACT-12 | REMAINING | `src/shared/mobile-control.ts:8` (`export const MOBILE_COMMAND_TYPES = ['chat.send', 'chat.interrupt', 'chat.permission', 'chat.question', 'chat.queue.remove', 'agent.start', `); durable deletion is absent from the exhaustive mobile command list. Original issue pointer (historical, not current proof): `src/shared/mobile-control.ts:8`. |

| ACT-17 | REMAINING | `src/main/services/annex-server.ts:3862` (`if (mode === 'save-patch') { sendJson(ctx.res, 400, { error: 'save_patch_needs_file' }); return; }`); explicit remote refusal remains. Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:3622-3623`. |

| PHONE-11 | REMAINING | `src/main/services/annex-server.ts:5122` (`await spawnAgent({ agentId: id, projectPath: project.path, cwd: project.path, kind: 'quick', name,`); phone quick spawn still fixes cwd to project root. Approval-policy half not independently established. Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:4844-4856`. |


## #4004 — [MEDIUM] Keep Annex requests and command receipts truthful across timeouts

Merged search results: [#4024](https://github.com/Agent-Clubhouse/Clubhouse/pull/4024), [#4026](https://github.com/Agent-Clubhouse/Clubhouse/pull/4026), [#1584](https://github.com/Agent-Clubhouse/Clubhouse/pull/1584).

| Gap ID | Status | Evidence |

|---|---|---|

| REST-13 | DONE (source) | Implemented via [#4024](https://github.com/Agent-Clubhouse/Clubhouse/pull/4024) (bde17e6f1). Mini source trace on main b29193354, 2026-12-01: no residual cited sites. Static current source plus historical tests only; no exact-head suite, paired-device or E2E run. Runtime acceptance deferred. |

| REST-18 | DONE (source) | Implemented via [#4024](https://github.com/Agent-Clubhouse/Clubhouse/pull/4024) (bde17e6f1). Mini source trace on main b29193354, 2026-12-01: no residual cited sites. Static current source plus historical tests only; no exact-head suite, paired-device or E2E run. Runtime acceptance deferred. |

| REST-20 | REMAINING | [#4024](https://github.com/Agent-Clubhouse/Clubhouse/pull/4024) explicitly defers git/delete timeout integration; [#4026](https://github.com/Agent-Clubhouse/Clubhouse/pull/4026) also explicitly leaves #4004 receipt integration outstanding. Original issue pointer (historical, not current proof): `src/main/services/annex-client.ts:2839`. |

| PHONE-20 | DONE | [#4024](https://github.com/Agent-Clubhouse/Clubhouse/pull/4024) reports this row covered; `src/main/services/mobile-control.ts:221` (`const timer = setTimeout(() => resolve(pending), MOBILE_COMMAND_WAIT_MS);`) Original issue pointer (historical, not current proof): `src/main/services/mobile-control.ts:179-198`. |

| MCP-08 | DONE (source) | Implemented via [#4024](https://github.com/Agent-Clubhouse/Clubhouse/pull/4024) (bde17e6f1). Mini source trace on main b29193354, 2026-12-01: no residual cited sites. Static current source plus historical tests only; no exact-head suite, paired-device or E2E run. Runtime acceptance deferred. |


## #4005 — [MEDIUM] Expose remote app settings, restart and native-picker alternatives

Merged search results: none.

| Gap ID | Status | Evidence |

|---|---|---|

| ACT-15 | REMAINING | [#4032](https://github.com/Agent-Clubhouse/Clubhouse/pull/4032) explicitly lists this row outstanding; ACT-16/PHONE-13 receive one rich-content switch only. HOST-15 typed-project slice in [#4037](https://github.com/Agent-Clubhouse/Clubhouse/pull/4037). Original issue pointer (historical, not current proof): `src/main/ipc/annex-handlers.ts:182-260`. |

| ACT-16 | REMAINING | [#4032](https://github.com/Agent-Clubhouse/Clubhouse/pull/4032) explicitly lists this row outstanding; ACT-16/PHONE-13 receive one rich-content switch only. HOST-15 typed-project slice in [#4037](https://github.com/Agent-Clubhouse/Clubhouse/pull/4037). Original issue pointer (historical, not current proof): `src/main/ipc/app-handlers.ts:483-515`. |

| PHONE-13 | REMAINING | [#4032](https://github.com/Agent-Clubhouse/Clubhouse/pull/4032) explicitly lists this row outstanding; ACT-16/PHONE-13 receive one rich-content switch only. HOST-15 typed-project slice in [#4037](https://github.com/Agent-Clubhouse/Clubhouse/pull/4037). Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:4248`. |

| HOST-08 | REMAINING | [#4032](https://github.com/Agent-Clubhouse/Clubhouse/pull/4032) explicitly lists this row outstanding; ACT-16/PHONE-13 receive one rich-content switch only. HOST-15 typed-project slice in [#4037](https://github.com/Agent-Clubhouse/Clubhouse/pull/4037). Original issue pointer (historical, not current proof): `src/main/ipc/app-handlers.ts:483`. |

| HOST-09 | REMAINING | [#4032](https://github.com/Agent-Clubhouse/Clubhouse/pull/4032) explicitly lists this row outstanding; ACT-16/PHONE-13 receive one rich-content switch only. HOST-15 typed-project slice in [#4037](https://github.com/Agent-Clubhouse/Clubhouse/pull/4037). Original issue pointer (historical, not current proof): `src/main/services/safe-mode.ts:64`. |

| HOST-15 | REMAINING | [#4032](https://github.com/Agent-Clubhouse/Clubhouse/pull/4032) explicitly lists this row outstanding; ACT-16/PHONE-13 receive one rich-content switch only. HOST-15 typed-project slice in [#4037](https://github.com/Agent-Clubhouse/Clubhouse/pull/4037). Original issue pointer (historical, not current proof): `src/main/ipc/project-handlers.ts:87`. |

| MCP-09 | REMAINING | [#4032](https://github.com/Agent-Clubhouse/Clubhouse/pull/4032) explicitly lists this row outstanding; ACT-16/PHONE-13 receive one rich-content switch only. HOST-15 typed-project slice in [#4037](https://github.com/Agent-Clubhouse/Clubhouse/pull/4037). Original issue pointer (historical, not current proof): `src/main/services/clubhouse-mcp/tools/app-update-tools.ts:7`. |

| MCP-14 | REMAINING | [#4032](https://github.com/Agent-Clubhouse/Clubhouse/pull/4032) explicitly lists this row outstanding; ACT-16/PHONE-13 receive one rich-content switch only. HOST-15 typed-project slice in [#4037](https://github.com/Agent-Clubhouse/Clubhouse/pull/4037). Original issue pointer (historical, not current proof): `src/main/ipc/annex-handlers.ts:138-142`. |


## #4006 — [HIGH] Keep remotely requested Linux updates responsive and recoverable

Merged search results: none.

| Gap ID | Status | Evidence |

|---|---|---|

| HOST-05 | IN OPEN PR | [#4042](https://github.com/Agent-Clubhouse/Clubhouse/pull/4042); Async Linux installation/recovery; real OS gates and runtime proof remain. Original issue pointer (historical, not current proof): `src/main/services/auto-update-service.ts:1059`. |

| ACT-13 | REMAINING | [#4042](https://github.com/Agent-Clubhouse/Clubhouse/pull/4042) supplies app-owned producer identity but explicitly depends on #3990 app-owned placement/listing/answer routing; complete workflow is not in this PR. Original issue pointer (historical, not current proof): `src/main/services/app-update-request.ts:128-131`. |


## #4007 — [LOW] Support remote pairing recovery and phone self-unpair

Merged search results: [#1584](https://github.com/Agent-Clubhouse/Clubhouse/pull/1584).

| Gap ID | Status | Evidence |

|---|---|---|

| HOST-13 | UNSURE | No merged implementation demonstrated; no supplied open PR covers this row. Current completion requires targeted source/phone verification. Original issue pointer (historical, not current proof): `src/renderer/features/settings/AnnexPairingQr.tsx:41`. |

| REST-15 | UNSURE | No merged implementation demonstrated; no supplied open PR covers this row. Current completion requires targeted source/phone verification. Original issue pointer (historical, not current proof): `src/main/services/annex-server.ts:4329-4338`. |

| PHONE-21 | REMAINING | `src/renderer/features/settings/AnnexPairingQr.tsx:45` (`Scan with Clubhouse Go, or with the iPhone Camera. The code includes the one-time code and changes with it.`); QR instructions provide no install destination/recovery path in this component. Original issue pointer (historical, not current proof): `src/renderer/features/settings/AnnexPairingQr.tsx:41-45`. |


## #4008 — [LOW] Manage plugin installation, updates and warnings remotely

Merged search results: [#1584](https://github.com/Agent-Clubhouse/Clubhouse/pull/1584).

| Gap ID | Status | Evidence |

|---|---|---|

| HOST-16 | IN OPEN PR | [#4034](https://github.com/Agent-Clubhouse/Clubhouse/pull/4034); Desktop marketplace and REST slice; phone UI remains outside PR. Original issue pointer (historical, not current proof): `src/main/ipc/marketplace-handlers.ts:18-42`. |


## #4010 — [MEDIUM] Manage projects on another computer by hand: add by typed path, close, rename, settings

Merged search results: [#4014](https://github.com/Agent-Clubhouse/Clubhouse/pull/4014).

| Gap ID | Status | Evidence |

|---|---|---|

| ACT-06 | REMAINING | [#4037](https://github.com/Agent-Clubhouse/Clubhouse/pull/4037) covers typed add/close/display/CLI settings; explicitly defers reset, import progress/cancel, broader defaults and phone UI. [#4014](https://github.com/Agent-Clubhouse/Clubhouse/pull/4014) only adds tool paths. Aliases REST-08 / DESK-13 share this row. Original issue pointer (historical, not current proof): `src/shared/mobile-control.ts:8`, `src/renderer/chrome/sidebar/ProjectTree.tsx:452-453`. |


## #4011 — [MEDIUM] Let Dispatcher and agent tools act on another computer's agents and projects directly

Merged search results: [#4014](https://github.com/Agent-Clubhouse/Clubhouse/pull/4014).

| Gap ID | Status | Evidence |

|---|---|---|

| MCP-03 | REMAINING | [#4014](https://github.com/Agent-Clubhouse/Clubhouse/pull/4014) covers project add/close and close-preview only; other management and inventories remain. `src/main/services/clubhouse-mcp/tool-registry.ts:953` (`const peer = resolveRemoteDispatcher(args.machine);`) Original issue pointer (historical, not current proof): `src/main/services/clubhouse-mcp/tools/managed-tools.ts:155`. |

| MCP-13 | REMAINING | [#4014](https://github.com/Agent-Clubhouse/Clubhouse/pull/4014) covers project add/close and close-preview only; other management and inventories remain. `src/main/services/clubhouse-mcp/tool-registry.ts:953` (`const peer = resolveRemoteDispatcher(args.machine);`) Original issue pointer (historical, not current proof): `src/main/services/clubhouse-mcp/tools/helper-tools.ts:1409`. |


## #4012 — [MEDIUM] A one-version-apart pair of desktops loses the whole Annex surface: accept a version range and keep commands usable

Merged search results: [#4016](https://github.com/Agent-Clubhouse/Clubhouse/pull/4016), [#1584](https://github.com/Agent-Clubhouse/Clubhouse/pull/1584).

| Gap ID | Status | Evidence |

|---|---|---|

| REST-02 | REMAINING | [#4016](https://github.com/Agent-Clubhouse/Clubhouse/pull/4016) implements supported-range selection and socket retirement; `src/shared/annex-snapshot-protocol.ts:26` (`const selected = Math.min(local.max, range.max);`). PR explicitly leaves disjoint-pair remote update recovery open; desktop update control in [#4040](https://github.com/Agent-Clubhouse/Clubhouse/pull/4040). No future v3 encoder claimed. Original issue pointer (historical, not current proof): `src/main/services/annex-client.ts:1419-1422`. |


## #3961 — [MEDIUM] Annex awareness and debugging: show Annex state in the UX and through MCP, including each machine's Annex/app version

Merged search results: [#3962](https://github.com/Agent-Clubhouse/Clubhouse/pull/3962), [#3972](https://github.com/Agent-Clubhouse/Clubhouse/pull/3972), [#3777](https://github.com/Agent-Clubhouse/Clubhouse/pull/3777).

| Gap ID | Status | Evidence |

|---|---|---|

| Scope1-UX | REMAINING | [#3962](https://github.com/Agent-Clubhouse/Clubhouse/pull/3962) and [#3972](https://github.com/Agent-Clubhouse/Clubhouse/pull/3972) explicitly add no UI. Settings Annex status presentation remains. |

| Scope2-MCP | DONE | [#3962](https://github.com/Agent-Clubhouse/Clubhouse/pull/3962); `src/main/services/annex-status.ts:98` (`duplex: link.controlReady && link.negotiatedFeatures.includes('request') && link.negotiatedFeatures.includes('subscribe'),`); read-only tools in `src/main/services/clubhouse-mcp/tools/annex-status-tools.ts`. |

| Scope3-versioning | REMAINING | [#3972](https://github.com/Agent-Clubhouse/Clubhouse/pull/3972) desktop metadata exchange exists; `src/main/services/annex-status.ts:109` (`version: info ? { app: info.app ?? null, version: info.version ?? null, build: info.build ?? null, platform: info.platform ?? null, protocol`); Go phone metadata implementation explicitly excluded. |


## #2396 — [MEDIUM] Annex: answer remote chat permissions and questions from the controller

Merged search results: [#3430](https://github.com/Agent-Clubhouse/Clubhouse/pull/3430), [#3129](https://github.com/Agent-Clubhouse/Clubhouse/pull/3129), [#2199](https://github.com/Agent-Clubhouse/Clubhouse/pull/2199).

| Gap ID | Status | Evidence |

|---|---|---|

| Permissions/questions | DONE | [#3129](https://github.com/Agent-Clubhouse/Clubhouse/pull/3129); `src/renderer/stores/remoteChatBackend.ts:143` (`await command(nsId, 'chat.permission', { sessionId: needSession(sessionId), requestId, optionId });`); `src/renderer/stores/remoteChatBackend.ts:146` (`await command(nsId, 'chat.question', { sessionId: needSession(sessionId), requestId, answers });`); `src/main/services/mobile-control.ts:357` (`if (!pending.pendingQuestions.some((e) => e.data.requestId === command.requestId)  /  /  !runtime.hasPendingQuestion?.(command.requestId)) throw`). Uses existing mobile command contract rather than proposed new routes. Runtime acceptance pending. |


## #2397 — [MEDIUM] Annex: remote chat session controls (model/effort, level, compact, runtime switch, wake runtime)

Merged search results: [#3129](https://github.com/Agent-Clubhouse/Clubhouse/pull/3129).

| Gap ID | Status | Evidence |

|---|---|---|

| Model/effort/level | DONE | [#3129](https://github.com/Agent-Clubhouse/Clubhouse/pull/3129); `src/renderer/stores/remoteChatBackend.ts:153` (`await command(nsId, 'chat.setModel', { sessionId: needSession(sessionId), model, ...(effort !== undefined && { effort }) });`); `src/renderer/stores/remoteChatBackend.ts:149` (`await command(nsId, 'chat.setLevel', { sessionId: needSession(sessionId), level });`) |

| Runtime-switch | REMAINING | [#3129](https://github.com/Agent-Clubhouse/Clubhouse/pull/3129) explicitly excludes it; `src/renderer/features/agents/chat/AgentRuntimePane.tsx:109` (`const eligible = enabled && !remote && agent.kind === 'durable';`) |

| Compact/clear/wake-display | UNSURE | No explicit complete proof in merged search; inspect `remoteChatBackend.ts`, `ChatView.tsx`, `SleepingAgent.tsx`, `SettingsCard.tsx` before claiming completion. |


## Close candidates — runtime acceptance only

**#3992 and #3996** have static implementation evidence for every official gap ID. **#2396** has the permission/question command path from #3129 and can be considered after runtime/stale-answer acceptance. Do not close any issue solely from this audit; no runtime proof was collected. #3994 retains DESK-21 work; #3986 retains routing/phone uncertainty; #4012 retains update recovery.


## PR-sized remaining work packages

These are scheduling boundaries, not new authorization. Include associated tests/fixtures when implementation begins. Existing PRs should land or be composed before dependent edits. Phone source is outside this repository. Common transport files are explicit collision points; packages sharing them must sequence or coordinate integration.


### A Approval discovery and human routing

#3990 APR-G-01/04/05/06/07/08/09/10/11/12, PHONE-17 (resolve UNSURE first); #4006 ACT-13; #3986 full eligibility.

Files: src/main/services/dispatcher-lead-approvals.ts; mobile-grant-requests.ts; grant-request-answers.ts; group-project-remote-grants.ts; group-project-remote-create.ts; src/shared/approval-routing.ts; src/renderer/features/dispatcher/{leadStore,RemoteApprovals}.tsx; src/renderer/chrome/ChromeSidebar.tsx.

Coordinate #4040 helper UI, #4042 app-owned producer and #4037 empty-host placement.


### B Browser evaluate lifecycle

#3991 APR-G-03.

Files: src/main/services/clubhouse-mcp/tools/browser-tools.ts; new bounded browser approval service; src/shared/types.ts; approval rendering.

Depends on A approval class plumbing; preserve actual browser security gate.


### C Notifications

#3995 HOST-01/APR-P-07/HOST-10 (source verification first).

Files: src/main/services/clubhouse-mcp/tools/notify-tools.ts; notification service; src/main/services/annex-server.ts; src/renderer/stores/annexClientStore.ts; phone notification UI.

New transport event/compatibility review; avoid duplicate notification on reconnect.


### D Recipient authority and management tools

#3997 MCP-01/04/05/11/12; #4011 MCP-03/13.

Files: src/main/services/annex-agent-calls.ts; src/main/services/clubhouse-mcp/{tool-registry,agent-addresses}.ts; tools/{managed-tools,helper-tools,remote-dispatcher-tools}.ts; src/shared/agent-grants.ts.

Split reads from mutation forwarding if needed; coordinate receiver grants and #4014 project tools.


### E Restart commands

#3994 DESK-21 managed Restart; #3993 ACT-11 Dispatcher Restart.

Files: src/shared/mobile-control.ts; src/main/services/mobile-control.ts; annex-server.ts; managed restart service; src/renderer/features/agents/useAgentRowActions.tsx; remote computer controls.

After #4040; host receipts must preserve actual restart semantics.


### F Full setup and phone selection

#3993 PHONE-16/PHONE-04 and REST-19 inventory.

Files: src/main/services/annex-server.ts; src/shared/mobile-control.ts; agent configuration service; remote settings editor from #4040; Clubhouse-Go setup/lead screens.

REST-19 requires inventory/consumer audit before removal; split policy/config writes from phone lead UX.


### G By-hand relationship controls

#3999 ACT-07/08/10 and remaining PHONE-14.

Files: src/renderer/features/agents/details/RemoteConnectionsCard.tsx; src/main/services/group-project-host.ts; src/main/ipc/project-handlers.ts; dedicated remote relationship routes; Clubhouse-Go.

MCP-07 already in #4043. Actions #4039 and project #4037 are dependencies, not duplicate work.


### H Managed/helper settings

#4000 DESK-17 non-Actions portion.

Files: src/renderer/features/actions/ActionsSettingsView.tsx; managed-agent settings/helper preset views; host settings routes.

After #4039 and #4040; separate from Actions ownership.


### I Long Git/delete receipt reconciliation

#4004 REST-20; verify REST-13/18/MCP-08 exact sites first.

Files: src/main/services/annex-client.ts; annex-server.ts; annex-agent-calls.ts; mobile-control.ts; remote Git/delete callers.

Build on #4024/#4026. Status-only recovery; avoid mutation replay.


### J Git phone and remaining conflict workflow

#4001 PHONE-09; remaining full worktree parity.

Files: Clubhouse-Go Git/Changes screens; src/renderer/plugins/builtin/git/*; src/renderer/features/agents/review/*; annex git routes if required.

Desktop targeting in #4026; phone adoption remains. Exact remainder of REST-04/DESK-10 needs verification.


### K Files and transfer remainder

#4002 REST-05 uncovered platform/watch/external-editor/phone parts; #3994 DESK-21 file drop.

Files: Files routes in src/main/services/annex-server.ts; file upload/journal services from #4023/#4027; src/renderer/plugins/builtin/files/*; editor and drop handlers; Clubhouse-Go.

After #4023/#4027. Split phone UI from platform save support; no claim bounded macOS saves solve all files.


### L Delete and quick-start parity

#4003 ACT-12/ACT-17/PHONE-11 (verify source first).

Files: src/shared/mobile-control.ts; src/main/services/{mobile-control,annex-server}.ts; remote DeleteAgentDialog; quick spawn UI; Clubhouse-Go.

Preserve reviewed human consent; coordinate A and K patch/transfer path.


### M Remaining project management

#4010 ACT-06 reset/import/defaults/phone.

Files: src/main/services remote-project management from #4037; src/main/ipc/project-import-handlers.ts; src/renderer/features/projects/*; Clubhouse-Go.

After #4037 and A; typed add/close/display settings already proposed.


### N App settings and native alternatives

#4005 ACT-15/16/PHONE-13/HOST-15/MCP-09/MCP-14; #4012 disjoint update recovery.

Files: src/main/ipc/{app-handlers,annex-handlers}.ts; selected-host settings from #4032; app-update tools; src/main/services/annex-client.ts; native picker consumers; Clubhouse-Go.

Split settings catalog, computer-targeted tools and picker alternatives into separate PRs. Coordinate #4040/#4042 and A.


### O Host availability

#4005 HOST-08/HOST-09.

Files: src/main/services/safe-mode.ts; app startup; power/start-at-login lifecycle services; app restart handlers.

Independent OS lifecycle slice; preserve synchronous real security gates; coordinate N restart API.


### P Pairing recovery and Go guidance

#4007 HOST-13/REST-15/PHONE-21 (verify source first).

Files: src/renderer/features/settings/AnnexPairingQr.tsx; src/main/services/annex-server.ts; pairing services; Clubhouse-Go pairing/device screens.

Coordinate trust persistence PR #4017; it does not itself establish recovery/self-unpair UX.


### Q Awareness UI and phone versions

#3961 Scope1/Scope3.

Files: src/renderer/features/settings/{AnnexNetworkSettingsView,AnnexDeviceList}.tsx; existing annex-status projection bridge; Clubhouse-Go client metadata handshake.

Backend #3962/#3972 already merged. UI work can proceed independently of renderer relationship/Git work if bridge changes are coordinated.


### R Chat runtime parity

#2397 runtime switch and verify compact/clear/wake-display.

Files: src/renderer/features/agents/chat/{AgentRuntimePane,ChatView}.tsx; src/renderer/stores/remoteChatBackend.ts; SleepingAgent/SettingsCard; host runtime-switch service.

Model/effort/level already done; coordinate #4040 remote settings and restart semantics.


### S Phone recovery and marketplace adoption

#3998 HOST-03 phone portion; #4008 HOST-16 phone portion.

Files: Clubhouse-Go provider recovery and plugin marketplace screens; desktop changes only if contract verification finds a gap.

After #4033/#4034; separate phone-only PRs can run alongside nonoverlapping desktop packages.


Parallelism: Q (awareness renderer), J phone-only Git, S phone recovery/marketplace, and O OS availability can be independently scoped. A/B share approval types; D/I share agent-call transport; E/F/L share mobile commands; C/I/K/M/N/P share annex-server/client and need serialized integration or explicitly separated route modules. Do not infer nonoverlap from issue numbers.


UNSURE backlog: all uncertain rows above remain unaccepted, especially #3990 routing variants, #3993 REST-12/19, #3995, #4001 phone/full scope, #4003, #4004 handler inventory, #4007 and #2397 compact/clear/wake display. Resolve each by targeted source inspection before implementing. No completion is inferred from a PR search hit.


Status counts: {"UNSURE": 26, "DONE": 17, "REMAINING": 35, "IN OPEN PR": 11}.


## Updates

- 2026-12-01: REST-13, REST-18 and MCP-08 (#4004) reclassified from UNSURE to DONE (source) via #4024, per the Mini's current-source trace. #4004 stays open for REST-20 (#4046, pending CI) and runtime acceptance.
- 2026-12-01: #4006 auto-closed when #4042 merged, but ACT-13 (app-owned approval routing) remains open until #4050 merges; Linux and device runtime acceptance is deferred.
