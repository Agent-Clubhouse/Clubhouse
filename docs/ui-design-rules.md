# UI design rules

Standing visual design rules for Clubhouse Desktop. They apply to every change to `src/renderer/`, whether a person or an agent writes it.

## Chat colors

Choose `colors.emphasis` by eye for every built-in theme. Use a full six-digit hex color. Keep a single-color theme in its own family, like deep pink for Cherry Blossom or violet for Wisteria. For a mixed theme, pick a characteristic palette color and explain why it fits. Mocha’s mauve syntax keywords, for example, work alongside its blue links. Adjust lightness for contrast.

- Use `--ctp-emphasis` for bold text, headings, table headers, ordered and unordered markers, queue positions and diff line numbers. In CSS use `rgb(var(--ctp-emphasis, var(--ctp-text)))`. In components use `text-ctp-emphasis`. Keep the rest of a list item in its normal text color.
- Keep links underlined, including bold links and links in tool output. Keep body text and the **Needs you** callout in their existing colors. Within the callout, bold text and links follow the body text.
- Give every chat color a first-paint default in `:root` and resolve it from the current palette in both the window and scoped zones. Older themes may omit emphasis. Use `completeThemePalette` to derive it from their own colors before applying, caching or sending the palette.
- Check the backgrounds the user actually sees. A Canvas zone and a window with gradients off use solid surfaces. Update a zone's variables in place so loading or removing a theme pack preserves focus and unsent text.
- Check at least 4.5:1 contrast on the base, mantle, crust, sent prompt, gradient stops and intermediate colors, and on tinted backgrounds. Keep emphasis visibly distinct from body text. `themes.test.ts` checks the hue against the palette role, with a 10° tolerance, and requires at least 40 RGB units of separation from body text.

For plugin backgrounds, use a single gradient with 2–128 stops and at most 8,192 characters. Prefer a linear gradient with a direction or angle and percentage positions. Use hex, numeric RGB or RGBA, the 16 basic CSS color names or `transparent`. The contrast check composites alpha over the base and bounds sRGB colors between stops. If the whole list cannot be read, including unsupported syntax such as CSS variables or multiple layers, desktop and Annex both drop the background and resolve highlights against the solid palette. Keep the original palette choices available when switching gradients off.

Review the same reply with gradients on and off. Compare bold text, a heading, numbers, bullets, an underlined link and a **Needs you** box in every light and dark theme. The automated checks catch missing tokens and color drift. A person still chooses which color represents each palette.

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
