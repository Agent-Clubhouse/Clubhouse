# HTML Source / Preview policy — v2

User-approved policy v2, including the “pages render correctly” amendments, 2026-12-03. Desktop #3634 (Part of #4086), coordinated with Clubhouse-Go #764. This replaces v1’s formatting-only, script-disabled preview and inline-style toggle.

## Views and source

Files, Canvas File Viewer, and shared chat/read-only previews recognize `.html` / `.htm` in any case and use **Preview / Source**. Source is the exact loaded text, never interpreted as app markup, and keeps existing editing, read-only and line/column behavior. Line targets start in Source. Preview identifies the loaded/saved snapshot; switching modes does not save an unsaved editor buffer. Markdown and received-artifact previews (#4303) are unchanged.

## Isolation before execution

Preview runs in a dedicated sandboxed renderer process, outside the app renderer and bridge. A same-process `srcdoc` frame is not sufficient. Desktop explicitly registers each guest to its owning app window and unique in-memory session; no general Browser webview allowance is added. The guest has no preload, Node integration or app/IPC API, uses context isolation, and has no opener or parent access. An inert bootstrap verifies a different OS process from the app renderer before releasing active HTML. An implementation that cannot establish isolation and enforce its budgets must show unavailable and retain Source.

The HTML document is sandboxed with **allow-scripts only**, without `allow-same-origin`. For a top-level dedicated guest, enforce the equivalent with the response-header CSP `sandbox allow-scripts`; a meta sandbox directive is insufficient. The origin is opaque. Cookies, local/session storage, IndexedDB, service workers and app filesystem access are unavailable. Cookies/auth/referrer headers and response cookie storage are disabled in the preview session. No capabilities or messages from the guest are accepted as app commands.

Inline scripts and inline styles run by default. Never insert file markup into the privileged app document. The source is parsed as data, preserving document scripts/styles while removing file-supplied base URLs, refresh directives, hostile policy overrides and resource hints. Script-created attempts are subject to the same host/CSP/network enforcement. No unsafe-eval allowance is promised; pages needing unsupported features can use the explicit full-view fallback.

## Default resource and interaction policy

The trusted policy precedes the document and is enforced as a response header: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts`. Implementations may further restrict data/blob resource types for safety. There is no HTTP(S) resource source by default.

Default mode makes no external network/DNS requests: no remote images/fonts/styles/CDN scripts, fetch, beacon, WebSocket, WebRTC/STUN/TURN escape, prefetch, DNS-prefetch, preconnect or speculative/prerender fetch. Use session-level enforcement in addition to CSP; default-off must cover transports that are not ordinary URL fetches. No local/relative companion resources resolve against the app, a host project or the receiving desktop. Only the exact host-owned in-memory document is served by the preview protocol; other app/custom/file URLs are denied.

Host guards deny every guest/subframe navigation and redirect, including script location changes, meta refresh, nested srcdoc, `data:` / `blob:` navigation and attempts to reload a host document without an app-issued load. Forms, popups, downloads, external application protocols, window.open, and top navigation remain denied. These denials never open a system browser implicitly. No Browser read/act grant or Browser settings change is created, and the existing local-file webview guard stays in force.

## Remote content consent

A visible banner explains that remote content is blocked and offers **Load remote content**. One explicit tap permits public HTTP(S) images, fonts, styles, CDN scripts and page data needed by the loaded page. It does not grant local files, companion resources, app access, cookies/storage, forms, popups, downloads, top/navigation privileges, workers or nested frames. WebSocket/WebRTC and speculative DNS/prefetch transports remain denied in this first implementation. Remote subresources may execute script within the same locked guest; the person’s permission can expose page data to allowed remote servers and the banner says so.

Per-view consent is the default, is never persisted automatically, and resets on a new file/view or close/reopen. The identical control and policy apply to local and Annex files, with no remote-only gate. Inline styles are always on; the v1 style opt-in is removed.

A person may additionally select **Remember for this file** or **Remember for this project**. Only a human-facing app control records this choice; there is no guest, agent-tool or Annex mutation endpoint. Use the existing settings/audit machinery. Bind file choices to an admitted canonical file identity and owning project; project choices bind the stable admitted project identity. Remote identities include their authenticated host/pairing scope and project, never the receiving machine’s coincident local path. Never key a grant by filename alone or trust a document-provided identity.

Remembered choices are listed visibly in Settings and can be revoked there. Revocation stops affected remembered remote access and returns live previews to blocked mode; it does not merely hide a setting. Settings/audit/telemetry must not export HTML, raw private paths, URLs, credentials or peer identifiers. Revocation and view lifecycle cleanup preserve Source.

## Budgets and lifecycle

Limit active guests and source size before parsing/loading. Monitor each isolated guest from main, independently of its event loop. A hang watchdog retires an unresponsive guest; CPU/time and memory budgets retire abusive guests without killing or freezing the app renderer. Initial desktop targets: at most four active guests; source at most 4 MiB; a 5-second responsiveness deadline; 10 CPU seconds per rolling minute per guest; 256 MiB resident memory per guest and 768 MiB across guests; 30-second initial-load deadline. Sampling is bounded and the guest is stopped/destroyed on budget violation, crash or owner/view retirement. These are explicit failure reasons, not a silent downgrade to an unsafe surface. Platform implementations may use stricter measured budgets while preserving the same feature/security policy.

Proof includes distinct app/guest PIDs and an executable busy-loop fixture: app controls and IPC remain responsive while the guest is killed. A bounded memory-bomb fixture crosses the guest budget without exhausting the host; cleanup returns process/session/lease counts to baseline. Worker/subframe escapes cannot evade the guest budgets. No local E2E is run; CI supplies the engine/process proof.

## Full view fallback

Keep Source and offer **Open in browser / full view**, clearly labeled **leaves the preview sandbox**. Never auto-open it. A desktop click opens an authorized local saved file, or an app-owned temporary HTML copy, using correct `file:` URL handling and the system HTML/browser handler; it does not relax the in-app Browser’s file guard. Remote content is never interpreted as a receiving-host local path. A copy contains only the loaded HTML snapshot and no local companion files; warn when the loaded snapshot is partial or differs from the saved file.

Temporary copies use a private app-owned location, exclusive UUID names and restrictive permissions (0700 directories/0600 files on POSIX; on Windows, the existing owner-only protected/inheritable DACL verifier seals a newly created root under userData and validates its ancestor chain before any source is written). Keep them long enough for the external browser to read, then expire/sweep only verified owned, unchanged regular files without following symlinks or deleting user edits. Describe cleanup failures locally without leaking file/content data. Opening full view is outside the sandbox policy and requires an explicit person click every time; remembering remote-content consent never remembers this action.

## Platform mappings

Desktop requirements above are unchanged: explicitly registered out-of-process guest, dedicated in-memory session, no preload/Node/app bridge, deny-by-default owned proxy and guest request cancellation, no proxy bypass, WebRTC non-proxied UDP disabled, deny-all permission request/check handlers, native navigation/popup/download guards, and CPU/RSS/hang budgets. Remote consent keeps the same guest and relaxes only the documented proxy/request resource rules; every other guard remains active.

The policy owner explicitly accepts this iOS mapping for Clubhouse-Go #764:

- Rendering runs in WebKit’s out-of-process, OS-sandboxed **WebContent process shared across views**, rather than a desktop-style dedicated process per preview. This is an accepted residual difference.
- Every preview gets a fresh non-persistent `WKWebsiteDataStore`, no script message handlers, an opaque origin, and `javaScriptCanOpenWindowsAutomatically = false`.
- A `WKContentRuleList` blocks every subresource load, including WebSockets, until the per-view or remembered human opt-in swaps to the relaxed list. CSP is applied as well. The same resource and interaction policy remains the target.
- A document-start user script, installed in all frames, disables WebRTC/media-capture entry points (`RTCPeerConnection`, `RTCDataChannel`, `getUserMedia` and related APIs) with non-configurable definitions. CSP `frame-src 'none'` and the rule list block nested frames/fresh globals. This is explicitly **best-effort WebRTC denial beyond host-level enforcement**, not a claim equivalent to an OS network boundary.
- In place of desktop CPU/RSS caps, a **5-second wall-clock watchdog** tears down an unresponsive view, and `webContentProcessDidTerminate` retires it on process loss. Show the unavailable reason and retain Source. The implementation must arrange its watchdog outside the blocked WebContent event loop.
- Navigation-delegate policy blocks navigation, popups and downloads. Full view is an explicit Safari / `SFSafariViewController` fallback, labeled as leaving preview isolation.
- The same real-world cases (a–d), screenshots/expected-versus-actual notes, remembered-choice behavior and shared hostile fixtures apply. Go receives a separate security review for this mapping.

Security-review scope explicitly includes the iOS **shared process** and **best-effort WebRTC denial** residual risks, opaque-origin construction, rule-list coverage and watchdog behavior. Neither residual difference weakens desktop’s process/resource requirements. Findings go privately to Clubhouse-Orchestrator for Tael routing.

## Desktop session reuse limits

At most four in-memory session slots exist. A slot belongs exclusively to one open view. After that view is closed and its guest termination is observed, await connection closure, all-type browsing/storage removal, HTTP/code-cache removal, host-resolver and HTTP-auth cache clearing, and reset default certificate verification before marking the slot reusable. Rebind deny permission/device handlers and the private proxy/request policies before the next attachment. Any clearing rejection or unobserved guest termination permanently retires that slot; exhaustion explains the refusal and retains Source, without using a shared/default session. No client certificate, certificate exception, origin HTTP authentication or cookies are admitted.

Remote HTTP(S) resources use the owned Node broker: every redirect is bounded and rechecked, public DNS answers are pinned, standard TLS hostname/certificate verification is required, and request/body/response/time budgets apply. No client certificate, cookie jar, origin authentication, reusable TLS agent, system proxy setting or proxy environment variable is used. A network requiring a system/corporate proxy may need the explicit full-view fallback.

Electron does not expose a separate TLS resumption-cache reset. Residual TLS resumption state for a public origin that the next file would independently have to opt into is an accepted platform limit; it never restores remote consent, credentials, a certificate exception, storage or app access. Security review verifies the no-auth/no-certificate admission invariant and the awaited reuse fence.

## Shared fixtures and acceptance

Fixtures live under `test/html-preview/` for desktop CI and reuse by Go #764. Include an index of expected behavior in default and remote-enabled modes and record actual CI observations alongside screenshot artifacts.

Real-world cases, each captured in both modes:

1. A chart page using Chart.js or Plotly from a CDN: its clear fallback/default shell when blocked, rendered chart after remote consent.
2. A page with web fonts and remote images: content stays readable by default; font/image appear after consent.
3. A self-contained report with inline data and scripts: renders in default mode with no remote request.
4. An agent-generated dashboard: inline layout/data work by default; declared remote enhancements work after consent.

Hostile fixtures cover inline/event scripts and origin/bridge escape; parent/opener/IPC/files; cookies and every storage API; base href and meta refresh; nested srcdoc; location/top changes and data/blob navigation; forms/form-action; window.open/popups/downloads; DNS/prefetch/preconnect/beacon/WebSocket/WebRTC; local/relative/custom-protocol resources; redirects; consent reset and remembered scope/revocation; busy loops and memory bombs. The same restrictions hold after remote content is enabled, apart from the documented HTTP(S) resource/data access.

Component/unit tests cover Source fidelity/edit/read-only/line targets, consent state and reset, identity binding/revocation, request/navigation guards, budget accounting/termination, temp-copy ownership/cleanup and unavailable reasons. An E2E spec is added to an existing CI job and uploads screenshots plus expected-versus-actual notes for all four real-world cases, as well as sandbox/process/resource proofs. Do not claim no-network, isolation or responsiveness from DOM-only tests. One independent security review is required before merge. Security findings are reported privately to Clubhouse-Orchestrator for Tael routing.

References: [HTML sandbox](https://html.spec.whatwg.org/multipage/iframe-embed-object.html), [CSP Level 3](https://www.w3.org/TR/CSP/), [Electron webContents](https://www.electronjs.org/docs/latest/api/web-contents/), [Electron webview isolation](https://www.electronjs.org/docs/latest/api/webview-tag/).


## Agent Artifacts — separate Electron 45.5.0 proof profile (#5998 §1.3)

This section applies exclusively to Agent Artifacts. All ordinary HTML Preview rules above remain unchanged. The signed-off v2 Agent Artifacts Security & Annex Contract (SHA-256 `a860b9549ce3f76b9643438a753d214fe452e8ba08f0f8b08be4aac6ba879d1a`) is authoritative. Artifact product rendering remains unavailable until the combined real Electron **45.5.0** proof and independent security review pass. The foundation is deliberately disconnected from product UI, agent tools, Annex routes and settings; its bounded in-memory test provider is not the canonical artifact store.

Each view has a main-owned immutable `(host, pairing incarnation, project, agent, artifact, version, clear generation)` binding, a unique `https://<random UUID>.agent-artifact.invalid` authority, and an exclusive ephemeral `agent-artifact-*` partition. Built-in HTTPS is intercepted **only in that partition**; there is no globally privileged custom scheme, CORS bypass, filesystem fallback, directory listing or shared app-origin handler. The protocol reads copied bytes from one sealed manifest (at most 500 files / 32 MiB), rejecting unknown names, queries, aliases, methods, credentials, other authorities and other versions. Snapshot admission/copy remains a separate contract gate; this module never admits live worktree paths.

The response-header **default-off CSP** is exactly:

```text
default-src 'none'; script-src 'self' 'sha256-22t3e4IFYe1CEz0Via93832yZ7Bywv1IwevG805Yu0M='; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'none'; child-src 'none'; worker-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts
```

`connect-src 'self'` is the narrow companion JSON exception, conditional on passing the combined opaque-origin proof. Classic scripts, ES modules, CSS, images, fonts and JSON must work together. No artifact inline script/event-handler/style authority, `unsafe-inline`, `unsafe-eval` or `allow-same-origin` is granted. The sole inline hash authorizes the exact fixed API-reduction script, inserted as the first parser token before all admitted HTML, in the **page main world**. It locks WebSocket, WebTransport, EventSource, WebRTC, Beacon, worker/shared-worker, BroadcastChannel, cookies, local/session storage, IndexedDB, CacheStorage, Service Worker and OPFS entry points before artifact scripts. The sandbox origin remains opaque (`self.origin === "null"`).

The **consent-on CSP** is exactly:

```text
default-src 'none'; script-src 'self' 'sha256-22t3e4IFYe1CEz0Via93832yZ7Bywv1IwevG805Yu0M=' https: http:; style-src 'self' https: http:; img-src 'self' data: blob: https: http:; font-src 'self' https: http:; connect-src 'self' https: http:; frame-src 'none'; child-src 'none'; worker-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts
```

Only a trusted desktop human control may select this profile. Consent is scoped to `(host/pairing, project, artifact)`, resets on version change and must be revocable by aborting resources and reloading into default-off. Its disclosure must warn that enabling external scripts gives them access to this artifact's saved `window.clubhouse.data`, shared across versions. This proof foundation exposes no guest/agent/Annex consent operation and installs no product consent control.

Remote allowance covers only brokered public HTTP(S) scripts, stylesheets, images, fonts and HTTP(S) fetch. It retains the owned public-IP/DNS-pinned broker, bounded redirect revalidation, normal TLS verification, fixed session proxy with the loopback bypass removed, resource cancellation and credential stripping. All WebSocket/WebTransport/WebRTC/Beacon/ping, speculative prefetch/DNS, navigation/redirects/popups, nested frames, downloads, permissions and local/metadata/LAN requests remain denied in both profiles. Other artifact authorities never reach the public broker. Browser storage is denied **during execution**, independently of awaited teardown scrubbing.

For **sealed same-view GET companions only**, the protocol returns `Access-Control-Allow-Origin: null`, `Access-Control-Allow-Methods: GET` and `Vary: Origin`, with **no** `Access-Control-Allow-Credentials`. Module/font loads and JSON fetch use credentialless CORS; JSON fixtures explicitly use `credentials: 'omit'`. Serialized `Origin: null` is never authorization: the isolated session, native guest/frame binding, authority, exact admitted resource name and immutable version authorize access before headers are generated. Remote broker responses retain their own CORS policy; no broad remote ACAO is synthesized. Cookie/Authorization/Proxy-Authorization/Referer request fields and Set-Cookie response fields are removed.

Every served companion/document has strict extension-derived MIME, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-DNS-Prefetch-Control: off` and `Cache-Control: no-store`. Fonts/styles in the proof are fixed host-owned bytes, not CSS interpolated from an artifact or trusted app DOM.

The only preload is `src/preload/agent-artifact-data.ts`, never the app preload. It exposes only `window.clubhouse.data.get`, `set`, `delete`, `list` and `subscribe` (returning unsubscribe). Main assigns a document generation through a private native-frame handshake; target IDs/paths/tokens never enter page arguments. Preload validates keys (256 UTF-8 bytes), plain JSON (32 levels / 16,384 nodes / 256 KiB values / 512 KiB envelopes), dense arrays, forbidden prototype keys, rate (64 calls/second), concurrency (8) and subscribers (16) before IPC. Main independently validates and checks native WebContents, active main frame and document generation for every operation and reply. Notifications contain a coalesced revision/reset hint, never Electron event objects or full-store fanout. Reload/close/owner loss invalidates the old binding and callbacks.

An inert, script-disabled bootstrap verifies a distinct guest OS process before artifact bytes execute. Sandbox, context isolation and web security stay enabled, with Node integration disabled. Main monitors CPU/RSS/hang budgets independently of the guest and bounds the artifact session pool to four slots. Close awaits guest destruction, connection closure, all-type storage/cache/auth/resolver scrubbing and protocol removal; failed scrub permanently retires the slot.

`e2e/agent-artifact-sandbox-proof.spec.ts` is registered in hosted Validate's E2E shard list and asserts the pinned engine, combined companions/CORS/bridge behavior, first-script guards, live storage denials, native sender/generation fences, no-event notifications and hostile requests under both profiles. Unit tests are supporting evidence only. No local E2E observation is claimed. **Any combined Electron failure keeps rendering unavailable and returns to security/contract review; it never authorizes weakening this profile.**

The discriminating proof includes simultaneously live artifact and immutable-version authorities in both profiles, a native child frame captured inside a registered guest before retirement (with an accepted registered-main-frame control), and positive live notification delivery followed by queued/post-close notification suppression and operation refusal. A six-second bounded large/deep bridge flood runs concurrently with 100 ms main-process probes: every heartbeat must complete within 750 ms and progress gaps stay below 1 second. The guest must finish within its rate budgets or be retired by the independent guest budgets. Channels `agent-artifact:document`, `agent-artifact:data` and `agent-artifact:delta` are classified as proof-only/host-only in the IPC, remote parity and settings capability inventories; this grants no product or remote access.
