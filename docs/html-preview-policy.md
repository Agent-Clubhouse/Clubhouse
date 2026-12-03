# HTML Source / Preview policy

Desktop #3634 (Part of #4086), coordinated with Clubhouse-Go #764.

## Views and source

Files, Canvas File Viewer, and the shared chat/read-only preview body recognize `.html` and `.htm` case-insensitively. They use the existing **Preview / Source** labels. Source is the exact loaded text, displayed as text in the existing editor with its existing edit/read-only rules. A line/column target starts in Source. Preview represents the loaded/saved snapshot, not an unsaved editor buffer; switching modes does not save or run it. Markdown behavior is unchanged. Received-artifact previews are excluded (#4303).

## Default boundary

HTML is never inserted into the privileged app document, evaluated, or passed to a Browser webview. Parse/filter it as data without browser DOM parsing, then place only the filtered result in an `iframe` `srcdoc` document with an empty `sandbox` attribute. Never include `allow-scripts`, `allow-same-origin`, forms, popups, downloads, or navigation allowances. The frame has an opaque origin, no app preload/bridge, and no cookies/storage access.

The document begins with a trusted CSP before any file content: `default-src 'none'; script-src 'none'; style-src 'none'; img-src 'none'; font-src 'none'; media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`. No external stylesheet, image, font, media, fetch, websocket, worker, embedded document, or local companion resource is loaded. Referrer policy is `no-referrer`. No network or file base is assigned.

Filtering preserves a small HTML formatting allowlist and plain text. Remove scripts, event handlers, forms/controls, links' navigation attributes, refresh/base metadata, embedded documents/plugins, SVG/MathML, resource URLs (including CSS companion resources), and custom elements. Remove untrusted CSP/metadata. Defense is cumulative: filtering, sandbox, CSP, and app-window subframe navigation blocking. No navigation is handed to the system browser from this preview.

## Person-controlled relaxation

The sole relaxation is **Allow inline styles**, clicked by the person in the current preview. Default is off. It permits only inline style attributes and inline `<style>` content via `style-src 'unsafe-inline'`. This makes saved self-contained page layout useful while every resource directive remains `'none'`; CSS `@import` and `url(...)` cannot load anything. Scripts, network, embedded images (including data images), forms, navigation, downloads, storage and companion resources stay blocked. Web images and script execution are not offered in this first implementation.

The control is identical for local and Annex files; there is no remote-only gate. It is never persisted to settings or metadata. Reset when the file/view identity changes or the preview is closed/reopened; changing Source/Preview may reset it too. No Browser read/act grants, Browser settings changes, or relaxation of the local-file webview guard.

## Unavailable and limits

If isolation support is missing, parsing fails, a bounded rendering limit is exceeded, or the frame cannot load, show the reason and keep Source available. Never fall back to unsandboxed or app-document HTML. Preview may omit unsupported elements and resources; say so visibly. Files remain under their existing authorization, read and size policies. Preview's own parsing/tree bounds are additional rendering limits and never modify Source.

## Proof fixtures

- Case variants `.html`, `.HTML`, `.htm`, `.HtM` on every surface; exact Source with Unicode, entities, CRLF, comments and script text; line/column targets; edit/read-only behavior; saved snapshot wording.
- Safe headings, paragraphs, tables and lists render in the child frame. The app document receives no file markup.
- Inline/external/module scripts, event handlers, `javascript:` URLs, SVG/MathML and custom elements never survive filtering or gain execution; `sandbox` is empty in every mode.
- `<form>`, input/button/image submit, `action`/`formaction`; anchors/areas with `_self`, `_top`, `_blank`, `ping`, `download`; meta refresh and base; iframe/object/embed. No submit, navigation, popup or download is possible. App-window subframe navigation is blocked without opening an external browser.
- Images/srcset/picture/source, CSS imports and URLs, fonts, audio/video, fetch/WebSocket/worker and companion references across `https:`, `http:`, loopback, `file:`, relative, protocol-relative, `data:` and `blob:`: denied by filtering and/or CSP. Nothing resolves against the host or receiving desktop.
- Cookies/localStorage/IndexedDB and parent/bridge access: opaque origin plus script denial, no same-origin or script sandbox token, no preload in subframes. No message listener grants frame content app capabilities.
- The inline-style opt-in changes only the style policy and retained inline styling. Every other blocked capability remains blocked. New file identity, tab/view recreation, and close/reopen reset the toggle.
- Unsupported sandbox/srcdoc, parser failure and rendering bounds show an unavailable reason with usable Source.

Component/unit tests lock the document builder, permissions, per-view state and source behavior. Browser-engine enforcement belongs in an existing CI E2E job; no local E2E run is required or claimed. One independent security review is required before merge.

References: [HTML sandbox/srcdoc](https://html.spec.whatwg.org/multipage/iframe-embed-object.html), [CSP Level 3](https://www.w3.org/TR/CSP/), [Electron navigation events](https://www.electronjs.org/docs/latest/api/web-contents/), [parse5 parser/serializer](https://parse5.js.org/).
