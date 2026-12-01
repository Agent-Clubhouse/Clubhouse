# Existing-file agent instructions (Part of #3993)

This slice adds complete instructions read/review/replacement for a selected ordinary registered agent on another host. It also fixes the local editor to use that agent's actual provider override and registered folder. Legacy local arity and missing-file creation remain available. Remote editing never creates a missing primary, accepts a controller path, or substitutes a project/provider fallback.

Local selection chooses only the effective provider's conventional file. It retains the provider's legacy read/write semantics: symlink following without replacing the link, forgiving UTF-8, no new 2 MiB limit and no strict remote registration/display prerequisite. A rejected local read is shown inline and disables editing and instruction Save; an explicit successful read enables editing again. Local stale-save protection is separate work in #4124; no expected-text plumbing is included here.

Strict capture and guarded existing-file replacement are remote-only. They check original authority, provider, registration, ancestors, leaf identity and full bytes before temporary creation and final rename. A changed/retired original cannot write. A failure after the final replacement boundary is uncertain and never automatically replayed. Cleanup never follows a replacement ancestor; a private temporary file may remain in the moved original folder.

Accepted residual risk: the checks are not atomic with the replacement. The last synchronous authority, temporary-file and mode check runs, then the rename is handed to the threadpool, so a gap remains between that check and the rename actually executing. The rename replaces whatever is at the leaf path when it runs, and it does not compare that file with the original. A same-root leaf swap in that gap (another process or a co-located agent sharing the root replacing the file at the path) is therefore overwritten, not detected. Only the selected agent's running state is checked. Path escape is still blocked: the temporary file sits in the original directory, so a swapped parent or root makes the rename fail instead of writing elsewhere. A temporary file with mode `0600` may still be left behind in a moved directory, and nothing counts or removes it.

## Authority and privacy

- The host view's opaque revision binds original host owner/epoch and native project/agent/provider/folder/file incarnation. It contains neither an owner key nor a host absolute path.
- The controller's separate `readProof` binds the original physical document and pinned trust/transport epoch. Main owns the document nonce. Copied windows, navigation, replacement transports and re-PIN cannot review an old read. The host receives only revision/content.
- Admissions use the existing host-operation engine and existing capped controller lease pool. Submit is consumed once. Status is GET-only under the same original document/transport witness; retirement refuses rather than adopting a new scope.
- Only the registered view GET and review POST opt into main-only `privateRead`. Direct response serialization precedes the assertion immediately before the first body write. Reverse dispatch preserves the original principal/request/server assertion plus the native source witness through final `rawSend`.
- Guarded replies never use bulk or retain a completed transport body/publication closure. Same-link concurrent, cross-link waiting and later review duplicates receive `replay_unavailable`; a GET id dispatches fresh. Missing or retired assertions withhold private bytes. Private errors use bounded codes, with no raw text, path, proof or nonce in logs.
- The editor exposes complete UTF-8 only (32 KiB text, 256 KiB encoded), names the provider/relative file and shared-root scope, and respects the host's running lock. Private drafts/replies/receipts retire with the selected scope. A lost submit leaves the draft locked and offers only the original outcome check. A matching fresh read is needed to mark an applied draft clean. No local filesystem hooks run for remote agents.

## Composition

Built from the actual #4105 execution-policy, #4102 typed-result, #4117 watch-disposal, #4120 engine cap/comparison, and #4121 matched-route-dispatch landings. The selector and ordinary feature signatures/receipts stay as landed. Existing recovery, group-write, watch DELETE, icon, folder and checkpoint controls remain covered. The new instruction rows are literal route-table entries; only view/review pass `{ privateRead: true }`.

## Proof boundaries

The final PR/private receipt records the exact tested head, commands, counts, hashes and hosted-check status. Earlier author receipts remain separately attributed:

- `1e243ac4281c7019a7b1f9634497d72e6115e9fa`: 379 passes, including the full synthetic control suite, actual disposable native source/provider files and native write guards.
- `270a6bee6a3c3db4004d66628eedf0f3c7c01a80`: 154 passes for mocked pinned HTTP, inert real IPC handlers/synthetic window events, preload, reviewed-operation helper and shared DTOs.

Final targeted execution uses existing dependencies, one worker and no file parallelism. It includes native/local provider and file fixtures, actual server route/dispatcher fixtures with synthetic TLS/loopback and mocked host persistence, synthetic control delivery, controller HTTP/window fixtures, renderer controllers/leave guards, IPC/route parity, contract freshness, typecheck, scoped lint and whitespace checks. These layers are complementary: the wire fixtures do not claim an end-to-end real filesystem mutation over a real paired device. There is one combined independent MBP security review; author execution is not independent review.

## Explicit remaining scope

Managed/Dispatcher instructions, remote missing-file creation, skills, MCP definitions, rules and other PHONE16 setup rows remain outside this slice. Clubhouse Go UI/device execution and real host/OS acceptance are deferred. Native filesystem execution here is Darwin; Windows/Linux filesystem, ACL and device behavior are not established by these fixtures. No real settings, pairing, credentials, CLI, installation, startup, restart or native prompt was exercised. Temporary mode `0600` proof is POSIX-only and is not an NTFS ACL claim.

The renderer keeps private draft and original-outcome state only in its live selected view; it does not restore private drafts across remount/restart or issue an automatic replacement intent. The controller's finite original-witness receipt lookup is not a durable cross-reconnect/restart operation ledger. Remaining D/L consumers must compose the actual F landing before opting their own routes into this carrier.
