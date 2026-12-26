import { expect, it } from 'vitest';
import { isHtmlFile } from './html-preview';

it('selects HTML previews by the final filename suffix, including mixed-case Windows paths', () => {
  for (const file of ['C:\\docs\\draft.v2.HtM', '/work/my page.HTML']) {
    expect(isHtmlFile(file), file).toBe(true);
  }
  for (const file of ['/work/page.html/readme', 'nothtml', 'page.html#section', 'page.htm?x=1', 'page.html ']) {
    expect(isHtmlFile(file), file).toBe(false);
  }
});
