# Per-agent MCP installations

Every route is disabled on macOS, Linux and Windows. Each row applies independently
to every provider using that mechanism. Other platforms, unknown routes and all
combinations of these mechanisms are unsupported. This table concerns installations
only. Ordinary MCP setup is unchanged.

| Launch route | Status | Missing guarantee |
| --- | --- | --- |
| Terminal / PTY with project file discovery | DISABLED | File discovery cannot identify a unique server process. |
| Terminal / PTY with local configuration overlays | DISABLED | An override cannot exclude a second server from inherited settings. |
| Terminal / PTY with additional configuration | DISABLED | Global entries may compete with the selected entry. |
| Terminal / PTY with workspace merge | DISABLED | Workspace content cannot establish ownership of a launch. |
| Terminal wrapper or direct command line | DISABLED | Neither identifies the intended session at dispatch. |
| Headless prompt, automatic run or single command | DISABLED | The launch has no eligible durable owner and isolated endpoint. |
| Quick or temporary session in any mode | Unsupported | A temporary agent has no installation. |
| Fresh chat through an in-process SDK | DISABLED | Exclusive dispatch and teardown for a single query are unverified. |
| Fresh chat through a serialized stream | DISABLED | Serialized settings can be copied across sessions. |
| Fresh chat through a thread or shared runtime | DISABLED | Isolation between simultaneous threads is unverified. |
| Fresh chat through an SDK server map | DISABLED | Client options alone cannot prove which client invokes a server. |
| Fresh chat through a conversation protocol | DISABLED | There is no verified channel tied to one conversation. |
| Cold resume or explicit reopen in any mode | DISABLED | The previous session binding cannot be reused. |
| Warm resume, load or continue in any mode | DISABLED | Stale handlers may still be reachable. |
| Implicit resume, fork, replay or fallback to a new session | DISABLED | The destination can change without a new review. |
| Restart, provider change or mode switch | DISABLED | Prior delivery cannot establish a new session binding. |
| Direct server, shared daemon or built-in bridge fallback | Unsupported | These paths bypass installation-specific checks. |

## Trust boundaries

| Input or event | Required response |
| --- | --- |
| Template, copied setup or restored directory | Accept part selections only. Resolve fresh ownership on this host. |
| Competing owners, aliases or hidden configuration | Refuse resolution before merging any server maps. |
| Copied bearer, alias, PID, installation ID or slot reference | Grant no access. None can substitute for session verification. |
| Concurrent request, stale review or changed policy | Check the complete version and consume an approval once under the same writer. |
| Lost ledger, uncertain commit or older reader | Block use and legacy fallback until continuity is established. |
| Removal during pending work | Record retirement before removal and reject late writes. |
| Restart with incomplete work | Keep access closed while replaying denials and reconciling state. |

The host owns the registry and must supply trustworthy lifecycle and policy
evidence. No route assumes isolation from a compromised host or hostile code
running as the same operating system user.
