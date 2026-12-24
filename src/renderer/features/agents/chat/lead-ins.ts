/**
 * Labels in rendered chat markdown: bold text that opens a paragraph or list
 * item ("**Changed:** ..."). CSS alone can't find them, because
 * `strong:first-child` also matches bold with plain text before it. This reads
 * the sanitized DOM and only adds classes, which index.css styles.
 */

/** Bold text that opens a paragraph or list item. */
export const LEAD_IN_CLASS = 'chat-lead-in';
/** A paragraph that is only a label, so it heads what follows. */
export const SECTION_LABEL_CLASS = 'chat-section-label';
/** A paragraph labeled "Needs you". */
export const NEEDS_YOU_CLASS = 'chat-needs-you';

const NEEDS_YOU = /^needs\s+you\s*:?$/i;

/** Whether nothing but whitespace, or a task list's checkbox, comes before `node` in its parent. */
function opensParent(node: Node): boolean {
  for (let prev = node.previousSibling; prev; prev = prev.previousSibling) {
    const skipped = prev.nodeName === 'INPUT' || (prev.nodeType === Node.TEXT_NODE && !prev.textContent?.trim());
    if (!skipped) return false;
  }
  return true;
}

/** Tag the labels under `root`. Safe to run again on the same DOM. */
export function tagLeadIns(root: HTMLElement): void {
  for (const strong of root.querySelectorAll('p > strong, li > strong')) {
    const label = strong.textContent?.trim();
    if (!label || !opensParent(strong)) continue;
    strong.classList.add(LEAD_IN_CLASS);
    const parent = strong.parentElement!;
    // A list item's own paragraph only means the list has blank lines in it, so it is styled like any other item.
    if (parent.tagName !== 'P' || parent.closest('li')) continue;
    if (NEEDS_YOU.test(label)) parent.classList.add(NEEDS_YOU_CLASS);
    else if (/^:?$/.test(parent.textContent!.trim().slice(label.length)) && !parent.querySelector('img')) parent.classList.add(SECTION_LABEL_CLASS);
  }
}
