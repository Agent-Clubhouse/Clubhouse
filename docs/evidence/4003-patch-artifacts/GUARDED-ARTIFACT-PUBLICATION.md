# Artifact publication after F #4123 — Part of #4003

This checkpoint composes actual main `29d9de1a3db3f90884e08f4a440774143114b7df`
onto the preserved L controller checkpoint. It supersedes the previous evidence
files' temporary reverse-503 gate for **artifact GET only**. Native deletion,
executor capability/command wiring, normal controller/Save integration and the
single combined MBP security review retain their existing gates.

L marks only its existing GET route as `privateRead`. It consumes the landed
`assertRecoveryCurrent` contract without editing annex-control. The exact same
main-private artifact-owner/reference/TTL/current-request assertion runs after
JSON encoding before direct body bytes and at F's final reverse `rawSend`.
The original effective pairing, host identity, server generation and request
remain bound; an opaque ID supplies no authority. Saved owner/reopen and
session-only process boundaries remain unchanged.

Reverse buffering ends its memory response before the socket publication. Its
assertion therefore follows original request/link/deadline authority rather than
mistaking an ended buffer for a disconnected request. The reverse assertion
factory holds original request/owner/ref checks, not the buffered response/body.
Direct output also requires the original response still open. No assertion
rebinds to a renewed pairing or rereads a different artifact reference.

Actual server dispatch fixtures cover authorized direct and reverse delivery;
accepted same-scalar PIN renewal during a direct storage lookup and after a
reverse handler has fully buffered its answer; saved-incarnation replacement and
expiry at final publication; cancellation/link close; fresh duplicate GET IDs,
no seen-body/closure history and released control runs. Retired final reverse
publication emits only a bounded error frame, with no response or bulk bytes.
Cancelled read buffers are zeroed and no availability/publication check runs.

Both actual server routes deliver the 4 MiB raw cap in sixteen <=256 KiB storage
reads, verify the delivered digest and zero every assembled source buffer. An
over-4-MiB range refuses before storage on both transports. Binary and UTF-8
control-character payloads also pass the actual reply-to-control encoder and
final frameFits in isolated fixtures, with bulk negotiated but never used.
Artifact data is base64. The current control encoder chooses UTF-8 for its valid
JSON response body; these tests measure its actual envelope, not an assumed
second base64 layer. The resulting valid cap frame stays under 8 MiB.

A bounded invalid-assembly fixture adds excessive metadata after the actual
artifact reply, forcing real frameFits refusal. It sends no private response,
skips bulk, retains no GET receipt, clears its run and source byte buffers, and
allows the next safe request on the same socket. Production route metadata is
fixed and bounded; this fixture does not introduce an oversized production path.

These are author-run loopback HTTP/TLS server tests with inert storage/pairing
persistence/socket fixtures, actual disposable peer/artifact reopen tests and
isolated source-to-control framing tests. No live pairing, user artifact,
native removal, runtime stop, Save, settings or device action occurred. Physical
device/phone, process-kill/crash and cross-platform limits remain explicit. The
frozen checkpoint receipt lists exact-head test identities/counts separately
from interim runs and earlier L checkpoints.
