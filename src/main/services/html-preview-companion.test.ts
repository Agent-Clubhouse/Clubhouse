import { execFileSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HTML_PREVIEW_COMPANION_LIMITS as LIMIT, openHtmlPreviewCompanions } from './html-preview-companion';
vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const base = 'http://owned.html-preview.invalid/';
const source = '<p>Saved report</p>';
let scratch: string;
let root: string;
let html: string;

beforeEach(async () => {
  scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'html-preview-companions-')));
  root = path.join(scratch, 'report');
  html = path.join(root, 'index.html');
  await fs.mkdir(root);
  await fs.writeFile(html, source);
});
afterEach(async () => {
  await fs.rm(scratch, { recursive: true, force: true });
});

async function open() {
  const result = await openHtmlPreviewCompanions(html, source);
  if (!result) throw new Error('Expected a verified companion root');
  return result;
}

it('requires a saved and exact HTML snapshot outside private app storage', async () => {
  expect(await openHtmlPreviewCompanions(html, source)).toBeDefined();
  expect(await openHtmlPreviewCompanions(html, source + ' unsaved')).toBeUndefined();
  expect(await openHtmlPreviewCompanions(html, source, [scratch])).toBeUndefined();
  expect(await openHtmlPreviewCompanions(path.join(root, 'missing.html'), source)).toBeUndefined();
  expect(await openHtmlPreviewCompanions('index.html', source)).toBeUndefined();
  expect(await openHtmlPreviewCompanions(root, source)).toBeUndefined();
});

it.each(['home/.clubhouse', 'home/.clubhouse-dev', 'project/.clubhouse', 'project/.CLUBHOUSE-DEV'])(
  'denies companions for HTML under %s without a configured exclusion', async (relative) => {
    const directory = path.join(root, relative);
    const nestedHtml = path.join(directory, 'index.html');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(nestedHtml, source);
    await fs.writeFile(path.join(directory, 'contents.json'), '{}');
    expect(await openHtmlPreviewCompanions(await fs.realpath(nestedHtml), source)).toBeUndefined();
    expect((await (await open()).resource(base, base + relative + '/contents.json', 'GET', null)).status).toBe(403);
  },
);

it('denies reads inside every canonical private root, including one reached through a configured alias', async () => {
  const privateDir = path.join(root, 'private');
  const canonicalPluginDir = path.join(root, 'plugin-data-backend');
  const pluginAlias = path.join(scratch, 'plugin-data');
  for (const directory of [privateDir, canonicalPluginDir]) {
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'contents.json'), '{}');
  }
  await fs.symlink(canonicalPluginDir, pluginAlias, 'junction');
  const assets = await openHtmlPreviewCompanions(html, source, [path.join(scratch, 'not-yet-created'), privateDir, pluginAlias]);
  expect(assets).toBeDefined();
  expect((await assets!.resource(base, base + 'private/contents.json', 'GET', null)).status).toBe(403);
  expect((await assets!.resource(base, base + 'plugin-data-backend/contents.json', 'GET', null)).status).toBe(403);
  await fs.writeFile(path.join(root, 'contents.json'), '{}');
  expect((await assets!.resource(base, base + 'contents.json', 'GET', null)).status).toBe(200);
});

it.each(['home/.clubhouse/plugin-data', 'project/.clubhouse/plugin-data', 'project/.clubhouse/plugin-data-local'])(
  'denies canonical plugin and KV aliases beneath %s', async (relative) => {
    const pluginData = path.join(scratch, relative);
    const normalPlugin = path.join(pluginData, 'other-plugin');
    const pluginBackend = path.join(root, 'storage-backend');
    const kvBackend = path.join(root, 'kv-backend');
    await fs.mkdir(normalPlugin, { recursive: true });
    await fs.mkdir(pluginBackend);
    await fs.mkdir(kvBackend);
    await fs.symlink(pluginBackend, path.join(pluginData, 'linked-plugin'), 'junction');
    await fs.symlink(kvBackend, path.join(normalPlugin, 'kv'), 'junction');
    for (const backend of [pluginBackend, kvBackend]) {
      const privateHtml = path.join(backend, 'index.html');
      await fs.writeFile(privateHtml, source);
      await fs.writeFile(path.join(backend, 'example.json'), '{}');
      expect(await openHtmlPreviewCompanions(privateHtml, source, [pluginData])).toBeUndefined();
    }
    const assets = await openHtmlPreviewCompanions(html, source, [pluginData]);
    expect(assets).toBeDefined();
    for (const directory of ['storage-backend', 'kv-backend'])
      expect((await assets!.resource(base, base + directory + '/example.json', 'GET', null)).status).toBe(403);
  },
);

it.each([
  ['js', 'text/javascript; charset=utf-8'], ['mjs', 'text/javascript; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'], ['json', 'application/json; charset=utf-8'],
  ['csv', 'text/csv; charset=utf-8'], ['txt', 'text/plain; charset=utf-8'],
  ['vtt', 'text/vtt; charset=utf-8'], ['svg', 'image/svg+xml'], ['png', 'image/png'],
  ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'],
  ['webp', 'image/webp'], ['avif', 'image/avif'], ['ico', 'image/x-icon'],
  ['woff', 'font/woff'], ['woff2', 'font/woff2'], ['ttf', 'font/ttf'], ['otf', 'font/otf'],
  ['mp4', 'video/mp4'], ['webm', 'video/webm'], ['mp3', 'audio/mpeg'], ['wav', 'audio/wav'],
  ['ogg', 'audio/ogg'], ['m4a', 'audio/mp4'], ['wasm', 'application/wasm'],
])('serves only the allowlisted MIME for %s with credentialless, no-store headers', async (extension, mime) => {
  await fs.mkdir(path.join(root, 'local assets'));
  await fs.writeFile(path.join(root, 'local assets', 'file.' + extension), 'asset');
  const response = await (await open()).resource(base, base + 'local%20assets/file.' + extension, 'GET', null);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe(mime);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('access-control-allow-origin')).toBe('null');
  expect(response.headers.has('access-control-allow-credentials')).toBe(false);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(await response.text()).toBe('asset');
});

it.each([
  '../sample.js', 'nested/../sample.js', '%2e%2e/sample.js', '%2E/sample.js',
  '%252e%252e/sample.js', 'sample.js%00', 'sample%5c.js', 'nested\\sample.js',
  '.env', '.git/sample.js', 'nested/.hidden.js', 'nested/%2ehidden.js',
  'sample.js?', 'sample.js?v=1', 'sample.js#fragment', 'sample.js/', '/sample.js',
  'nested%2Fsample.js', 'sample.js%3Astream', 'LPT1.js', 'nested./sample.js',
  'index.html', 'page.htm', 'sample.key', 'sample.pem', 'sample.sqlite', 'sample.sh', 'sample.bin',
])('refuses disallowed URL path %s', async (relative) => {
  await fs.writeFile(path.join(root, 'sample.js'), 'safe');
  expect((await (await open()).resource(base, base + relative, 'GET', null)).status).toBe(403);
});

it('requires the exact view origin and GET or HEAD', async () => {
  const assets = await open();
  for (const url of ['http://user@owned.html-preview.invalid/sample.js', 'http://other.html-preview.invalid/sample.js', base + '']) {
    expect((await assets.resource(base, url, 'GET', null)).status).toBe(403);
  }
  for (const method of ['POST', 'OPTIONS', 'CONNECT', 'PUT']) {
    const response = await assets.resource(base, base + 'sample.js', method, null);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
  }
});

it.skipIf(process.platform === 'win32')('rejects escaping and in-root symlinks, hard links, directories and FIFOs', async () => {
  const outside = path.join(scratch, 'outside.txt');
  await fs.writeFile(outside, 'outside');
  await fs.writeFile(path.join(root, 'inside.txt'), 'inside');
  await fs.symlink(outside, path.join(root, 'outside.txt'));
  await fs.symlink('inside.txt', path.join(root, 'alias.txt'));
  await fs.symlink(scratch, path.join(root, 'elsewhere'));
  await fs.link(outside, path.join(root, 'hardlink.txt'));
  await fs.mkdir(path.join(root, 'folder.js'));
  execFileSync('mkfifo', [path.join(root, 'pipe.txt')]);
  const assets = await open();
  for (const name of ['outside.txt', 'alias.txt', 'elsewhere/outside.txt', 'hardlink.txt', 'folder.js', 'pipe.txt']) {
    expect((await assets.resource(base, base + name, 'GET', null)).status).toBe(403);
  }
  expect((await assets.resource(base, base + 'missing.txt', 'GET', null)).status).toBe(404);
});

it('rejects a new directory at the authorized root after opening the view', async () => {
  const assets = await open();
  await fs.rename(root, root + '-original');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'data.json'), 'replacement');
  expect((await assets.resource(base, base + 'data.json', 'GET', null)).status).toBe(403);
});

describe('changes while a file is being read', () => {
  const LONG_AGO = new Date('2000-01-01T00:00:00Z');
  let outside: string;

  beforeEach(async () => {
    outside = path.join(scratch, 'outside');
    await fs.mkdir(path.join(root, 'sub'));
    await fs.mkdir(outside);
    await fs.writeFile(path.join(root, 'sub', 'data.json'), 'ordinary');
    await fs.writeFile(path.join(outside, 'data.json'), 'PRIVATE_');
    // Any change from here on visibly moves these times, however coarse the clock.
    for (const entry of [path.join(root, 'sub', 'data.json'), path.join(root, 'sub'), root, scratch]) await fs.utimes(entry, LONG_AGO, LONG_AGO);
  });

  /** Runs `change` after every path was checked, just before (or just after) the file is opened. */
  function duringOpen(change: () => Promise<unknown>, when: 'before' | 'after' = 'before') {
    const actual = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      if (when === 'before') await change();
      const handle = await actual(...args);
      if (when === 'after') await change();
      return handle;
    });
  }
  const read = (assets: Awaited<ReturnType<typeof open>>) => assets.resource(base, base + 'sub/data.json', 'GET', null);

  async function movedAwayAndBack(directory: string) {
    const ctime = async () => (await fs.lstat(directory, { bigint: true })).ctimeNs;
    const before = await ctime();
    do {
      await fs.rename(directory, directory + '-away');
      await fs.rename(directory + '-away', directory);
    } while (await ctime() === before);
  }

  it('serves a file while unrelated entries come and go in a folder above the preview', async () => {
    const churn = async () => {
      await fs.mkdir(path.join(scratch, 'another-program'));
      await fs.writeFile(path.join(scratch, 'another-file'), '');
      await fs.rm(path.join(scratch, 'another-file'));
    };
    duringOpen(churn);
    const assets = await open();
    await fs.rmdir(path.join(scratch, 'another-program'));
    await fs.utimes(scratch, LONG_AGO, LONG_AGO);
    duringOpen(churn);
    const response = await read(assets);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ordinary');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['an entry added to the preview folder', () => fs.writeFile(path.join(root, 'added.json'), '')],
    ['an entry added beside the file', () => fs.writeFile(path.join(root, 'sub', 'added.json'), '')],
    ['the file edited', () => fs.writeFile(path.join(root, 'sub', 'data.json'), 'PRIVATE_')],
    ['the file replaced', async () => {
      await fs.writeFile(path.join(outside, 'new.json'), 'PRIVATE_');
      await fs.rename(path.join(outside, 'new.json'), path.join(root, 'sub', 'data.json'));
    }],
    ['the file hard-linked', () => fs.link(path.join(root, 'sub', 'data.json'), path.join(outside, 'link.json'))],
  ])('refuses %s', async (_case, change) => {
    const assets = await open();
    duringOpen(change);
    const response = await read(assets);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('');
  });

  // Windows doesn't rename a folder that holds an open file, and links need extra rights there.
  describe.skipIf(process.platform === 'win32')('a folder on the path swapped', () => {
    afterEach(() => fs.rm(scratch + '-away', { recursive: true, force: true }));

    it.each<[string, () => Promise<unknown>]>([
      ['the folder holding the file, for a link elsewhere', async () => {
        await fs.rename(path.join(root, 'sub'), path.join(root, 'sub-away'));
        await fs.symlink(outside, path.join(root, 'sub'));
      }],
      ['the preview folder, for another', async () => {
        await fs.rename(root, root + '-away');
        await fs.mkdir(root);
        await fs.rename(path.join(root + '-away', 'sub'), path.join(root, 'sub'));
      }],
      ['the preview folder, for a link to itself', async () => {
        await fs.rename(root, root + '-away');
        await fs.symlink(root + '-away', root);
      }],
      ['a folder above the preview, for another holding the same preview folder', async () => {
        await fs.rename(scratch, scratch + '-away');
        await fs.mkdir(scratch);
        await fs.rename(path.join(scratch + '-away', 'report'), root);
      }],
      ['a folder above the preview, for a link to itself', async () => {
        await fs.rename(scratch, scratch + '-away');
        await fs.symlink(scratch + '-away', scratch);
      }],
      ['the folder holding the file, away and back', () => movedAwayAndBack(path.join(root, 'sub'))],
      ['a folder above the preview, away and back', () => movedAwayAndBack(scratch)],
    ])('refuses %s', async (_case, swap) => {
      const assets = await open();
      for (const when of ['before', 'after'] as const) {
        duringOpen(swap, when);
        const response = await read(assets);
        expect(response.status).not.toBe(200);
        expect(await response.text()).toBe('');
        if (!_case.endsWith('away and back')) break;
      }
    });

    it('refuses to open a view whose parent folder is replaced meanwhile', async () => {
      duringOpen(async () => {
        await fs.rename(scratch, scratch + '-away');
        await fs.mkdir(scratch);
        await fs.rename(path.join(scratch + '-away', 'report'), root);
      });
      expect(await openHtmlPreviewCompanions(html, source)).toBeUndefined();
    });
  });
});

describe('ranges and budgets', () => {
  it.each([
    ['bytes=2-4', '234', 'bytes 2-4/10'], ['bytes=8-', '89', 'bytes 8-9/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'], ['bytes=8-99', '89', 'bytes 8-9/10'],
    ['bytes=-20', '0123456789', 'bytes 0-9/10'],
  ])('handles %s for GET and HEAD', async (range, bytes, contentRange) => {
    await fs.writeFile(path.join(root, 'video.mp4'), '0123456789');
    const assets = await open();
    for (const method of ['GET', 'HEAD']) {
      const response = await assets.resource(base, base + 'video.mp4', method, range);
      expect(response.status).toBe(206);
      expect(response.headers.get('accept-ranges')).toBe('bytes');
      expect(response.headers.get('content-length')).toBe(String(bytes.length));
      expect(response.headers.get('content-range')).toBe(contentRange);
      expect(await response.text()).toBe(method === 'GET' ? bytes : '');
    }
  });

  it.each(['bytes=', 'bytes=-', 'bytes=-0', 'bytes=10-', 'bytes=4-2', 'bytes=0-1,3-4', 'items=0-1', 'bytes=9007199254740992-'])(
    'returns an unsatisfied range for %s', async (range) => {
      await fs.writeFile(path.join(root, 'video.mp4'), '0123456789');
      const response = await (await open()).resource(base, base + 'video.mp4', 'GET', range);
      expect(response.status).toBe(416);
      expect(response.headers.get('content-range')).toBe('bytes */10');
      expect(await response.text()).toBe('');
    },
  );

  it('caps whole files even for a one-byte request, and charges actual GET slices against the view lifetime', async () => {
    for (const [name, size] of [['oversize.js', LIMIT.dataBytes + 1], ['oversize.mp4', LIMIT.mediaBytes + 1], ['video.mp4', LIMIT.mediaBytes]] as const) {
      const file = path.join(root, name);
      await fs.writeFile(file, '');
      await fs.truncate(file, size);
    }
    const assets = await open();
    for (const name of ['oversize.js', 'oversize.mp4'])
      expect((await assets.resource(base, base + name, 'GET', 'bytes=0-0')).status).toBe(413);
    const url = base + 'video.mp4';
    expect((await assets.resource(base, url, 'GET', 'bytes=-1')).status).toBe(206);
    for (let i = 0; i < LIMIT.viewBytes / LIMIT.mediaBytes - 1; i++) {
      const response = await assets.resource(base, url, 'GET', null);
      expect(response.status).toBe(200);
      await response.body?.cancel();
    }
    expect((await assets.resource(base, url, 'GET', null)).status).toBe(413);
    expect((await assets.resource(base, url, 'HEAD', null)).status).toBe(200);
    expect((await assets.resource(base, url, 'GET', 'bytes=1-')).status).toBe(206);
    expect((await assets.resource(base, url, 'GET', 'bytes=0-0', undefined, Date.now() + 61_000)).status).toBe(413);
  });

  it('bounds concurrent reads, all attempts in a rolling minute, and aborted work', async () => {
    await fs.writeFile(path.join(root, 'file.js'), 'script');
    const assets = await open();
    const url = base + 'file.js';
    const count = LIMIT.requestsPerMinute;
    const now = 100_000;
    const requests = await Promise.all(Array.from({ length: LIMIT.concurrent + 1 }, () => assets.resource(base, url, 'HEAD', null, undefined, now)));
    expect(requests.filter(response => response.status === 429)).toHaveLength(1);
    for (let i = LIMIT.concurrent; i < count; i++) {
      expect((await assets.resource(base, base + '.hidden', 'GET', null, undefined, now + 59_000)).status).toBe(403);
    }
    expect((await assets.resource(base, url, 'GET', null, undefined, now + 59_999)).status).toBe(429);
    expect((await assets.resource(base, url, 'GET', null, AbortSignal.abort(), now + 60_000)).status).toBe(403);
    expect((await assets.resource(base, url, 'HEAD', null, undefined, now + 60_000)).status).toBe(200);
  });
});
