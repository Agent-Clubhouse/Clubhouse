# UI design rules

Standing visual design rules for Clubhouse Desktop. They apply to every change to `src/renderer/`, whether a person or an agent writes it.

## No left accent stripes

Do not mark a rounded card, list row, callout, or panel with a thick or colored stripe on its left edge. This covers every way of drawing one:

- a thick left border (`border-l-2`, `border-l-4`, `border-left: 3px solid …`, `borderLeft`, and their `border-inline-start` forms)
- a left-edge inset shadow (`inset 3px 0 …`)
- a thin vertical bar drawn with a pseudo-element, `<div>`, or `<span>`

To show state, identity, or severity, use one of these instead:

- a uniform 1px border on all sides
- a subtle background or surface tint
- clear typography, a badge, or an 8px dot (`w-2 h-2 rounded-full`)

`NoticeCard.tsx` and `ToastContainer.tsx` are good examples.

## Exceptions

These are not card accents and stay as they are:

- unrounded markdown `<blockquote>` rules
- code-diff gutters (`MonacoEditor.ts`)
- CSS triangle arrows (`welcome-tour.css`)
- 1px dividers between panels, columns, and the halves of a split button
- 1px unrounded tree and thread indentation guides (`border-l border-surface-1`)

## Enforcement

`src/renderer/components/UiDesignRules.structural.test.ts` scans the renderer source and fails on these patterns. It cannot recognize every way of drawing a stripe (a colored 1px border on a card, for example), so review still applies. A new exception needs an entry in the test's allowlist with the reason it is not a card accent.
