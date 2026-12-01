# #3999 ACT-07: selected-host project handoff policy

Partial human management slice on `mini/3999-handoff-project-policy`. The source
inventory and external-receipt proof remain independently preserved on
`mini/3999-handoff-group-inventory` at
`fbda92063db8fe76cc7ce303749abf38b2fd2354`.

The implementation composes actual main
`aa6475928c1749a1061c3ec146b51c40a289bec4` (including #4074 and #4089) by normal
merges. It does not change the landed relationship surface, group recipient
writers, grants, approval answers or peer registration. L remains separate at
`f6239e82fb07fba851ee78f8ec17ba57854dea46`; its actual saved-incarnation landing
and integrated restart/re-pair retrieval gates still apply.

## Delivered behavior

- A namespaced remote project opened through the normal `ProjectSettings` entry
  uses the matching satellite catalog. Same-name local or other-host projects
  cannot supply its target. The dedicated section reads and changes transfer
  bounds and exact confirmed non-secret paths on that host. Local project
  settings retain their existing components and actorless human writer behavior.
- The selected-host human read issues an opaque, original-owner-bound save
  intent. A Save/Confirm click submits it once; duplicate submissions coalesce
  before discovery or audit. A conflicting change under the same ID refuses.
  Original host/server generation, effective pairing lifetime (including session
  shadows), registered project, root identity, source metadata and reviewed
  policy remain bound through publication.
- The two existing serialized policy stores carry the optional main-owned
  `SettingsCommitPrecondition` through `disk.save` to the existing atomic rename
  check. Secret confirmation still requires durable user-owned Action history
  before policy activation. A receipt can exist for a confirmation whose later
  policy publication is refused; it is not proof that the policy changed.
- Pending/unknown/completed/refused are separate dispositions. A failure after
  entering the writer is conservatively unknown; it does not claim that the
  original policy stayed unchanged. Retired original authority receives no
  private result. Status is read-only, owner-bound and remains queryable after
  target deletion while the receipt is retained.
- The renderer retains drafts and receipt IDs across unmounts in the app session.
  Read/current-policy display, draft, save outcome and sanitized exception history
  are separate. Unknown or expired IDs can be reconciled by a fresh host read;
  that read preserves the draft and sends nothing. Only a separate human click
  submits the new intent. Prior receipts remain individually queryable. Every
  async cache/view update and busy clear belongs to a nonreusable renderer
  lifetime, request and matching receipt; A → B → A cannot revive an old callback.
- Existing `Accept handoffs` selected-host app settings and existing external
  Action history are reused. No fake agent/app principal or human GrantRequest is
  introduced. Agent and Dispatcher history readers still omit secret receipts.

## Concrete wire and bounds

`GET /api/v1/projects/:id/handoff-policy` returns the supported feature and a
host-issued intent. `POST /api/v1/project-handoff-policy/operations` submits it;
`GET /api/v1/project-handoff-policy/operations/:epoch/:id` only reads disposition.
The standard mTLS boundary captures original effective pairing and server
generation before body I/O; original direct/reverse request liveness continues
to the actual settings precondition. Responses are no-store. The controller uses
the normal pinned direct/reverse transport and original connection lifetime.
The new IPC entry requires the original app main frame, permanently retires on
navigation/process loss/destruction and removes its listeners after each call.

There are three end-appended ANNEX_CLIENT channels, each classified with its
actual registered remote route in the parity inventory. Exact telemetry route
templates are registered; all baseline classifications from landed #4089 remain.

Limits: 64 KiB request body; 128 KiB response; 128 outstanding admission/receipt
slots; five-minute save admission and fifteen-minute finished receipt retention.
Elapsed monotonic samples carry time forward across wall-clock corrections;
duplicate lookup never extends the deadline. Restart loses operation IDs and
receipts, so old IDs cannot execute. Renderer retention is at most 16 host/project
draft sessions and 16 prior receipts per draft, in memory only. Reaching capacity
does not evict an uncertain draft. It does not promise crash recovery.

Native policy inspection refuses symlink/nonregular roots or policy files and
policy primary files larger than 4 MiB. Corrupt/unreadable state and cache/primary
divergence refuse publication. Transfer bounds retain the local maximum of
16 GiB, per-file no greater than total, and the existing file-count bound.
Exceptions retain 100 unique exact safe relative paths and a 32 KiB encoded
setting bound. These are policy ceilings, not a promise to transfer that volume
in this slice.

## Author proof and scope

The final source bytes have **1,536 passing author-run cases**, all explicit-file
or named-group selections with one Vitest worker and no file parallelism:

- **103** across the dedicated policy/store/client/IPC/renderer fixtures, real
  external-history producer/adapter proof and affected existing local policy and
  ProjectSettings groups (ten files).
- **4** actual Annex server boundary cases: authenticated direct read/save/status
  and dedupe, original-pairing retirement, reverse connected and cancelled request
  lifetimes. Native host effects in these server cases are inert mocks.
- **3** actual Annex controller cases: pinned direct HTTPS request construction,
  accepted reverse transport with lost submission/status-only recovery, and old
  reverse epoch retirement. HTTPS and peer/control ports are mocked.
- **1,426** IPC sync, preload index, telemetry route template and parity inventory
  cases (four files). The parity inventory's three cases pass, including the
  baseline omissions fixed by landed #4089.

Full TypeScript, scoped ESLint and `git diff --check` pass. Earlier 97-case and
other interim results are superseded by the final selections above, not added to
them. The external-history fixture's two cases are included in 103.

The native policy tests use actual disposable settings files and the actual
serialized writers. They prove positive bounds/secret confirmation, one audit
for duplicate secrets, audit-before-activation, same-PIN renewal/session shadow
retirement after audit or temp fsync with zero policy rename, alias-only success,
registered target/generation drift, monotonic final expiry, legacy local writes,
strict JSON 400 responses, old-ID non-execution and owner-bound receipt lookup.
The mounted tests use the normal ProjectSettings entry and inert remote effects;
they cover same-name host selection, no local fallback, disconnect/remount draft
retention, explicit new read versus new submission, sanitized history, unavailable
hosts and the late intent-1 reply/finally versus intent-2 lost-response case.

Remaining proof: normal hosted CI and the assigned independent review, two
physical desktops, phone/Go consumption, visual acceptance and live OS/device
behavior. The cooperating stores serialize their writes; same-UID external
filesystem writers are outside an OS compare-and-swap guarantee. Metadata checks
narrow their race but cannot eliminate replacement after the final check. No
physical kill/power-loss campaign was run, and existing settings-store durability
guarantees are retained rather than expanded. No live project/settings, transfer,
grant, approval, handoff, installation, delete or OS Save effect was performed.

ACT-10 remains sequenced after D's actual group-write landing and native fence;
no group commit/membership/role hunks are claimed by this checkpoint. Genuine
by-hand offer/accept/cancel and Go PHONE-14 remain separate from this policy slice.
