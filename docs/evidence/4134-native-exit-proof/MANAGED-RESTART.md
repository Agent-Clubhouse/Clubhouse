# Managed restart compatibility correction (Part of #4134)

Original hosted Validate 46798005330 on `49c093446150b3ae42db28a1b9d38be2e9080739`
failed Ubuntu job 143176988672 and Windows job 143176988703 at the unchanged
agent-mcp-launch managed import/add/restart/remove fixture. The complete unchanged
suite reproduced locally: 42 passed, one failed at activation-receipts:82 through
restartManagedAgent:469. Its wrapped receipt preserves the public bounded error.

A temporary wrapper around that same unchanged suite inspected only the mocked
killAgent failure log and emitted the fixed marker
`missing_mock_global_exit_subscription`. It established that the new global
onAgentExit dependency was missing from the fixture's broadcast-only mock. The
temporary wrapper was removed; its bounded diagnostic and original failing log
are retained separately from successor proof.

The correction subscribes to the captured chat runtime's existing onExit before
stop. The actual chat runtime notifies synchronously before its onEnded cleanup;
that cleanup registers history/sleep promises before the awaiting continuation
joins the capture barrier. This preserves the late-bookkeeping race fence while
binding completion to the original instance rather than a global agent-ID
broadcast. A strict stop error cancels the listener/timer immediately and retains
the original error. Non-waiting stops, visible exit/status timing, PTY/headless
behavior and native cache/primary verification are unchanged. No fixture mock or
assertion in the originally failing suite was edited.

The successor report owns exact-head counts. Evidence uses fake drivers and
mocked runtime persistence alongside the separate disposable native metadata
fixtures; no real provider, agent stop/delete, device or Windows execution is
claimed. Execution remains dark, and N2/#4072 remain separate.
