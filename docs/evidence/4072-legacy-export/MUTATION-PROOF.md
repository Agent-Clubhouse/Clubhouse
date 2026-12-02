# Required boundary proof (Part of #4072)

The deletion-risk reviewer accepted production source at `3de98f8f9` and required
additional behavioral proof before landing. This successor changes fixtures
and evidence only; no production guard, scope, header or limit is changed.

The new cases drive the actual local exporter against disposable repositories:

- After verified preparation, overwrite the original working file inside the
  telemetry dispatch callback immediately before the real native fence. The
  request refuses with no removal effects; newer working bytes, membership,
  original index and previously saved patch remain intact.
- Corrupt only bytes returned by the chosen file descriptor's actual post-save
  read. Length and file stamps stay correct. The readback hash refuses before
  any removal, retaining the chosen file and original source/index/membership.
- After ordinary Git applies the generated plain patch in private replay
  scratch, change its reconstructed working bytes before the actual independent
  inventory/hash comparison. The mismatch refuses before chosen output or any
  lifecycle effect. The original source and index remain unchanged.
- With Git reported absent, change source bytes during the final existence
  lookup, before fallback `rm`. The synchronous pre-rm fence refuses with zero
  removal effects. A separate inert partial-Git failure changes disposable
  working bytes after dispatch: no fallback runs, the prior attempt remains
  unknown, membership is retained, and the already-saved patch remains available.

Each mutation was applied in isolation to the local worktree, tested with one
worker against only its matching regression, and restored byte-for-byte in a
`finally` block before further mutation or clean proof:

| Reviewer label | Removed protection | Observed failure |
| --- | --- | --- |
| M1 | Chosen-file readback digest comparison | Expected refusal instead became success |
| M2 | Final source-current calls in `assertBeforeEffectSync` | Expected refusal instead became success |
| M3 | Independent plain replay inventory/hash comparison | Expected refusal instead became success |
| M7 | Legacy fallback's synchronous pre-rm `beforeEffect` | Unexpected `folder-remove` effect |

All four matching tests killed their mutation. The reviewer separately reported
M4/M5 killed; these are not author-run results. M6 was unspecified and no
coverage or attribution is claimed for it. Private mutation logs, JSON reports,
the restoring driver and clean-head receipts are retained separately. Final
exact-head clean counts belong to the successor handback, not the five-case
iteration or failing mutation runs.

Proof is macOS with actual disposable Git/index/replay/output bytes and inert
destructive/runtime ports. It does not establish Windows/device/native-dialog,
hostile same-UID race or physical-crash guarantees. Ordinary and retained
compatibility, the working-content-only product scope, exact default header
bytes and unsupported cases retain their previous acceptance boundaries.
