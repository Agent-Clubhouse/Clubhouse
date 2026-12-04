# Actions

Actions use the shared engine and rights checks in `src/main/services/actions`. The in-app [Actions help](../src/renderer/features/help/content/agents-actions.md) describes triggers, delivery and limits.

## Dispatcher targets over MCP

A Dispatcher-owned action can target its own agent id or `"self"` in a `wake` or `message` step. For example, a scheduled action can use `steps: [{ kind: "wake", agentId: "self", prompt: "Check the handoff" }]`.

MCP resolves the target to the calling Dispatcher's id. The step runner routes it through the existing `deliverToDispatcher` path, including when the Dispatcher is asleep. This does not grant authority or bypass the delivery path's checks. The Dispatcher cannot be an event source, put itself to sleep or start a quick agent from an action. Ordinary agents keep their existing `"self"` behavior.

## Messages to sleeping local agents

A message step checks the owner's existing wake permission through `wakeRefusal` before waking a sleeping target, including the Dispatcher. When allowed, it wakes the target with the message. When refused, it records a failed step with the reason and does not wake or deliver. Ask first does not allow unattended waking. An awake target can receive a message without needing a wake.

Message permission, grants, approval handling and rights checks remain unchanged. Remote message targets retain their existing separate delivery behavior; this local wake behavior does not add remote wake authority.
