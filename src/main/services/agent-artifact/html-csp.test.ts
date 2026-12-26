import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AGENT_ARTIFACT_GUARD, AgentArtifactManifest, artifactHasRemoteUrls, artifactInlineHashes } from '../agent-artifact-sandbox';

vi.mock('electron', () => ({}));
const hash = (text: string) => createHash('sha256').update(text).digest('base64');
const binding = { hostId: 'host', pairingIncarnation: 'pair', projectId: 'project', agentId: 'agent', artifactId: 'artifact', immutableVersion: '1', clearGeneration: 0 };

describe('artifact inline CSP', () => {
  it('consumes real tags in order, skipping comments, raw text, quoted attributes, data and external scripts', () => {
    const html = [
      '<!-- <script>comment</script><style>ignored</style> -->',
      '<textarea><style>ignored</style></textarea><div title="<script>ignored</script>">',
      '<script type="application/json">{"data":"<style>ignored</style>"}</script>',
      '<SCRIPT SRC>external</SCRIPT><script src="">ignored</script>',
      '<script type="importmap">map</script><script type="application/ld+json">{}</script>',
      '<script data-src=">">  first(); \r\n</SCRIPT >',
      '<ScRiPt TYPE=" MODULE ">second()</ScRiPt>',
      '<script type=text/javascript>second()</script>',
      '<script type=application/javascript>third()</script>',
      '<script type="">const s="<style>ignored</style>";</script>',
      '<style media="(width > 720px)">a::after{content:"<script>ignored</script>"}</style>',
      '<style> div { color: red } </STYLE><script>unterminated',
    ].join('');
    const { scripts, styles } = artifactInlineHashes(html);
    expect([...scripts]).toEqual(['  first(); \n', 'second()', 'third()', 'const s="<style>ignored</style>";'].map(hash));
    expect([...styles]).toEqual(['a::after{content:"<script>ignored</script>"}', ' div { color: red } '].map(hash));
  });
  it('observes HTML script escaped states and exact end tag delimiters', () => {
    const body = '<!--<script>x</script>-->\nconst text = "</scripture>";';
    expect([...artifactInlineHashes('<script>' + body + '</script>').scripts]).toEqual([hash(body)]);
    expect([...artifactInlineHashes('<script>"</script>"</script>').scripts]).toEqual([hash('"')]);
  });
  it.each([true, false])('preserves the guard and sealed bytes and grants only exact hash sources (remote=%s)', async remote => {
    const js = '  document.body.dataset.ready="✓"\n', css = 'main { display: flex; }';
    const html = '<style>' + css + '</style><main style="height:1px" onclick="bad()"></main><script>' + js + '</script>';
    const bytes = Buffer.from(html);
    const manifest = new AgentArtifactManifest(binding, [{ name: 'index.html', bytes }]);
    const response = manifest.response(new Request(manifest.origin + '/index.html'), remote);
    const web = remote ? ' https: http:' : '';
    expect(response.headers.get('content-security-policy')!.split('; ')).toEqual([
      "default-src 'none'", `script-src 'self' 'sha256-${hash(AGENT_ARTIFACT_GUARD)}' 'sha256-${hash(js)}'${web}`,
      "script-src-attr 'none'", `style-src 'self' 'sha256-${hash(css)}'${web}`,
      `style-src-elem 'self' 'sha256-${hash(css)}'${web}`, "style-src-attr 'unsafe-inline'",
      "img-src 'self' data: blob:" + web, "font-src 'self'" + web, "connect-src 'self'" + web,
      "frame-src 'none'", "child-src 'none'", "worker-src 'none'", "frame-ancestors 'none'",
      "object-src 'none'", "base-uri 'none'", "form-action 'none'", 'sandbox allow-scripts',
    ]);
    expect(await response.text()).toBe('<!doctype html><script>' + AGENT_ARTIFACT_GUARD + '</script>' + html);
    expect(bytes.equals(Buffer.from(html))).toBe(true);
  });
  it('does not light up network controls for XML namespaces or local data', () => {
    expect(artifactHasRemoteUrls('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"/>')).toBe(false);
    expect(artifactHasRemoteUrls('//TODO finish\n// local comment\nfetch("./data.json")')).toBe(false);
    expect(artifactHasRemoteUrls('http://www.w3.org/2000/svg/remote')).toBe(true);
  });
  it.each([['index.html', '<img src="//example.org/pic">'], ['site.css', 'a{background:url(//cdn.test/a)}'],
    ['index.js', 'fetch("HTTPS://example.org/file")'], ['data.mjs', 'import "http://example.org/script.js"']])('checks %s for external references', (name, body) => {
    const entries = [{ name, bytes: Buffer.from(body) }];
    if (name !== 'index.html') entries.push({ name: 'index.html', bytes: Buffer.from('') });
    expect(new AgentArtifactManifest(binding, entries).hasRemoteUrls).toBe(true);
  });
});
