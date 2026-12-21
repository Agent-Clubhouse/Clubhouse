# Shared window requests (#5491)

The pop-out relays retain their keyed response channels, host guards, request ID
formats, arguments, cache/batching behavior and 1500 ms fallback. Canvas flush
retains one UUID across all windows, host validation, sender-ID matching and its
2000 ms default. Marketplace retains its dispatcher, sender identity, operation,
authority checks, 32-request cap, 25000 ms deadline and distinct reload refusal.
The shared helper removes both IPC and destruction listeners and clears its timer
on reply, timeout, destruction and send failure.

The plugin broker is deliberately outside this extraction: its host reply is an
`ipcMain.handle(IPC.PLUGIN.BROKER_HOST_REPLY, ...)` route in plugin-handlers.ts,
not an on/once reply listener. plugin-broker.ts owns pending state shared with port
revocation, plugin disposal, payload budgets and structured protocol errors.
Replacing that ownership requires a separate broker cancellation adapter and
security review; no broker channels, protocol or security checks changed here.

Test definitions were added before the extraction. Runtime suites, TypeScript,
lint, Electron and pop-out/quick-agent UI acceptance were not executed under the
assignment's explicit restriction. Independent exact-head review and runtime/UI
acceptance remain deferred; static inspection alone does not establish them.
