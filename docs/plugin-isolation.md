# Plugin Isolation Container Design Record

Tracks the container decision and API inventory for isolated community plugin execution (#4939), addressing shared-realm execution (#2080) and caller-supplied `pluginId` trust on plugin data IPC (#1682).

Built-in plugins remain first-party in-realm code. Community and marketplace plugins move to the isolated container described below without bumping the hash-locked plugin API versions (`0.7`, `0.8`, `0.9`).

## 1. Chosen container: per-plugin-origin out-of-process `<iframe>` (OOPIF)

Each isolated community plugin executes on its own origin under a dedicated standard, secure custom scheme:

```text
clubhouse-plugin-sandbox://<opaque-id>/
```

Each plugin has:
- One hidden **runtime frame** (`/runtime.html`) that loads the in-frame React + SDK bootstrap, runs `activate(ctx, api)`, and owns plugin module state.
- Zero or more **surface frames** (`/surface.html`) mounted into host UI slots (tabs, rail panels, custom settings, global dialogs, canvas widgets) on the **same** `clubhouse-plugin-sandbox://<opaque-id>` origin.

All main-process authority flows through a per-activation `MessagePort` held by `PluginBroker` in main, never through `window.clubhouse` or `ipcRenderer`.

## 2. How each isolation property is guaranteed

| Property | Mechanism | Verification |
|---|---|---|
| **Distinct OS PID** | Registering `clubhouse-plugin-sandbox` with `standard: true, secure: true` gives each plugin a distinct site/origin (`clubhouse-plugin-sandbox://<opaque-id>`). Chromium Site Isolation (`--site-per-process`) places each plugin origin in its own renderer OS process, separate from the app renderer (`file://` or dev `http://localhost`) and from other plugins. | Main checks `frame.osProcessId !== mainFrame.osProcessId` and distinct PIDs across two plugin origins (`e2e/plugin-isolation-probe.spec.ts` on Linux, macOS, Windows). |
| **No `window.clubhouse` or `require`** | App `BrowserWindow`s run with `nodeIntegration: false`, `nodeIntegrationInSubFrames: false`, and `contextIsolation: true`. `src/preload/index.ts` also gates `contextBridge.exposeInMainWorld('clubhouse', api)` behind `process.isMainFrame`. | Frame executes `typeof window.clubhouse === 'undefined'`, `typeof globalThis.require === 'undefined'`, and `typeof globalThis.process === 'undefined'`. |
| **No preload in subframes** | Electron only injects `webPreferences.preload` into subframes when `nodeIntegrationInSubFrames: true` is explicitly set. Keeping `nodeIntegrationInSubFrames: false` prevents preload execution and `ipcRenderer` availability in every `<iframe>`. (Note: popout `BrowserWindow` creation in `src/main/ipc/window-handlers.ts` relies on Electron's default `false`; Step 4 should set `nodeIntegrationInSubFrames: false` explicitly there too.) | Preload does not run in subframes; no bridge globals or IPC helpers exist inside runtime or surface frames. |
| **One-shot `MessagePort` relay** | Main creates `new MessageChannelMain()`, keeps `port1` bound to `pluginId` in `PluginBroker`, and transfers `port2` to the host renderer's `mainFrame` via `webContents.postMessage`. Because `contextBridge` cannot transfer a `MessagePort`, preload relays `port2` once to the host main world via `window.postMessage(..., '*', [port2])` (targetOrigin `'*'` is required because `file://` serializes as `'null'`; the host verifies `event.source === window`). The host immediately transfers `port2` once to the runtime iframe via `iframe.contentWindow.postMessage(..., 'clubhouse-plugin-sandbox://<opaque-id>', [port2])`. Exact targetOrigin prevents any other origin from receiving the port, transfer neuters the host's handle, and the runtime frame checks `event.source === window.parent` and latches only the first port. Subsequent traffic goes directly between the OOPIF and main over Mojo with identity bound to `port1`. | Probe mints a port bound to `'probe-plugin-a'`, relays it once `main -> preload -> host -> runtimeA`, and verifies echo round-trip returns `{ boundPluginId: 'probe-plugin-a' }`. |
| **Runtime-frame React rendering into same-origin sibling surface frames** | Runtime and surface frames for the same plugin share `clubhouse-plugin-sandbox://<opaque-id>`, so Chromium co-locates them in one OS process (`surfaceFrame.osProcessId === runtimeFrame.osProcessId`). Even though `window.parent` is cross-origin (`file://`), HTML §7.2.2 exposes indexed frame access (`window.parent[i]`). The runtime frame scans `window.parent[0..length-1]`, skips cross-origin siblings (which throw `SecurityError`), finds its same-origin surface frame, and renders into `surfaceDoc.getElementById('surface-root')` creating nodes via `root.ownerDocument` and attaching delegated listeners on `root` (matching React 19's `createRoot` / `createPortal` contract). | Probe proves `surfaceA.osProcessId === runtimeA.osProcessId`, cross-origin sibling (`probe-plugin-b`) throws `SecurityError`, and clicks inside `surfaceA` mutate module-level state in `runtimeA` and re-render into `surfaceA`. |
| **CSP response header enforcement** | Every `clubhouse-plugin-sandbox://` response carries an HTTP `Content-Security-Policy` response header (`PLUGIN_SANDBOX_CSP` in `src/main/plugin-protocol.ts`): `default-src 'self'; script-src 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`. Enforced at the network/protocol layer rather than via `<meta>`. | Probe verifies `eval()` throws, an appended inline `<script>` does not execute, `fetch('https://example.invalid/probe')` rejects, and `securitypolicyviolation` events fire. |

### Implementation notes discovered during the spike

1. **Host CSP `frame-src`**: `buildProductionCsp()` in `src/main/csp-nonce.ts` sets `default-src 'self' 'unsafe-inline' data:` without `frame-src`, so `frame-src` falls back to `default-src` and blocks `clubhouse-plugin-sandbox:` iframes unless allowed. In Step 1 this relaxation is strictly gated on the dormant E2E probe; Step 4 will add `frame-src 'self' clubhouse-plugin-sandbox:` when isolated mode ships.
2. **Host `will-frame-navigate` guard**: `applyWindowSecurityGuards()` in `src/main/window-security-guards.ts` currently calls `event.preventDefault()` on every non-main-frame `will-frame-navigate` event, which blocks initial `<iframe src="clubhouse-plugin-sandbox://...">` loads as well as later navigations. Step 4 must permit only main-registered initial sandbox URLs and continue denying all plugin-initiated navigations, redirects, popups, and external URLs.
3. **In-frame React 19 bundle**: React 19 no longer ships UMD browser builds (`node_modules/react/cjs/` only). Step 4 will bundle a small webpack in-frame bootstrap chunk (React 19 + `react-dom/client` + SDK proxy + import-map shims) served from `clubhouse-plugin-sandbox://` so plugin bare specifiers (`react`, `react-dom`, `react/jsx-runtime`) resolve cleanly inside the frame.
4. **Cross-frame portals and `instanceof`**: React 19 checks `node.nodeType` (not `instanceof HTMLElement`) and creates DOM nodes via `container.ownerDocument`, which works across same-origin frames. However, `createPortal(el, document.body)` from plugin code defaults to the hidden runtime frame's `document.body`; Step 7 should route plugin modal/popover portals to the active surface frame's `ownerDocument.body` or host dialog layer.

## 3. Fallback criteria for `<webview>`

Stay on OOPIF `<iframe>` unless one of the following objective triggers occurs:

1. **Process separation fails on any supported OS**: CI on Linux, macOS, or Windows observes `runtimeFrame.osProcessId === mainFrame.osProcessId`, or distinct plugin origins coalesce onto the same PID under normal CI load.
2. **Preload or bridge leakage**: `window.clubhouse`, `require`, `process`, or any preload side effect appears in a subframe on any supported OS or after an Electron upgrade.
3. **Port relay breakdown**: `MessagePort` transfer across `main -> preload -> host -> OOPIF` fails, drops messages, or cannot lock delivery to the exact plugin origin.
4. **Hard network/session isolation requirement**: A future network-permission tier requires a per-plugin `Electron.Session` (dedicated proxy, WebRTC policy, or isolated HTTP cache/cookie partition) that cannot be enforced on `defaultSession` + CSP alone.
5. **Cross-frame React instability**: If only cross-frame React rendering (events, focus, portals) proves fragile while OOPIF process isolation holds, first adopt the lighter fallback of **per-surface frames sharing state over an in-origin `MessageChannel`/`BroadcastChannel`** (and document the module-state caveat) before switching containers.

If triggers 1–4 require falling back to `<webview>`, follow the established HTML Preview guest architecture (`docs/html-preview-policy.md`, `src/main/services/html-preview-host.ts`): dedicated in-memory `Session`, explicit `will-attach-webview` preference hardening, no preload/Node/bridge, and main-side CPU/RSS/hang budgets. Trade-offs: stronger per-guest `WebContents`/`Session` boundary, at the cost of higher memory per plugin, harder inline layout/z-order integration, and roughly +2 agent-days across Issues 4 and 7.

## 4. Subframe and guest IPC sender shape (findings for Step 2: `assertHostSender`)

Step 2 adds a structural main-side `assertHostSender(event)` guard to host IPC handlers. Electron's `IpcMainEvent` / `IpcMainInvokeEvent` shapes differ sharply between OOPIF subframes and `<webview>` guests, so a single check is not enough:

| Sender kind | `event.sender.getType()` | `BrowserWindow.fromWebContents(event.sender)` | `event.senderFrame === event.sender.mainFrame` | `event.senderFrame.parent` | `event.senderFrame.osProcessId` |
|---|---|---|---|---|---|
| **App main window / popout main frame** (trusted) | `'window'` | non-null (`BrowserWindow`) | `true` | `null` | host renderer PID |
| **OOPIF `<iframe>` inside an app window** (untrusted) | `'window'` *(same `WebContents` as owner!)* | non-null *(same `BrowserWindow`!)* | `false` | `event.sender.mainFrame` (non-null) | distinct OOPIF PID |
| **`<webview>` guest** (Browser / HTML Preview, untrusted) | `'webview'` | `null` (`hostWebContents` is non-null) | `true` *(it is its own guest mainFrame!)* | `null` | distinct guest PID |
| **Detached / destroyed frame** (untrusted) | varies | varies | `event.senderFrame` is `null` | n/a | n/a |

**Required `assertHostSender(event)` invariants for Step 2:**
1. Reject if `!event.sender || event.sender.isDestroyed()` or `event.sender.getType() !== 'window'` or `BrowserWindow.fromWebContents(event.sender) === null` (blocks `<webview>` guests, DevTools, and non-window senders).
2. Reject if `!event.senderFrame || event.senderFrame !== event.sender.mainFrame` (blocks every OOPIF and same-process `<iframe>` subframe, plus detached frames; checking `event.sender` alone would miss OOPIFs because `webContents.fromFrame(subframe)` is the parent window's `WebContents`).
3. Verify `isAllowedNavigation(event.senderFrame.url, MAIN_WINDOW_WEBPACK_ENTRY)` (defense in depth confirming the main frame is still on the app entry document; works for both the main window and popout windows created in `src/main/ipc/window-handlers.ts`).

## 5. `PluginAPI` method inventory

The authoritative, machine-checked inventory for API `0.7`, `0.8`, and `0.9` lives in [`src/shared/plugin-isolation-inventory.ts`](../src/shared/plugin-isolation-inventory.ts), with unit tests in [`src/shared/plugin-isolation-inventory.test.ts`](../src/shared/plugin-isolation-inventory.test.ts) and [`src/renderer/plugins/plugin-isolation-inventory.test.ts`](../src/renderer/plugins/plugin-isolation-inventory.test.ts).

- **Compile-time check**: `PLUGIN_ISOLATION_INVENTORY` is typed against a mapped `PluginApiMemberKey` derived directly from `PluginAPI` in `src/shared/plugin-types.ts`, so adding any namespace or member fails `typecheck` until classified.
- **Runtime check**: `plugin-isolation-inventory.test.ts` constructs `createPluginAPI()` for API `0.7`, `0.8`, and `0.9` (plus `workspace.forPlugin()`, `workspace.forProject()`, and `files.forRoot()` sub-handles) and fails if any runtime key is unclassified or stale.
- **Five routes**:
  - `broker-main`: main-process services authenticated by port identity (`storage.*`, `project` file ops, `files.*`, `workspace.*`, `git.*`, `terminal.*` I/O, `process.exec`, `agentConfig.*`, `logging.*`, `sounds.*`, `settings.set`, `ui.openExternalUrl`, `agents` provider/session queries, `annex.*`).
  - `broker-host`: main attaches `pluginId` and forwards to host renderer state, host modal dialogs, or host-owned slot overlays (`ui.showNotice`/`showError`/`showConfirm`/`showInput`/`showApprovalDialog`, `commands.*` mutations, `events.on`, `agents` lifecycle mutations, `navigation.*`, `badges.*`, `canvas.registerWidgetType`, `window.setTitle`/`resetTitle`, host widget overlays `AgentTerminal`/`AgentView`/`SleepingAgent`/`QuickAgentGhost`/`PopoutPlaceholder`/`ShellTerminal`).
  - `read-model`: synchronous getters, readonly metadata, and reactive hooks/subscriptions backed by permission-scoped snapshots pushed from the host (`projects.*`, `project.{projectPath,projectId}`, `files.dataDir`, `workspace.root`, `settings.{get,getAll,onChange}`, `agents.{list,listCompleted,getDetailedStatus,listOrchestrators,onStatusChange,onAnyChange}`, `commands.getBinding`, `theme.*`, `canvas.queryWidgets`, `window.{getTitle,usePopoutState}`, `context.*`).
  - `in-frame`: pure presentational components reimplemented inside the frame (`ui.EmptyState`, `widgets.AgentAvatar`).
  - `removed`: compatibility stubs that reject or no-op in-frame with no broker handler (`mcp.*`, `agents.{spawnCompanion,getCompanionStatus,getCompanionWorkspace}`, `agentConfig.registerAgentTemplate`, and API 0.7/0.8 `hub`).
- **Human-only approvals invariant**: No broker method answers agent or tool approval prompts; `ui.showConfirm`, `ui.showInput`, and `ui.showApprovalDialog` render in the host modal layer above all plugin frames and resolve only from trusted host interaction.

## 6. Host-state APIs and read-models (step 6)

Dormant behind the same gates as steps 3–5. In-process (built-in and legacy) plugins are unchanged.

- **Main** (`src/main/services/plugin-broker-host.ts`) registers the `broker-host` methods (`ui` notices and dialogs, `commands.*`, `events.on`/`off`, `navigation.*`, `badges.*`, `window.setTitle`/`resetTitle`) with strict allow-list params, and the `broker-main` methods `logging.*` and `sounds.*`. `PluginBroker` stamps `pluginId`/`projectId` from the port binding; unknown params (including any `pluginId`) are dropped before forwarding.
- **Host** (`src/renderer/plugins/isolation/host-forwarder.ts`) answers forwarded requests by the stamped identity only:
  - Notices and errors render as host toasts labeled `Plugin <pluginId> (<name>)`: the validated ID comes first and the name is stripped of `()[]:` and control characters and capped at 40 characters. At most 3 per plugin show at once, counted by an owner tag on the toast, not by its text.
  - `showConfirm`, `showInput` and `showApprovalDialog` use the host dialogs with `trustedOnly`, so only a real click or key press answers them; a synthetic event leaves them open. Tearing down the frame closes them unanswered.
  - Commands are registered as `${pluginId}:${commandId}`. Command IDs cannot contain `:`, and `commands.execute` only runs the caller's own namespace (no raw-ID fallback), so a plugin cannot register, run, unregister or clear another plugin's command. Running a command (palette, hotkey or `execute`) invokes the handler inside the plugin's frame.
  - `events.on` relays host plugin-bus events into the frame.
- **Read-models** (`src/renderer/plugins/isolation/read-model.ts`) are built with the same in-process getters, then filtered by permission (`projects`, `agents`, `commands`, `theme`; the title is always available). A parent permission never satisfies a child. The bootstrap snapshot carries the initial values and only changed fields are pushed afterwards.
- **Theme**: the host theme's CSS variables are pushed into each frame and applied to its root (sanitized to `--name` properties with bounded values). Like in-process plugins, which read them from the document, they need no permission; `api.theme.*` still needs `theme`.
