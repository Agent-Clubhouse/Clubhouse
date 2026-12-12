# Desktop helper approval test gates

Status: NOT RUN. This worktree has no node_modules; no dependencies were installed or copied.

Each path below denotes the complete Vitest file suite, including every describe block in that file. These are static relative import/mock matches for agent-config.ts, annex-server.ts, mobile-dispatcher-helpers.ts and the changed annex-server-parent-mocks.ts, plus test files importing shared fixture modules that directly reference them. This is a direct dependency inventory, not a full transitive test graph.

| File suite | Changed module(s) | Shared fixture importing/mocking a changed module |
| --- | --- | --- |
| `src/main/ipc/agent-handlers.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `src/main/ipc/agent-instructions-local-native.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/ipc/agent-settings-handlers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/ipc/annex-client-handlers.test.ts` | `src/main/services/annex-server.ts` |  |
| `src/main/ipc/annex-handlers.test.ts` | `src/main/services/annex-server.ts` |  |
| `src/main/ipc/app-handlers.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `src/main/ipc/cli-config-scopes-handlers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/ipc/codex-mcp-handlers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/ipc/index.integration.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `src/main/ipc/legacy-patch-preview-handlers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/ipc/managed-agents-handlers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/ipc/mcp-binding-handlers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/ipc/project-handlers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/actions/quick-routing.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-cached-inventory.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-connection-cache-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-delete-patch.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-delete-save.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-delete-save.session-config.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-delete-transcripts.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-helpers.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-helpers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-persistence.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-reader-passive.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-reader.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-recovery.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-scratch-worktrees.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config-watcher.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config.auto-routing.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config.branch-delete.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config.managed-audit.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config.passive.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config.startup-pass.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-config.update-result.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-creation-defaults.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-creation-gitignore.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-creation.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-delete-retained.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-delete.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-grants-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-grants-service.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-provider-control.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-provider-mcp-registered.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-provider-skills-registered.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime-switch.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime/agent-mcp-launch.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime/chat-files.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime/chat-spawn-antigravity-e2e.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime/chat-spawn-explicit.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime/chat-spawn.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime/handshake-retry.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime/runtime-info.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime/sleep-reason.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-runtime/stale-session.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-session-resume.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-system.antigravity-mcp.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-system.auto-routing.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/agent-system.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-agent-call-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-agent-calls.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-agent-helper-template-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-agent-helper-template-import.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-agent-helper-template-native.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-agent-launch-catalog-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-agent-permissions-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-agent-wake-grants.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-agent-wake-primary.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-attachment-registration.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `src/main/services/annex-chat-links.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-checkpoint-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-client-group-project.test.ts` | `src/main/services/annex-server.ts` |  |
| `src/main/services/annex-client-request-settle.test.ts` | `src/main/services/annex-server.ts` |  |
| `src/main/services/annex-devices.test.ts` | `src/main/services/annex-server.ts` |  |
| `src/main/services/annex-durable-config.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-group-board-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-group-scope-apply-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-managed-writes.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/annex-mobile-contract.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `src/main/services/annex-mobile-review-routes.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts`, `src/main/services/mobile-dispatcher-helpers.ts` |  |
| `src/main/services/annex-peer-reports.test.ts` | `src/main/services/annex-server.ts` |  |
| `src/main/services/annex-server-agent-display.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-server-canvas-group-routes.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-server-chat-ranged-routes.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-server-chat-status.test.ts` | `src/main/services/annex-server.ts` |  |
| `src/main/services/annex-server-controller-terminals.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts`, `src/main/services/mobile-dispatcher-helpers.ts` |  |
| `src/main/services/annex-server-file-system-routes.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-server-group-project.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `src/main/services/annex-server-host-operations.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/annex-server.ts` | `src/main/services/__fixtures__/annex-server-host-setup.ts`, `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-server-management-parity-routes.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-server-parity-routes.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-server-pinned-peer-identity.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-server-snapshot-content.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-server-snapshot-frames.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `src/main/services/annex-server.test.ts` | `src/main/services/__fixtures__/annex-server-parent-mocks.ts`, `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts`, `src/main/services/mobile-dispatcher-helpers.ts` | `src/main/services/__fixtures__/annex-server-host-setup.ts`, `src/main/services/__fixtures__/annex-server-parent-mocks.ts` |
| `src/main/services/annex-status.test.ts` | `src/main/services/annex-server.ts` |  |
| `src/main/services/app-event-sources-unreadable.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/app-event-sources.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/app-shutdown.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/app-update-request.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/appearance-service.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/chat-tip-inputs.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/arg-targets.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/dispatcher-bootstrap.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/dispatcher-chat-access.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/agent-config-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/agent-context-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/agent-lifecycle.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/connection-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/dispatcher-delivery.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/dispatcher-routing.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/dispatcher-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/group-project-management-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/group-project-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/helper-dispose-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/helper-last-activity.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/helper-preset-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/helper-question-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/helper-start-gate.real-policy.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/helper-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/list-pending-approvals.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/managed-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/project-add-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/project-close-approval.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/project-close-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/project-import-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/project-link-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/remote-dispatcher-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/clubhouse-mcp/tools/theme-tools.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `src/main/services/clubhouse-mcp/tools/voice-settings-tools.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/configured-dispatcher-directions.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/configured-registered-connections-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/connection-card.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/connection-endpoint-card-fields.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/connection-endpoint-fields-pure.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/connection-endpoint-metadata-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/connection-grants.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/connection-guidance.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/connection-target-navigation.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/context-window.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/delete-patch-host-coordinator.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/delete-patch-membership-write.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/delete-patch-membership.cache.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/delete-patch-membership.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/delete-patch-native-metadata.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/delete-patch-plan.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/delete-patch-worktree-read.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher-controls.policy.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher-controls.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher-endpoint-cache-evidence.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher-federation-receiver.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher-link-memory-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher-provider-control.v2.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher-watch-work.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher-wire-source.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/controller-helper-foundation.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/dispatcher-agent-cards-watch.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/dispatcher-call-summary-helper.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/dispatcher-channel.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/dispatcher-clear-chat.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/dispatcher-connected-agents.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/dispatcher-forget.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/dispatcher-request-outcomes.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/dispatcher-service.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/dispatcher/dispatcher-teaching.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/disposed-helper-cleanup.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/durable-agent-auto-failover.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/exact-file-identity-consumers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/git-watcher.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/git-watcher.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/grant-request-answers.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-bind.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-delivery-fences.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-identity-primitives.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-membership.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-outcomes.sim.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-remote-create.sim.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-roster.sim.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-scope-migration.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/group-project-wake-lifecycle.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/handoff-artifact-agent.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/handoff-by-hand-native.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/handoff-by-hand.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/handoff-capacity-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/handoff-host-transfer.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/handoff-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/handoff-offer-stage.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/handoff-preflight-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/helper-dispose-decisions.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/helper-index.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/helper-ownership/owner-delivery.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/helper-parent-connection-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/helper-wire-source.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/hook-server-toggle.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/human-group-roles.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/legacy-defaults.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/legacy-delete-patch.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/agents.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/auto-migrate.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/convert-legacy-values.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/display-read.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/git-excludes.git.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/project-parts.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/project-templates.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/restart.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/retired-builtins.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/service.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-agents/status-batch.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-mcp-source.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-part-source.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-provider-identity-upgrade.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-provider-transition.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-setup-target.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-skill-source.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/managed-template-source.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/mobile-agents.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/mobile-dispatcher-forget-scope.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/mobile-dispatcher-helpers.compat.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts`, `src/main/services/mobile-dispatcher-helpers.ts` |  |
| `src/main/services/mobile-dispatcher-helpers.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/mobile-dispatcher-helpers.ts` |  |
| `src/main/services/mobile-dispatcher-settings.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/mobile-execution-policy-native.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/mobile-grant-requests.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/mobile-helper-requests.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/orchestration-policy.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/orchestrator-connections.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/plugin-parts.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/prepare-handoff-skill.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/project-import/service.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/registered-agent-display-page.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/registered-project-roots-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/remote-connection-endpoint-fields.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/remote-details-readonly-inventories.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/remote-management-commit.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/remote-project-management.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/remote-relationships-host.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/restart-session-service.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/saved-canvas-connections-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/saved-group-connections-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/saved-tool-connections-display.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/scribe/scribe-judge-launch.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/scribe/scribe-runtime.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/scribe/scribe-store.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/settings-read-service.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/services/update-idle-wait-diagnostics.test.ts` | `src/main/services/agent-config.ts` |  |
| `src/main/telemetry/annex-telemetry.test.ts` | `src/main/services/annex-server.ts` |  |
| `src/renderer/features/agents/helpers/ConnectionsCard.test.tsx` | `src/main/services/agent-config.ts` |  |
| `test/annex-v2/annex-appearance.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `test/annex-v2/annex-harness.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `test/annex-v2/annex-native-handoff-admission.test.ts` | `src/main/services/annex-server.ts` |  |
| `test/annex-v2/annex-reverse-handoff-sync.test.ts` | `src/main/services/agent-config.ts` |  |
| `test/annex-v2/annex-session-satellite.test.ts` | `src/main/services/agent-config.ts`, `src/main/services/annex-server.ts` |  |
| `test/annex-v2/handoff-producer-admission.test.ts` | `src/main/services/agent-config.ts` |  |
| `test/annex-v2/protocol-client.test.ts` | `src/main/services/annex-server.ts` |  |
