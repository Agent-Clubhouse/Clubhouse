import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  htmlPreviewCsp,
  htmlPreviewHeaders,
  htmlPreviewPreparation,
  HTML_PREVIEW_GUARD,
} from './html-preview-document';
import { HtmlPreviewBudget } from './html-preview-budget';
import { isHtmlFile, HTML_PREVIEW_LIMITS as L } from '../../shared/html-preview';

it.each(['a.html', 'a.htm', 'A.HTML', 'A.HtM'])('recognizes %s', (file) => expect(isHtmlFile(file)).toBe(true));
it.each(['a.xhtml', 'a.html.txt', 'html'])('does not reinterpret %s', (file) => expect(isHtmlFile(file)).toBe(false));
it('uses response-header sandbox without origin, forms or navigation grants in both modes', () => {
  for (const remote of [false, true]) {
    const csp = htmlPreviewCsp(remote);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'unsafe-inline'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    for (const name of ['frame-src', 'child-src', 'worker-src', 'object-src', 'base-uri', 'form-action'])
      expect(csp).toContain(`${name} 'none'`);
    expect(htmlPreviewHeaders(remote)['X-DNS-Prefetch-Control']).toBe('off');
    expect(htmlPreviewHeaders(remote)['Referrer-Policy']).toBe('no-referrer');
  }
  expect(htmlPreviewCsp(false)).toContain("connect-src 'none'");
  expect(htmlPreviewCsp(true)).toContain('connect-src https: http:');
  expect(htmlPreviewCsp(true, true)).toContain("script-src 'none'");
});
it('allows the exact local origin in resource directives but keeps bootstrap inert', () => {
  const base = 'http://preview.html-preview.invalid/';
  const policy = htmlPreviewCsp(false, false, base);
  for (const name of ['script-src', 'style-src', 'img-src', 'font-src', 'media-src', 'connect-src']) {
    expect(policy.split('; ').find(directive => directive.startsWith(name))).toContain(base);
  }
  expect(policy).not.toMatch(/\shttps?:[\s;]/);
  expect(policy).toContain('sandbox allow-scripts');
  expect(htmlPreviewCsp(false, true, base)).not.toContain(base);
});
it('prepares in the isolated guest and preserves inline scripts/styles while removing navigation and speculative elements', () => {
  // outside-only executes our fixed preparation program, never the supplied script.
  const dom = new JSDOM('', { runScripts: 'outside-only' });
  const source = `<base href="https://example.invalid"><meta http-equiv="refresh" content="0;url=x"><link rel="alternate DNS-prefetch" href="//x.invalid"><iframe srcdoc="x"></iframe><style>body {color: red}</style><script>globalThis.payloadRan=true</script><script type="speculationrules">{}</script><p>é &amp; 漢</p>`;
  const prepared = dom.window.eval(htmlPreviewPreparation(source));
  expect(dom.window.payloadRan).toBeUndefined();
  const parsed = new dom.window.DOMParser().parseFromString(prepared, 'text/html');
  expect(parsed.querySelector('base,meta[http-equiv],link,iframe,script[type=speculationrules]')).toBeNull();
  expect(parsed.querySelector('script')?.textContent).toBe(HTML_PREVIEW_GUARD);
  expect([...parsed.querySelectorAll('script')].at(-1)?.textContent).toBe('globalThis.payloadRan=true');
  expect(parsed.querySelector('style')?.textContent).toBe('body {color: red}');
  expect(parsed.querySelector('p')?.textContent).toBe('é & 漢');
  dom.window.close();
});
it('locks extra transport constructors and prototype entry points before page scripts', () => {
  const dom = new JSDOM('', { runScripts: 'outside-only' });
  dom.window.eval(HTML_PREVIEW_GUARD);
  for (const name of ['RTCPeerConnection', 'RTCDataChannel', 'WebSocket', 'WebTransport', 'Worker', 'SharedWorker']) {
    expect(() => dom.window.eval(`new ${name}('https://example.invalid')`)).toThrow();
    expect(Object.getOwnPropertyDescriptor(dom.window, name)?.configurable).toBe(false);
  }
  expect(() => dom.window.navigator.sendBeacon('https://example.invalid')).toThrow();
  expect(() =>
    dom.window.Navigator.prototype.sendBeacon.call(dom.window.navigator, 'https://example.invalid'),
  ).toThrow();
  dom.window.close();
});
it('bounds preparation before parsing', () =>
  expect(() => htmlPreviewPreparation('x'.repeat(L.sourceBytes + 1))).toThrow());

describe('independent process budgets', () => {
  const normal = { pid: 2, ownerPid: 1, cpuSeconds: 0.1, memoryKiB: 20_000, now: 0 };
  it.each([{ pid: 1 }, { pid: 0 }, { cpuSeconds: undefined }, { memoryKiB: NaN }, { memoryKiB: 0 }])(
    'fails closed for missing isolation or accounting %j',
    (patch) => {
      expect(new HtmlPreviewBudget().sample({ ...normal, ...patch })).toBeTruthy();
    },
  );
  it('bounds RSS and rolling cumulative CPU, with a fresh minute window', () => {
    const budget = new HtmlPreviewBudget();
    expect(budget.sample(normal)).toBeUndefined();
    expect(budget.sample({ ...normal, cpuSeconds: 6, now: 1_000 })).toBeUndefined();
    expect(budget.sample({ ...normal, cpuSeconds: 11, now: 2_000 })).toContain('CPU');
    expect(budget.sample({ ...normal, cpuSeconds: 12, now: 63_000 })).toBeUndefined();
    expect(budget.sample({ ...normal, cpuSeconds: 12, memoryKiB: L.memoryKiB + 1, now: 64_000 })).toContain('memory');
  });
});
