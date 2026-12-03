# Received-artifact previews and ZIP listings, version 1

Part of desktop #4303 / #4086; phone counterpart: Clubhouse-Go #764.

Version 1 is advertised only by hosts shipping these routes and capability fields. Phones must keep the feature disabled until the connected host advertises the corresponding version and enabled flag. Fixtures: `test/fixtures/annex-mobile/received-artifact-previews-v1.json`.

## Routes and discovery

- `GET /api/v1/mobile/artifacts` lists the host's visible received-artifact inbox. It returns `{version:1, artifacts:[{id,name,size,reportedType,state,expiresAt,previewAvailable,previewUnavailableReason?}]}`. IDs are opaque UUIDs; times are Unix epoch milliseconds. No host path, pairing-owner key, source credential or destination is exposed. The existing inbox has no agent/conversation association; clients must not invent one.
- `GET /api/v1/mobile/artifacts/{id}/content` previews an already staged, verified received artifact. It has no query parameters or path selector. It never extracts, moves or saves to a user destination, accepts/declines an offer, or fetches arbitrary URLs.
- `GET /api/v1/mobile/agents/{id}/content?path=...` gains the same bounded ZIP listing below. Existing `path`/`mediaRef` selection rules and other content responses remain unchanged.

`GET /api/v1/mobile/capabilities` adds `receivedArtifacts:{version:1,enabled:boolean,listPath:"/api/v1/mobile/artifacts",contentPath:"/api/v1/mobile/artifacts/{id}/content",previewStagingMaxBytes:67108864}` and `richContent.zipListing:{version:1,caps:ZipListingCaps}`. The received-artifact capability is enabled only while its routes and existing incoming/rich-content settings permit access. Absent capability means unavailable, not permission to probe a guessed path. ZIP UI requires the ZIP version on either surface.

A received offer is not necessarily downloaded: the current transfer starts inside Save. This GET contract does not initiate a transfer. Only an explicit desktop human **Preview** click may prepare a preview stage, and only for artifacts at or below **67,108,864 bytes (64 MiB)**. Version 1 has no phone preparation POST or automatic/background staging. `previewAvailable` is true only for a complete verified private preview stage. An eligible but unstaged/incomplete artifact returns 409 `artifact_not_ready`. An over-cap offer returns metadata only (`kind:"other"`, `tooLarge:true`, `previewUnavailableReason:"preview_staging_limit"`); its type and size are labeled as reported, not sniffed, and no MIME or mismatch assertion is invented. The inbox exposes the same unavailable reason. These distinctions prevent clients from equating offer metadata with readable bytes.

Preview staging is private and separate from final Save: it selects no destination and grants no acceptance or execution authority. Decline, expiry and cancel retire the stage and its handles/buffers. Save may reuse this exact verified stage only after checking the original manifest, sender pairing owner, current offer state and file identity; it must not download the same verified payload again. A failed or incomplete preview never becomes a verified stage. Final Save keeps its existing transfer bounds; preview does not download up to the 8 GiB Save limit.

## Authority and caching

Every request requires the currently authorized pinned mobile client certificate; bearer-only, agent and unpaired callers refuse. The caller's original pairing/transport authority and rich-content/incoming settings are checked before IO and again before publishing any body. The incoming offer must belong to this host's received inbox, retain its original sender's pairing ownership, remain visible to this caller, and remain verified and unexpired. Owner changes, revocation, declined/cancelled/saved/failed state or stage identity changes refuse; a stale header does not authorize later bytes.

Reads use only the owner-checked private staging directory and pinned regular file. No symlink/reparse-point traversal, alternate path, destination lookup or sender-reported MIME authorizes a read. All success and error responses use `Cache-Control: no-store`. No private bodies or concrete paths enter telemetry/history. Listing does not expose records whose ownership cannot be verified.

## Content responses

Successful preview bodies follow the existing content shape: `{kind,name,size,mimeType?,text?,base64?,truncated?,tooLarge?}`. `size` is the original byte length. Received artifacts additionally report `reportedType` (the sender's coarse inspection type) and `typeMismatch:boolean` when staged bytes were inspected. Unstaged over-cap metadata omits `typeMismatch` and `mimeType` rather than asserting a comparison it did not perform. Actual kind/MIME come from staged bytes; reported type and filename do not promote binary content into an executable/text viewer. Generic reported `binary` is not a specific MIME claim. `typeMismatch` also flags a recognized filename suffix that disagrees with sniffed bytes (for example PNG bytes named `claimed.zip`). The receiver still rejects a sender inspection/hash mismatch during verification; preview must not weaken that gate to manufacture a mismatch example.

Version 1 kinds are `text`, `image`, `pdf`, `zip`, and `other`. HTML/Markdown are UTF-8 text with `mimeType:"text/html"` / `"text/markdown"`; source is preserved. HTML is inert by default: no scripts, network, navigation, external resources or automatic links. The #3634 per-view opt-in remains OFF until its separate contract is implemented. Desktop shows HTML source with `previewUnavailableReason:"html_preview_unavailable"` until #3634 provides the safe rendered viewer. Markdown uses the existing sanitized preview. Phone rendering never executes ZIP entries or interprets entry names as markup/paths.

Text/HTML/Markdown reads stop at the existing 524,288-byte text cap and set `truncated:true` when cut short. Image/PDF base64 is whole-file only, capped at the existing phone limit of 8,388,608 decoded bytes; image dimensions also retain the existing 67,108,864-pixel cap. Over-limit known binary previews return metadata with `tooLarge:true`, with no partial base64. Other formats return metadata only. Existing non-artifact audio/video chat-content behavior is unchanged.

## Shared ZIP listing

Both content routes and the desktop viewer use:

```json
{"kind":"zip","name":"bundle.zip","size":1234,"mimeType":"application/zip","entries":[{"name":"../outside.txt","compressedSize":5,"uncompressedSize":5,"isDirectory":false}],"entryCount":1,"truncated":false,"caps":{"maxEntries":1000,"maxDirectoryEntries":10000,"maxNameBytes":1024,"maxCentralDirectoryBytes":4194304,"maxTotalUncompressedBytes":1073741824,"maxCompressionRatio":1000}}
```

ZIP responses have no `text` or `base64`. Chat ZIP reads use bounded directory ranges and may inspect archives larger than the 8 MiB whole-binary response cap; received artifacts still require the separate 64 MiB preview stage cap. `entryCount` is the verified total central-directory count; `entries` preserves central-directory order and contains at most `maxEntries`. `truncated` means additional valid entries were omitted, not that names or sizes were shortened. All directory records, including unlisted ones, are checked within the declared parsing bounds.

Parse only the bounded end-of-central-directory and central-directory records; never decompress, extract, resolve an entry path, launch a viewer for an entry, or allocate its declared uncompressed length. Entry names are inert literal text. Traversal, absolute and drive-like names are shown as such and never normalized into filesystem paths. A name exceeding 1,024 UTF-8 bytes refuses the listing rather than silently changing it.

Version 1 refuses ZIP64, multi-disk archives, encrypted-entry flags, malformed/inconsistent counts, sizes or offsets, unsafe numeric overflow, a directory over 4 MiB or 10,000 records, total declared uncompressed size over 1 GiB, and a non-empty entry with zero compressed bytes or a declared per-entry compression ratio over 1,000. Strict UTF-8 names and ASCII names without the UTF-8 flag are supported; other encodings refuse. The ratio/size checks apply to all records without reading compressed entry contents. A valid 1,001-entry archive is listed with 1,000 entries, `entryCount:1001` and `truncated:true`.

A ZIP listing refusal on either content surface is HTTP 422 `{error:"zip_preview_unavailable",reason:"malformed"|"bounds_exceeded"|"zip64_unsupported"|"encrypted"|"unsupported_encoding"}`. It includes no partial entries or guessed entry count. Clients show metadata/unavailable, never attempt extraction or retry through a path-based alternative.

## Other HTTP outcomes

- 400 `{error:"invalid_query"}`: malformed ID, unknown/duplicate selector or query on the artifact routes.
- 403 `{error:"client_certificate_required"}` / `{error:"authorization_revoked"}`: missing or retired caller authority, or original source retirement at the final publication check. No artifact metadata is returned.
- 404 `{error:"artifact_unavailable"}`: missing, expired, declined, cancelled, saved, invisible or ownership-retired artifact. These deliberately share one response.
- 409 `{error:"artifact_not_ready"}`: a visible offer has no complete verified private stage yet.
- 429 `{error:"preview_busy"}`: bounded preview read admission is full; no unbounded work queue.
- 503 `{error:"content_unavailable"}`: current authority remains valid but the verified stage cannot be read safely.

Expired/declined or lost-authority reads discard their body even when bytes were already read. Reverse bulk delivery checks the original authority at start, every chunk and finish; an interrupted body is never delivered as a completed preview. Clients must retain the host and artifact identity and must not reuse a response after that host/pairing is replaced.

## Fixture bundle

The fixture JSON is contract-only sample data, not a claim that a production route is enabled. `previews` contains complete artifact response bodies; `inbox` is the list body. Every `zipCases` row provides an inert archive in `source.base64`, the shared chat/desktop listing or refusal in `response`, and the exact artifact counterpart in `artifactResponse`. ZIP entries are never extracted by the fixture generator. The cases cover ordinary directories, literal traversal/absolute/drive-like names, a valid 1,001-entry truncated listing, malformed input, ZIP64, a count beyond the parsing cap, encrypted flags and bomb-shaped compression metadata. `errors` covers unavailable, expiry/decline/visibility, not-ready, revoked-after-read, busy and unsafe staging responses. `legacyCapabilities` deliberately lacks the new feature flags.
