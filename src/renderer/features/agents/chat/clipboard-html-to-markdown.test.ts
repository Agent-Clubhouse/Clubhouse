import { describe, expect, it, vi } from 'vitest';
import {
  MAX_CLIPBOARD_DOM_DEPTH,
  MAX_CLIPBOARD_DOM_NODES,
  MAX_CLIPBOARD_HTML_CHARS,
  clipboardHtmlToMarkdown,
  clipboardHtmlToPlainText,
  clipboardPasteText,
  sanitizeClipboardHref,
} from './clipboard-html-to-markdown';

describe('sanitizeClipboardHref', () => {
  it.each([
    ['https://example.com/docs', 'https://example.com/docs'],
    ['  http://example.com/a?x=1&y=2#top  ', 'http://example.com/a?x=1&y=2#top'],
    ['mailto:team@example.com', 'mailto:team@example.com'],
    ['https://en.wikipedia.org/wiki/Markdown_(markup)', 'https://en.wikipedia.org/wiki/Markdown_%28markup%29'],
    ['https://example.com/path with spaces/doc', 'https://example.com/path%20with%20spaces/doc'],
    ['https://example.com/a\u00A0b\u3000c', 'https://example.com/a%C2%A0b%E3%80%80c'],
  ])('accepts safe destination %s', (input, expected) => {
    expect(sanitizeClipboardHref(input)).toBe(expected);
  });

  it.each([
    '',
    '   ',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    '  javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'java\rscript:alert(1)',
    '\u0000javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://example.com/123',
    '//evil.example/phish',
    '/relative/path',
    '#anchor-only',
    'mailto:',
    'mailto:   ',
    'https://',
    'http:example.com',
    'https:example.com',
    'http:/example.com',
  ])('rejects unsafe or non-allowlisted href %j', (input) => {
    expect(sanitizeClipboardHref(input)).toBeNull();
  });
});

describe('Apple Notes and inline formatting conversion', () => {
  it('converts headings, bold, italic, strikethrough, and inline CSS styles', () => {
    const html = [
      '<h1>Release Notes</h1>',
      '<h3>Highlights</h3>',
      '<p><b>Bold</b>, <strong>strong</strong>, <i>italic</i>, <em>em</em>, <s>strike</s>, <del>del</del>, <strike>old</strike>.</p>',
      '<p><span style="font-weight: 700">Weight700</span> and <span style="font-weight: 600">Weight600</span> and <span style="font-weight: 500">Weight500</span> and <span style="font-style: oblique">oblique</span> and <span style="text-decoration-line: underline line-through">crossed</span>.</p>',
    ].join('');
    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe([
      '# Release Notes',
      '',
      '### Highlights',
      '',
      '**Bold**, **strong**, *italic*, *em*, ~~strike~~, ~~del~~, ~~old~~.',
      '',
      '**Weight700** and **Weight600** and Weight500 and *oblique* and ~~crossed~~.',
    ].join('\n'));
  });

  it('respects explicit inline style resets inside formatted ancestors', () => {
    const html = '<p><strong>Important <span style="font-weight: normal">plain</span> end</strong> and <em>slanted <span style="font-style: normal">upright</span></em> and <s>old <span style="text-decoration: none">kept</span></s></p>';
    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe(
      '**Important** plain **end** and *slanted* upright and ~~old~~ kept',
    );
  });

  it('hoists boundary whitespace outside inline formatting markers', () => {
    const html = '<p>before<b> bold </b>after and <i> italic </i>done</p>';
    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe(
      'before **bold** after and *italic* done',
    );
  });

  it('merges fragmented spans with identical styling without double markers', () => {
    const html = '<p><span style="font-weight:700">He</span><span style="font-weight:700">llo </span><span style="font-weight:700">world</span></p>';
    expect(clipboardPasteText({ html, plainText: 'Hello world' })).toBe('**Hello world**');
  });

  it('handles Apple Notes div lines, blank spacers, and direct-child nested lists', () => {
    const html = [
      '<div><b>Sprint Plan</b></div>',
      '<div><br></div>',
      '<div>First line</div>',
      '<div>Second line</div>',
      '<div><br></div>',
      '<ul>',
      '  <li>Parent item</li>',
      '  <ul>',
      '    <li>Child item</li>',
      '    <ul>',
      '      <li>Grandchild item</li>',
      '    </ul>',
      '  </ul>',
      '  <li>Second parent</li>',
      '</ul>',
    ].join('');
    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe([
      '**Sprint Plan**',
      '',
      'First line',
      'Second line',
      '',
      '- Parent item',
      '  - Child item',
      '    - Grandchild item',
      '- Second parent',
    ].join('\n'));
  });

  it('preserves ordered lists, start attribute, and standard nested lists', () => {
    const html = '<ol start="3"><li>Third<ul><li>Sub bullet</li></ul></li><li>Fourth</li></ol>';
    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe([
      '3. Third',
      '  - Sub bullet',
      '4. Fourth',
    ].join('\n'));
  });
});

describe('Microsoft Word and Google Docs paste conversion', () => {
  it('extracts CF_HTML StartFragment/EndFragment, drops Word style/XML junk, and converts tables', () => {
    const html = [
      'Version:0.9\r\nStartHTML:00000097\r\nEndHTML:00000999\r\n',
      '<html xmlns:o="urn:schemas-microsoft-com:office:office">',
      '<head><style>p.MsoNormal { margin: 0; font-family: Calibri; }</style></head>',
      '<body>',
      '<!--StartFragment-->',
      '<p class="MsoNormal">Review&nbsp;<a href="https://example.com/spec">the&nbsp;spec</a><o:p>&nbsp;</o:p></p>',
      '<table class="MsoTableGrid">',
      '  <thead><tr><th style="font-weight:bold">Service</th><th>Owner | Team</th></tr></thead>',
      '  <tbody>',
      '    <tr><td><p class="MsoNormal">API<o:p>&nbsp;</o:p></p></td><td><p>Core<br>Platform</p></td></tr>',
      '    <tr><td>Worker</td></tr>',
      '  </tbody>',
      '</table>',
      '<!--EndFragment-->',
      '</body></html>',
    ].join('');

    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe([
      'Review [the spec](https://example.com/spec)',
      '',
      '| Service | Owner \\| Team |',
      '| --- | --- |',
      '| API | Core Platform |',
      '| Worker |  |',
    ].join('\n'));
  });

  it('degrades single-column layout tables and nested tables cleanly to readable lines', () => {
    const layoutHtml = '<table><tbody><tr><td><b>First</b></td></tr><tr><td>Second</td></tr></tbody></table>';
    expect(clipboardPasteText({ html: layoutHtml, plainText: 'fallback' })).toBe('**First**\nSecond');

    const nestedHtml = '<table><tr><td><b>Outer</b></td><td><table><tr><td>Inner</td></tr></table></td></tr></table>';
    expect(clipboardPasteText({ html: nestedHtml, plainText: 'fallback' })).toBe('**Outer**\n\nInner');
  });

  it('ignores Google Docs non-bold <b> wrapper while keeping real emphasis and links', () => {
    const html = [
      '<meta charset="utf-8">',
      '<b style="font-weight:normal;" id="docs-internal-guid-12345">',
      '<p dir="ltr">',
      '<span style="font-weight:400;">Ship the </span>',
      '<span style="font-weight:700;">migration</span>',
      '<span style="font-weight:400;"> with </span>',
      '<span style="font-style:italic;font-weight:400;">zero downtime</span>',
      '<span style="font-weight:400;"> per </span>',
      '<a href="https://docs.example.com/runbook"><span style="font-weight:400;text-decoration:underline;">runbook</span></a>',
      '<span style="font-weight:400;">.</span>',
      '</p>',
      '</b>',
    ].join('');

    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe(
      'Ship the **migration** with *zero downtime* per [runbook](https://docs.example.com/runbook).',
    );
  });

  it('ignores Google Docs non-bold <b> wrapper for inline-only fragments too', () => {
    const html = '<b style="font-weight:normal;"><span style="font-weight:400;">plain </span><span style="font-weight:700;">bold</span></b>';
    expect(clipboardPasteText({ html, plainText: 'plain bold' })).toBe('plain **bold**');
  });
});

describe('Web, Slack, code blocks, quotes, and dividers', () => {
  it('converts links, bare URLs, inline code with backticks, fenced code blocks, nested blockquotes, and hr', () => {
    const html = [
      '<p>See <a href="https://example.com/docs">Docs</a> and <a href="https://example.com/raw">https://example.com/raw</a> and <a href="mailto:ops@example.com">Ops</a>.</p>',
      '<p>Run <code>npm test</code> or <code>echo `ok`</code>.</p>',
      '<pre><code class="language-ts">function greet(name: string) {\n  return `hi ${name}`;\n}\n</code></pre>',
      '<blockquote><p>Outer quote</p><blockquote><p>Nested quote</p></blockquote></blockquote>',
      '<hr>',
      '<p>Done</p>',
    ].join('');

    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe([
      'See [Docs](https://example.com/docs) and https://example.com/raw and [Ops](mailto:ops@example.com).',
      '',
      'Run `npm test` or `` echo `ok` ``.',
      '',
      '```ts',
      'function greet(name: string) {',
      '  return `hi ${name}`;',
      '}',
      '```',
      '',
      '> Outer quote',
      '>',
      '> > Nested quote',
      '',
      '---',
      '',
      'Done',
    ].join('\n'));
  });

  it('uses a longer fence when code inside <pre> contains triple backticks', () => {
    const html = '<pre data-language="markdown">```js\nconsole.log(1);\n```</pre>';
    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe([
      '````markdown',
      '```js',
      'console.log(1);',
      '```',
      '````',
    ].join('\n'));
  });

  it('handles bold/italic wrapping links and links wrapping bold cleanly', () => {
    const html = '<p><strong><a href="https://example.com/a">A</a></strong> and <a href="https://example.com/b"><strong>B</strong></a> and <strong><a href="https://example.com/c" style="font-weight:normal">C</a></strong></p>';
    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe(
      '**[A](https://example.com/a)** and [**B**](https://example.com/b) and [C](https://example.com/c)',
    );
  });

  it('escapes square brackets inside link labels without escaping ordinary text', () => {
    const html = '<p>Array arr[0] in <a href="https://example.com/rfc">RFC [42]</a></p>';
    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe(
      'Array arr[0] in [RFC \\[42\\]](https://example.com/rfc)',
    );
  });
});

describe('VS Code, terminal, and plain-text preservation', () => {
  it('returns plainText verbatim for VS Code syntax-highlighted HTML even when keywords have bold/italic styles', () => {
    const plainText = 'const greeting = "hello_world";\n// comment *not italic*\nexport default greeting;';
    const html = [
      '<meta charset="utf-8">',
      '<div style="color: #d4d4d4;background-color: #1e1e1e;font-family: Menlo, Monaco, \'Courier New\', monospace;font-weight: normal;font-size: 12px;line-height: 18px;white-space: pre;">',
      '  <div><span style="color: #569cd6;font-weight: bold;">const</span><span style="color: #d4d4d4;"> greeting = </span><span style="color: #ce9178;">"hello_world"</span><span style="color: #d4d4d4;">;</span></div>',
      '  <div><span style="color: #6a9955;font-style: italic;">// comment *not italic*</span></div>',
      '  <div><span style="color: #c586c0;font-weight: bold;">export</span><span style="color: #d4d4d4;"> </span><span style="color: #c586c0;">default</span><span style="color: #d4d4d4;"> greeting;</span></div>',
      '</div>',
    ].join('');

    expect(clipboardHtmlToMarkdown(html, plainText)).toBeNull();
    expect(clipboardPasteText({ html, plainText })).toBe(plainText);
  });

  it('returns plainText verbatim for JetBrains/terminal monospace colored HTML', () => {
    const plainText = 'git status --short\nM src/app.ts';
    const html = '<pre style="font-family: \'JetBrains Mono\', monospace; color: #eee; background-color: #111;"><span style="color: #7ec699; font-weight: bold;">git</span> status --short\n<span style="color: #e2777a;">M</span> src/app.ts</pre>';
    expect(clipboardPasteText({ html, plainText })).toBe(plainText);
  });

  it('returns plainText verbatim when HTML adds zero semantic formatting', () => {
    const plainText = 'foo_bar_baz * a * b # not_heading\n**existing markdown** arr[0]';
    const html = '<meta charset="utf-8"><div style="color: rgb(30, 30, 30); font-size: 14px;"><span>foo_bar_baz * a * b # not_heading</span><br><span>**existing markdown** arr[0]</span></div>';
    expect(clipboardHtmlToMarkdown(html, plainText)).toBeNull();
    expect(clipboardPasteText({ html, plainText })).toBe(plainText);
  });

  it('preserves plain-text-only clipboard input verbatim and respects asPlainText', () => {
    const plain = 'plain_text *literal* # keep';
    expect(clipboardPasteText({ plainText: plain })).toBe(plain);
    expect(clipboardPasteText({
      html: '<h1>Heading</h1><p><strong>Bold</strong></p>',
      plainText: plain,
      asPlainText: true,
    })).toBe(plain);
  });

  it('extracts inert plain text when asPlainText is true and clipboard only has HTML', () => {
    expect(clipboardPasteText({
      html: '<h1>Title</h1><p><strong>Bold</strong></p><script>bad()</script>',
      plainText: '',
      asPlainText: true,
    })).toBe('Title\nBold');
  });
});

describe('Security, sanitization, and DoS bounds', () => {
  it('strips scripts, styles, iframes, svgs, templates, objects, media, and remote/data images', () => {
    const html = [
      '<head><title>Hidden</title><style>body{color:red}</style><link rel="stylesheet" href="https://evil.test/a.css"></head>',
      '<script>window.pwned = true;</script>',
      '<noscript>no script</noscript>',
      '<template><p>template secret</p></template>',
      '<iframe src="https://evil.test/frame">frame</iframe>',
      '<object data="x">obj</object>',
      '<embed src="x">',
      '<svg onload="alert(1)"><text>svg text</text></svg>',
      '<audio src="https://evil.test/a.mp3">audio</audio>',
      '<video src="https://evil.test/v.mp4">video</video>',
      '<canvas>canvas</canvas>',
      '<p><strong>Safe</strong> text<img src="https://evil.test/pixel.png" alt="tracker" onerror="alert(1)"><img src="data:image/png;base64,AAAA"></p>',
    ].join('');

    expect(clipboardPasteText({ html, plainText: 'Safe text' })).toBe('**Safe** text');
  });

  it('strips unsafe link schemes including HTML-entity-encoded and control-char-obfuscated javascript URLs', () => {
    const html = [
      '<p>',
      '<a href="javascript:alert(1)">js</a>, ',
      '<a href="&#106;avascript:alert(1)">entity</a>, ',
      '<a href="java&#x09;script:alert(1)">tabbed</a>, ',
      '<a href="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;">data</a>, ',
      '<a href="vbscript:msgbox(1)">vbs</a>, ',
      '<a href="file:///etc/passwd">file</a>, ',
      '<a href="blob:https://example.com/1">blob</a>, ',
      '<a href="//evil.example/x">proto-rel</a>, ',
      'and <a href="https://safe.example/ok">safe</a>.',
      '</p>',
    ].join('');

    expect(clipboardPasteText({ html, plainText: 'fallback' })).toBe(
      'js, entity, tabbed, data, vbs, file, blob, proto-rel, and [safe](https://safe.example/ok).',
    );
  });

  it('bypasses <template> parsing completely when HTML exceeds MAX_CLIPBOARD_HTML_CHARS', () => {
    const spy = vi.spyOn(document, 'createElement');
    const hugeHtml = '<b>' + 'x'.repeat(MAX_CLIPBOARD_HTML_CHARS + 100) + '</b>';
    expect(clipboardPasteText({ html: hugeHtml, plainText: 'safe plain fallback' })).toBe('safe plain fallback');
    expect(spy).not.toHaveBeenCalledWith('template');

    // Empty plainText with oversize HTML still avoids <template> and returns bounded plain text.
    const fallback = clipboardPasteText({ html: hugeHtml, plainText: '' });
    expect(spy).not.toHaveBeenCalledWith('template');
    expect(fallback.length).toBeLessThanOrEqual(MAX_CLIPBOARD_HTML_CHARS);
    expect(fallback).not.toContain('<b>');
  });

  it('aborts cleanly when DOM node count exceeds MAX_CLIPBOARD_DOM_NODES', () => {
    const manyNodes = '<b>a</b>'.repeat(Math.ceil(MAX_CLIPBOARD_DOM_NODES / 2) + 50);
    expect(manyNodes.length).toBeLessThan(MAX_CLIPBOARD_HTML_CHARS);
    expect(clipboardHtmlToMarkdown(manyNodes, 'plain fallback')).toBeNull();
    expect(clipboardPasteText({ html: manyNodes, plainText: 'plain fallback' })).toBe('plain fallback');
    expect(clipboardHtmlToPlainText(manyNodes)).not.toContain('<b>');
  });

  it('aborts cleanly without stack overflow when DOM depth exceeds MAX_CLIPBOARD_DOM_DEPTH', () => {
    const depth = MAX_CLIPBOARD_DOM_DEPTH + 20;
    const deeplyNested = '<div>'.repeat(depth) + '<b>deep</b>' + '</div>'.repeat(depth);
    expect(clipboardHtmlToMarkdown(deeplyNested, 'deep fallback')).toBeNull();
    expect(clipboardPasteText({ html: deeplyNested, plainText: 'deep fallback' })).toBe('deep fallback');
    expect(clipboardHtmlToPlainText(deeplyNested)).toBe('deep');
  });

  it.each([
    [
      'link wrapping long space-padded inline code',
      `<a href="https://example.com"><code>a${' '.repeat(100_000)}b</code></a>`,
      `[\`a${' '.repeat(100_000)}b\`](https://example.com)`,
    ],
    [
      'bold span containing long ideographic whitespace run',
      `<b>a${'\u3000'.repeat(100_000)}b</b>`,
      `**a${'\u3000'.repeat(100_000)}b**`,
    ],
    [
      'paragraph with long trailing-space inline code before break',
      `<p><code>a${' '.repeat(100_000)}</code><br>b</p>`,
      `\`a${' '.repeat(100_000)}\`\nb`,
    ],
  ])('handles adversarial 100k-char %s in strictly linear time without ReDoS', (_label, html, expected) => {
    expect(html.length).toBeLessThan(MAX_CLIPBOARD_HTML_CHARS);
    const start = performance.now();
    const result = clipboardPasteText({ html, plainText: 'fallback' });
    const elapsedMs = performance.now() - start;
    expect(result).toBe(expected);
    expect(elapsedMs).toBeLessThan(500);
  });
});
