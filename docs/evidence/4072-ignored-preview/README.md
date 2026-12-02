# Local legacy plain-export exclusions and original confirmation

Part of #4072. Part of #4013. Production retained-patch activation stays off.

The existing desktop Save action first gets a read-only main-frame preview. It
shows bounded ignored-file/folder metadata in the same explicit confirmation;
zero ignored entries has no notice. Save passes an opaque reference, not a path
or renderer authority. The original window, registered row, stopped runtime,
worktree directory, repository, chosen base and classification remain pinned.
The preview starts only after the selected target’s ordinary Git status query
settles, so its index refresh cannot race the original preservation capture.
The desktop Save IPC refuses a missing reference before opening the picker;
main-private ordinary native callers retain their existing zero-ignore controls.
A cancelled/refused Save cannot kill or hide a quick child. Other delete modes
retain their existing behavior. MCP reviewed deletion cannot use this path.

Git streams `ls-files -z --others --ignored --exclude-standard --directory`.
Each wholly ignored folder counts once; it is never traversed to count files or
find nested secrets. At most 100,000 emitted entries and 15 seconds are admitted;
an incomplete result, overflow or owned-process timeout refuses before Save or
effects with `too many ignored files to list; nothing was deleted`. Metadata is
independent of preservation file/byte budgets. Names are plain text, bounded to
20 qualifying individual files of at most 64 KiB, ten folders, remaining counts.
The disclosure says: `folders listed are not saved, including everything inside
them`. Rule names/contents are main-private; no ignored contents are read.

Original rule witnesses cover .gitignore files encountered outside collapsed
folders, common info/exclude, global/default config and excludes, and applicable
include files, including originally absent paths. Namespace/file identity and
content digests reject replacement, same-path rule edits and creation. The
control queries have the existing 2 MiB read-only query bound; the ignored list
and historical tree metadata are streamed, without a whole-list byte buffer.
Unprovable rules refuse rather than authorize stale exclusions.

The plain-only producer filters ignored paths before source/base budgets and
builds filtered base/working trees in disposable scratch. It applies the actual
plain patch independently and compares every represented nonignored path,
byte and executable mode. It never mutates the live index. Binary changes,
additions/deletions and staged/unpushed working content are supported when this
proof succeeds. Commit history and staging are not preserved. The chosen saved
file must equal the verified bytes and pass readback hash/durability checks.
The retained dual-output generator's default header/behavior stays unchanged.

An original recorded branchStartSha remains the base. Without it, a pinned
single merge-base of the original attached agent branch and main (or master)
is required; missing/ambiguous evidence refuses, with no HEAD fallback. Ref
namespace/content drift refuses before Save/effect. Original native removal,
fallback, post-read membership and #2226 branch guards remain in force. After
an observed original removal, its missing worktree alone cannot invalidate
settlement; original authority, row and saved-output checks still apply.

Preview receipts have a fixed five-minute admission lifetime, one current
receipt per original window (at most eight retained windows). Busy receipts
cannot be superseded or reused. Expiry is rechecked before the first native
removal admission; time alone cannot interrupt an admitted target's settlement.
Window/source retirement always refuses. Cancellation requires a fresh preview.

## Evidence attribution and limits

The prior 53-case composed checkpoint at 320f4d964, 34 generator iteration,
15 source-helper iteration and 44 controller/base/bank/dialog iteration are
separate author evidence, not final-head acceptance. Final candidate results
are recorded after composition in a separate receipt. No ancestor count reuse.

Disposable repositories and actual ordinary Git apply test represented file
inventory/content, original indices and chosen-output readback. Rule fixtures
use disposable HOME/XDG/config files. The 15-second timeout fixture kills an
owned synthetic stalled read subprocess; it is distinct from parser timeout
sampling. Native removal, runtime effects, window dialogs and UI transport are
inert fixtures; no real user agent/worktree, OS Save or device is exercised.
Windows preservation remains unsupported. Same-UID adversarial races, physical
crash durability, actual native lifecycle/Save and two-device/visual acceptance
remain outside this bounded proof. Plain replay does not preserve ignored data,
staging or commit history. Helpers/running agents, unavailable worktrees,
unsupported types/metadata and failed/empty/bounded-out evidence refuse.
