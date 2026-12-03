# Shared HTML Preview fixtures (policy v2)

Desktop #3634 / Clubhouse-Go #764. `manifest.json` lists each page, default-mode and remote-enabled expectations, pinned public CDN dependencies and screenshot requirements.

The four acceptance pages are a CDN chart, web-font/remote-image page, fully inline report, and a synthetic agent-generated dashboard. Their HTML is otherwise self-contained; remote dependencies are intentional and explicit. No credentials, user data, local files or live app APIs are used.

Hostile endpoints use reserved `*.html-preview-test.invalid` names and synthetic payloads. The busy-loop page deliberately never yields. The memory fixture commits 8 MiB every 50 ms, with an independent 384 MiB / 8-second safety cap if the product guard fails. **Never render these hostile pages in the app document or a same-process iframe.** Reading, checking in or copying them is inert.

Run the pages only in an isolated test renderer with native network/navigation/process instrumentation. Page markers are not proof of enforcement. Verify opaque origin and bridge absence independently; record network/DNS attempts, nav/popup/download decisions, budget retirement and continued app responsiveness. The default and remote-enabled modes have the same hostile-case denial expectations.

CI produces screenshots for a–d in both modes plus expected-versus-actual notes. Actual observations are deliberately not pre-filled as successes. Desktop runs no local E2E; Go applies its approved platform mapping and separate security review.
