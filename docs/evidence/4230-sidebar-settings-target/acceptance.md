# Sidebar remote settings destination

Fixes #4230.

The existing Computer settings entry visibly names its remote destination as Settings on <computer> before opening. The same full text is its accessible name and title; long names fit the sidebar with visual truncation. An offline/pairing-unavailable target is labelled unavailable. A missing target has a disabled Remote computer unavailable entry and no local fallback.

The entry label follows its actual satelliteId, independently of an already-open modal's captured satelliteId. The existing modal, drafts, receipts, grants and request flow remain unchanged. Show remains a list-only filter. Opening the local Dispatcher does not clear or reinterpret the prior remote project/agent context. Classic dashboard routing is unchanged.

Composed tests render the real ChromeBody and ChromeSidebar (pane contents are fixtures), then follow All computers -> remote agent -> local Dispatcher. They assert visible/accessibility destination before opening, matching modal title and read host, Show filtering without retargeting, explicit selected-host switching, saved remote selection, real sidebar collapse/expand, and offline indication. Host-control regressions cover missing targets, no local fallback, and a captured modal/draft surviving a sidebar target change.

Gated test counts, typecheck, lint and exact head are reported in the PR. Light self-review checks the presentation-only change and preservation of host IDs and mutations. No protocol, native writer, authority, inventory or parity-baseline change is introduced.

Live paired-desktop acceptance on this implementation head remains deferred. The composed fixture verifies the source-derived navigation and read destination without using private machines, a real host write or a running provider. The original screenshot's exact navigation remains unverified, and this fix makes no claim of wrong-computer writes or data loss.
