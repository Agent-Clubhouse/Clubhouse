# Sleeping Context parity (#4297)

Existing local Settings, paired desktop and phone commands can save Context without waking an existing agent. This change adds regressions using disposable real agents.json primaries and the canonical writer. It does not change those production paths or awake-agent behavior.

| Surface | Persistence and no-wake proof |
| --- | --- |
| Local IPC | agent-handlers.test.ts calls the actual registered UPDATE_DURABLE_CONFIG handler with the real native writer; reads the persisted tier and asserts no spawn/kill. |
| Paired desktop HTTP | annex-server.test.ts pairs the normal HTTP harness, posts agent.update on /api/v1/mobile/commands through the real mobile service/native writer, reads the primary, and asserts no spawn/kill. |
| Phone agent.update service | mobile-agents.test.ts uses the real native writer for an existing sleeping record and asserts no startDurableCreation/spawn/kill. |
| Template consumer push | managed-template-source.test.ts pushes to a selected existing sleeping consumer through the real service/native writer, reads the primary, preserves the unselected consumer and asserts no external spawn/exec/lifecycle operation. |
| MCP local/receiving host | remote-management-commit.test.ts invokes the actual tool registry/native writer locally and through the existing federated receiver; reads the primary and asserts no lifecycle calls. |

Every native fixture passes its persisted value through the real contextWindowForLaunch function and verifies the named tier prepared for a later wake. The agent-system fixture separately calls explicit spawn and verifies that launch preparation forwards long_context unchanged to the provider; the existing Copilot SDK create/resume fixtures verify inference.contextTier. This is modular fixture proof, not a real provider session or live user-agent wake.

The new set_agent_context_window tool accepts a registered target, optional project, and exact context_window choice id (null resets). It uses agent.configure and the existing INTERNAL_WRITE confirmation class. The ordinary exact-call Ask-first request and consume-once approval are tested; no second preview token or approval path is added. Off and later permission retirement refuse. The canonical writer validates current CLI/model choices and awaits its existing persistence barrier. Success is followed by a strict primary read; an overwritten choice or unreadable primary is not reported as saved.

The handler retains original caller/nonce, project generation, target identity/model/provider/helper ownership and binding/approval versions through the native precondition. Native staged-write tests retire the receiving controller or configure grant before rename and verify the primary remains unchanged. No raw provider/configuration/filesystem exception is returned. The response says saved desired and not-confirmed activation, never live application.

Remote MCP calls use the existing federated management route and its existing receiving-host grants, Ask, identity and retirement checks. Adding the tool to that route adds no new HTTP route, remote-specific approval flow or grant. Ordinary awake targets are refused as in local Settings; managed awake targets may save for next start, without changing the running session. Creating targets are refused.

Real CLI login/entitlement, actual provider activation and advertised capacity remain outside this change under #2633. Fixtures never send a provider prompt or wake a live user's agent. Cross-platform CI remains the evidence for Windows/Linux behavior; local gated runs are on macOS.
