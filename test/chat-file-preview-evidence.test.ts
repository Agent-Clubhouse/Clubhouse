// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import type { Page } from '@playwright/test';
import { installFilePreviewEvidence, readFilePreviewEvidence, removeFilePreviewEvidence } from '../e2e/chat-rich/file-preview-evidence';

// Run the browser-side observer against a fixture DOM, without launching an app.
const page = { evaluate: async (run: () => unknown) => run() } as unknown as Page;
afterEach(async () => { await removeFilePreviewEvidence(page); document.body.replaceChildren(); });

it('records open, outside scroll and close without retaining DOM contents', async () => {
  await installFilePreviewEvidence(page);
  document.body.innerHTML = '<div data-testid="chat-command-card"><pre><button data-chat-file="text" data-chat-path="PRIVATE-PATH">PRIVATE-TEXT</button></pre></div>';
  document.querySelector('button')!.click();
  window.dispatchEvent(new Event('scroll'));
  const preview = document.createElement('div'); preview.dataset.testid = 'chat-file-preview';
  preview.innerHTML = '<div data-testid="chat-file-preview-text">PRIVATE-BYTES</div>'; document.body.append(preview);
  await Promise.resolve();
  window.dispatchEvent(new Event('scroll'));
  preview.remove(); await Promise.resolve(); window.dispatchEvent(new Event('scroll'));
  const evidence = await readFilePreviewEvidence(page);
  expect(evidence).toEqual({ chip_clicked: true, preview_opened: true, preview_closed: true, preview_present: false, text_preview_seen: true,
    scroll_before_open: true, scroll_while_open: true, scroll_after_close: true, outside_pointer_while_open: false });
  expect(JSON.stringify(evidence)).not.toContain('PRIVATE');
});
it('observes a transient preview and ignores scroll within a preview', async () => {
  await installFilePreviewEvidence(page);
  const preview = document.createElement('div'); preview.dataset.testid = 'chat-file-preview'; document.body.append(preview);
  preview.dispatchEvent(new Event('scroll')); preview.remove(); await Promise.resolve();
  expect(await readFilePreviewEvidence(page)).toMatchObject({ preview_opened: true, preview_closed: true, scroll_while_open: false });
});
it('cleans up listeners and bounds unavailable evidence', async () => {
  await installFilePreviewEvidence(page); await removeFilePreviewEvidence(page);
  expect(await readFilePreviewEvidence(page)).toEqual({ collection: 'unavailable' });
});
it('does not forward renderer errors into evidence or cleanup failures', async () => {
  const unavailable = { evaluate: async () => { throw new Error('PRIVATE-PATH-AND-RESPONSE'); } } as unknown as Page;
  await expect(installFilePreviewEvidence(unavailable)).resolves.toBeUndefined();
  expect(await readFilePreviewEvidence(unavailable)).toEqual({ collection: 'unavailable' });
  await expect(removeFilePreviewEvidence(unavailable)).resolves.toBeUndefined();
});
