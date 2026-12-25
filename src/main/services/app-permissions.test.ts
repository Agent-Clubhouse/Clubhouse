import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', () => ({
  session: { defaultSession: {}, fromPartition: vi.fn() },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
const voice = vi.hoisted(() => ({ enabled: false }));
vi.mock('./voice/voice-credentials', () => ({ isVoiceEnabled: () => voice.enabled }));

import {
  APP_ALLOWED_PERMISSIONS,
  appDocumentScope,
  installAppPermissionHandlers,
  isAppDocumentUrl,
  isAppMicAllowed,
  isAppPermissionAllowed,
} from './app-permissions';
import { appLog } from './log-service';
import { MIC_TOKEN_TTL_MS, _resetMicTokensForTesting, grantMicToken, lastMicDecision } from './voice/mic-token';

const PROD_ENTRY = 'file:///Applications/Clubhouse.app/Contents/Resources/app/.webpack/renderer/main_window/index.html';
const PROD_DOC = `${PROD_ENTRY}#/project/abc`;
const DEV_ENTRY = 'http://localhost:3000/main_window';
const WIN_ENTRY = 'file:///C:/Program%20Files/Clubhouse/resources/app/.webpack/renderer/main_window/index.html';

const ALLOWED = ['clipboard-read', 'clipboard-sanitized-write', 'fullscreen'];
const DENIED = [
  'media', 'display-capture', 'geolocation', 'midi', 'midiSysex', 'notifications', 'openExternal',
  'pointerLock', 'keyboardLock', 'hid', 'serial', 'usb', 'deprecated-sync-clipboard-read',
  'idle-detection', 'window-management', 'storage-access', 'unknown', 'made-up-permission',
];

type RequestHandler = (wc: unknown, permission: string, cb: (granted: boolean) => void, details: unknown) => void;
type CheckHandler = (wc: unknown, permission: string, origin: string, details: unknown) => boolean;

function fakeSession() {
  const s = {
    request: undefined as unknown as RequestHandler,
    check: undefined as unknown as CheckHandler,
    device: undefined as unknown as (details: unknown) => boolean,
    display: undefined as unknown as (req: unknown, cb: (streams: unknown) => void) => void,
    setPermissionRequestHandler: vi.fn((fn: RequestHandler) => { s.request = fn; }),
    setPermissionCheckHandler: vi.fn((fn: CheckHandler) => { s.check = fn; }),
    setDevicePermissionHandler: vi.fn((fn: (details: unknown) => boolean) => { s.device = fn; }),
    setDisplayMediaRequestHandler: vi.fn((fn: (req: unknown, cb: (streams: unknown) => void) => void) => { s.display = fn; }),
  };
  return s;
}

const appWindow = { getType: () => 'window' as const };
const webview = { getType: () => 'webview' as const };

function originOf(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'file:' ? 'file:///' : u.origin;
  } catch {
    return '';
  }
}

function setup(entry = PROD_ENTRY) {
  const app = fakeSession();
  const browser = fakeSession();
  installAppPermissionHandlers(entry, { app, browser } as never);
  const request = (s: ReturnType<typeof fakeSession>, wc: unknown, permission: string, details: unknown) => {
    const cb = vi.fn();
    s.request(wc, permission, cb, details);
    expect(cb).toHaveBeenCalledTimes(1);
    return cb.mock.calls[0][0] as boolean;
  };
  const check = (s: ReturnType<typeof fakeSession>, wc: unknown, permission: string, details: { requestingUrl?: string; isMainFrame?: boolean; mediaType?: string }) =>
    s.check(wc, permission, details.requestingUrl ? originOf(details.requestingUrl) : '', details);
  return { app, browser, request, check };
}

describe('app permission handlers', () => {
  beforeEach(() => vi.clearAllMocks());

  it('allows only the permissions app features use', () => {
    expect([...APP_ALLOWED_PERMISSIONS].sort()).toEqual([...ALLOWED].sort());
  });

  it.each(ALLOWED)('allows %s from the app main frame (request and check agree)', (permission) => {
    const { app, request, check } = setup();
    const details = { requestingUrl: PROD_DOC, isMainFrame: true };
    expect(request(app, appWindow, permission, details)).toBe(true);
    expect(check(app, appWindow, permission, details)).toBe(true);
  });

  it.each(ALLOWED)('allows %s from the dev server entry', (permission) => {
    const { app, request, check } = setup(DEV_ENTRY);
    const details = { requestingUrl: 'http://localhost:3000/main_window#/x', isMainFrame: true };
    expect(request(app, appWindow, permission, details)).toBe(true);
    expect(check(app, appWindow, permission, details)).toBe(true);
  });

  it('allows a Windows file entry', () => {
    const { app, request } = setup(WIN_ENTRY);
    expect(request(app, appWindow, 'clipboard-read', { requestingUrl: WIN_ENTRY, isMainFrame: true })).toBe(true);
    expect(request(app, appWindow, 'clipboard-read', {
      requestingUrl: 'file:///C:/Users/me/Downloads/page.html', isMainFrame: true,
    })).toBe(false);
  });

  it('matches a lowercase drive letter in the entry against the canonical uppercase document URL', () => {
    const { app, request } = setup('file://c:\\Program Files\\Clubhouse\\resources\\app\\.webpack\\renderer\\main_window\\index.html');
    expect(request(app, appWindow, 'clipboard-read', {
      requestingUrl: 'file:///C:/Program%20Files/Clubhouse/resources/app/.webpack/renderer/main_window/index.html#/x',
      isMainFrame: true,
    })).toBe(true);
    expect(request(app, appWindow, 'clipboard-read', {
      requestingUrl: 'file:///c:/Program%20Files/Clubhouse/resources/app/.webpack/renderer/main_window/index.html',
      isMainFrame: true,
    })).toBe(true);
    expect(request(app, appWindow, 'clipboard-read', {
      requestingUrl: 'file:///D:/Program%20Files/Clubhouse/resources/app/.webpack/renderer/main_window/index.html',
      isMainFrame: true,
    })).toBe(false);
  });

  const foreign: Array<[string, unknown, { requestingUrl?: string; isMainFrame?: boolean }]> = [
    ['a subframe of the app document', appWindow, { requestingUrl: PROD_DOC, isMainFrame: false }],
    ['a missing isMainFrame', appWindow, { requestingUrl: PROD_DOC }],
    ['another https origin', appWindow, { requestingUrl: 'https://example.com/', isMainFrame: true }],
    ['a file outside the renderer folder', appWindow, { requestingUrl: 'file:///tmp/evil/index.html', isMainFrame: true }],
    ['a sibling folder with the same prefix', appWindow, {
      requestingUrl: PROD_ENTRY.replace('/main_window/', '/main_window_x/'), isMainFrame: true,
    }],
    ['a file URL with a host', appWindow, {
      requestingUrl: PROD_ENTRY.replace('file:///', 'file://server/'), isMainFrame: true,
    }],
    ['a page on another scheme', appWindow, { requestingUrl: 'other-app://p-123/page.html', isMainFrame: true }],
    ['a plugin module URL', appWindow, { requestingUrl: 'clubhouse-plugin://x/v1/main.js', isMainFrame: true }],
    ['a data URL', appWindow, { requestingUrl: 'data:text/html,hi', isMainFrame: true }],
    ['about:blank', appWindow, { requestingUrl: 'about:blank', isMainFrame: true }],
    ['a missing requesting URL', appWindow, { isMainFrame: true }],
    ['a malformed requesting URL', appWindow, { requestingUrl: 'not a url', isMainFrame: true }],
    ['a webview contents', webview, { requestingUrl: PROD_DOC, isMainFrame: true }],
    ['null webContents', null, { requestingUrl: PROD_DOC, isMainFrame: true }],
    ['webContents without getType', {}, { requestingUrl: PROD_DOC, isMainFrame: true }],
    ['webContents whose getType throws', { getType: () => { throw new Error('destroyed'); } }, { requestingUrl: PROD_DOC, isMainFrame: true }],
  ];

  it.each(foreign)('denies allowed permissions from %s', (_label, wc, details) => {
    const { app, request, check } = setup();
    for (const permission of ALLOWED) {
      expect(request(app, wc, permission, details)).toBe(false);
      expect(check(app, wc, permission, details)).toBe(false);
    }
  });

  it('denies dev-server permissions from another port or host', () => {
    const { app, request } = setup(DEV_ENTRY);
    expect(request(app, appWindow, 'clipboard-read', { requestingUrl: 'http://localhost:3001/main_window', isMainFrame: true })).toBe(false);
    expect(request(app, appWindow, 'clipboard-read', { requestingUrl: 'http://127.0.0.1:3000/main_window', isMainFrame: true })).toBe(false);
  });

  it.each(DENIED)('denies %s even from the app main frame (request and check agree)', (permission) => {
    const { app, request, check } = setup();
    const details = { requestingUrl: PROD_DOC, isMainFrame: true };
    expect(request(app, appWindow, permission, details)).toBe(false);
    expect(check(app, appWindow, permission, details)).toBe(false);
  });

  it('denies null or missing details without throwing, answering once', () => {
    const { app, request } = setup();
    expect(request(app, appWindow, 'clipboard-read', null)).toBe(false);
    expect(request(app, appWindow, 'clipboard-read', undefined)).toBe(false);
    expect(app.check(appWindow, 'clipboard-read', 'file:///', null)).toBe(false);
  });

  it('answers each request exactly once, even when the decision throws', () => {
    const { app } = setup();
    const throwingDetails = { get isMainFrame(): boolean { throw new Error('boom'); }, requestingUrl: PROD_DOC };
    const cb = vi.fn();
    app.request(appWindow, 'clipboard-read', cb, throwingDetails);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(false);
    expect(app.check(appWindow, 'clipboard-read', 'file:///', throwingDetails)).toBe(false);
  });

  it('a callback that throws is not called a second time', () => {
    const { app } = setup();
    const cb = vi.fn(() => { throw new Error('callback failed'); });
    expect(() => app.request(appWindow, 'clipboard-read', cb, { requestingUrl: PROD_DOC, isMainFrame: true })).toThrow('callback failed');
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('denies devices and display capture on the app session', () => {
    const { app } = setup();
    expect(app.device({ deviceType: 'hid', origin: 'file://' })).toBe(false);
    const cb = vi.fn();
    app.display({ frame: null, securityOrigin: 'file://' }, cb);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(null);
  });

  it('denies everything on the Browser webview session', () => {
    const { browser, request, check } = setup();
    for (const permission of [...ALLOWED, ...DENIED]) {
      for (const details of [
        { requestingUrl: 'https://example.com/', isMainFrame: true },
        { requestingUrl: PROD_DOC, isMainFrame: true },
      ]) {
        expect(request(browser, webview, permission, details)).toBe(false);
        expect(check(browser, webview, permission, details)).toBe(false);
      }
    }
    expect(browser.device({ deviceType: 'usb', origin: 'https://example.com' })).toBe(false);
    const cb = vi.fn();
    browser.display({}, cb);
    expect(cb).toHaveBeenCalledWith(null);
  });

  it('denies everything when the entry URL is not recognized and logs a security warning only for invalid entries', () => {
    setup(PROD_ENTRY);
    expect(appLog).not.toHaveBeenCalled();

    for (const entry of ['', 'not a url', 'file:///index.html', 'clubhouse-plugin://x/']) {
      vi.mocked(appLog).mockClear();
      const { app, request } = setup(entry);
      expect(appLog).toHaveBeenCalledWith(
        'core:security',
        'warn',
        'App entry URL not recognized; all permission requests will be denied',
      );
      expect(request(app, appWindow, 'clipboard-read', { requestingUrl: 'file:///index.html', isMainFrame: true })).toBe(false);
      expect(request(app, appWindow, 'clipboard-read', { requestingUrl: 'clubhouse-plugin://x/', isMainFrame: true })).toBe(false);
    }
  });

  it('logs denied permission requests with session and permission metadata, and stays quiet on grants', () => {
    const { app, browser, request } = setup();
    expect(request(app, appWindow, 'clipboard-read', { requestingUrl: PROD_DOC, isMainFrame: true })).toBe(true);
    expect(appLog).not.toHaveBeenCalled();

    expect(request(app, appWindow, 'geolocation', { requestingUrl: PROD_DOC, isMainFrame: true })).toBe(false);
    expect(appLog).toHaveBeenCalledWith('core:security', 'info', 'Permission request denied', {
      meta: { session: 'app', permission: 'geolocation' },
    });

    vi.mocked(appLog).mockClear();
    expect(request(browser, webview, 'clipboard-read', { requestingUrl: PROD_DOC, isMainFrame: true })).toBe(false);
    expect(appLog).toHaveBeenCalledWith('core:security', 'info', 'Permission request denied', {
      meta: { session: 'browser', permission: 'clipboard-read' },
    });
  });

  it('allows https entries strictly by origin and rejects http downgrade or other hosts', () => {
    const httpsEntry = 'https://app.example:8443/main_window/index.html';
    expect(appDocumentScope(httpsEntry)).toEqual({ protocol: 'https:', origin: 'https://app.example:8443' });
    const { app, request, check } = setup(httpsEntry);
    expect(request(app, appWindow, 'clipboard-read', { requestingUrl: 'https://app.example:8443/other#/x', isMainFrame: true })).toBe(true);
    expect(check(app, appWindow, 'clipboard-read', { requestingUrl: 'http://app.example:8443/main_window/index.html', isMainFrame: true })).toBe(false);
    expect(request(app, appWindow, 'clipboard-read', { requestingUrl: 'https://other.example:8443/main_window/index.html', isMainFrame: true })).toBe(false);
  });

  it('preserves lowercase POSIX file paths without uppercasing the first directory letter', () => {
    const posixEntry = 'file:///opt/clubhouse/main_window/index.html';
    const scope = appDocumentScope(posixEntry);
    expect(scope).toEqual({ protocol: 'file:', origin: 'file://', folder: '/opt/clubhouse/main_window/' });
    expect(isAppDocumentUrl(scope, 'file:///opt/clubhouse/main_window/index.html#/a')).toBe(true);
    expect(isAppDocumentUrl(scope, 'file:///Opt/clubhouse/main_window/index.html')).toBe(false);
  });

  it('fails closed in direct helper calls on null scope, empty folder, scheme mismatch, and null details', () => {
    const fileScope = appDocumentScope(PROD_ENTRY);
    expect(isAppDocumentUrl(null, PROD_DOC)).toBe(false);
    expect(isAppDocumentUrl(fileScope, '')).toBe(false);
    // Same empty host and exact folder pathname, but wrong scheme must still be denied.
    expect(isAppDocumentUrl(fileScope, PROD_ENTRY.replace('file://', 'other-app://'))).toBe(false);
    expect(isAppDocumentUrl({ protocol: 'file:', origin: 'file://', folder: '' }, PROD_DOC)).toBe(false);
    expect(isAppDocumentUrl({ protocol: 'file:', origin: 'file://' }, PROD_DOC)).toBe(false);
    expect(isAppPermissionAllowed(fileScope, appWindow, 'clipboard-read', null)).toBe(false);
    expect(isAppPermissionAllowed(fileScope, appWindow, 'clipboard-read', undefined)).toBe(false);
    expect(isAppMicAllowed(fileScope, { getType: () => 'window', id: 5 }, null, 'check', {
      voiceEnabled: () => true,
      hasToken: () => true,
    })).toBe(false);
  });

  it('installs every handler on both sessions', () => {
    const { app, browser } = setup();
    for (const s of [app, browser]) {
      expect(s.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
      expect(s.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
      expect(s.setDevicePermissionHandler).toHaveBeenCalledTimes(1);
      expect(s.setDisplayMediaRequestHandler).toHaveBeenCalledTimes(1);
    }
  });
});

describe('the microphone, for experimental voice', () => {
  const clock = { now: 0 };
  const win = (id: number) => ({ getType: () => 'window', id });
  const AUDIO = { requestingUrl: PROD_DOC, isMainFrame: true, mediaTypes: ['audio'] };
  const CHECK_AUDIO = { requestingUrl: PROD_DOC, isMainFrame: true, mediaType: 'audio' };

  beforeEach(() => {
    vi.clearAllMocks();
    clock.now = 1_000;
    _resetMicTokensForTesting(() => clock.now);
    voice.enabled = true;
  });

  it('allows an audio-only request from the window main granted the token, once', () => {
    const { app, request } = setup();
    grantMicToken(5);
    expect(request(app, win(5), 'media', AUDIO)).toBe(true);
    expect(request(app, win(5), 'media', AUDIO)).toBe(false);
  });

  it('a check answers from the token without using it up, and agrees once it is used', () => {
    const { app, request, check } = setup();
    expect(check(app, win(5), 'media', CHECK_AUDIO)).toBe(false);
    grantMicToken(5);
    expect(check(app, win(5), 'media', CHECK_AUDIO)).toBe(true);
    expect(check(app, win(5), 'media', CHECK_AUDIO)).toBe(true);
    expect(request(app, win(5), 'media', AUDIO)).toBe(true);
    expect(check(app, win(5), 'media', CHECK_AUDIO)).toBe(false);
  });

  it.each([
    ['a Windows file entry', WIN_ENTRY, `${WIN_ENTRY}#/dispatcher`],
    ['the dev server', DEV_ENTRY, 'http://localhost:3000/main_window#/dispatcher'],
  ])('works the same from %s: nothing in the gate is macOS-only', (_name, entry, doc) => {
    const { app, request, check } = setup(entry);
    grantMicToken(5);
    expect(check(app, win(5), 'media', { requestingUrl: doc, isMainFrame: true, mediaType: 'audio' })).toBe(true);
    expect(request(app, win(5), 'media', { requestingUrl: doc, isMainFrame: true, mediaTypes: ['audio'] })).toBe(true);
    expect(request(app, win(5), 'media', { requestingUrl: doc, isMainFrame: true, mediaTypes: ['audio'] })).toBe(false);
  });

  describe.each(['darwin', 'win32', 'linux'] as const)('on %s', (platform) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    beforeEach(() => { Object.defineProperty(process, 'platform', { ...original, value: platform }); });
    afterEach(() => { Object.defineProperty(process, 'platform', original); });

    it('decides only from the session handler: granted once with the token, refused without it, for video, with the flag off, from a subframe', () => {
      const entry = platform === 'win32' ? WIN_ENTRY : PROD_ENTRY;
      const doc = `${entry}#/dispatcher`;
      const audio = { requestingUrl: doc, isMainFrame: true, mediaTypes: ['audio'] };
      const { app, request, check } = setup(entry);
      expect(process.platform).toBe(platform);
      expect(request(app, win(5), 'media', audio)).toBe(false);
      grantMicToken(5);
      expect(request(app, win(5), 'media', { ...audio, mediaTypes: ['video'] })).toBe(false);
      expect(request(app, win(5), 'media', { ...audio, isMainFrame: false })).toBe(false);
      voice.enabled = false;
      expect(request(app, win(5), 'media', audio)).toBe(false);
      voice.enabled = true;
      expect(check(app, win(5), 'media', { requestingUrl: doc, isMainFrame: true, mediaType: 'audio' })).toBe(true);
      expect(request(app, win(5), 'media', audio)).toBe(true);
      expect(request(app, win(5), 'media', audio)).toBe(false);
    });
  });

  it("records each app window's microphone request answer, so a refusal can name Clubhouse; checks record nothing", () => {
    const { app, request, check } = setup();
    expect(lastMicDecision(5)).toBe('none');
    grantMicToken(5);
    check(app, win(5), 'media', CHECK_AUDIO);
    expect(lastMicDecision(5)).toBe('none');
    expect(request(app, win(5), 'media', AUDIO)).toBe(true);
    expect(lastMicDecision(5)).toBe('granted');
    expect(request(app, win(5), 'media', AUDIO)).toBe(false);
    expect(lastMicDecision(5)).toBe('refused');
    request(app, { getType: () => 'webview', id: 9 }, 'media', AUDIO);
    expect(lastMicDecision(9)).toBe('none');
    request(app, win(10), 'clipboard-read', { requestingUrl: PROD_DOC, isMainFrame: true });
    expect(lastMicDecision(10)).toBe('none');
  });

  it('refuses without a token', () => {
    const { app, request } = setup();
    expect(request(app, win(5), 'media', AUDIO)).toBe(false);
  });

  it('refuses once the token has expired', () => {
    const { app, request } = setup();
    grantMicToken(5);
    clock.now += MIC_TOKEN_TTL_MS;
    expect(request(app, win(5), 'media', AUDIO)).toBe(false);
    clock.now -= MIC_TOKEN_TTL_MS;
    expect(request(app, win(5), 'media', AUDIO)).toBe(false);
  });

  it("refuses another window's token, and leaves it for that window", () => {
    const { app, request } = setup();
    grantMicToken(5);
    expect(request(app, win(6), 'media', AUDIO)).toBe(false);
    expect(request(app, { getType: () => 'window' }, 'media', AUDIO)).toBe(false);
    expect(request(app, win(5), 'media', AUDIO)).toBe(true);
  });

  it.each([
    ['the camera', { mediaTypes: ['video'] }],
    ['the camera with the microphone', { mediaTypes: ['audio', 'video'] }],
    ['no media type', { mediaTypes: [] }],
    ['a missing media type', { mediaTypes: undefined }],
    ['a media type that is not a list', { mediaTypes: 'audio' }],
    ['an array-like object mimicking audio', { mediaTypes: { length: 1, 0: 'audio' } }],
  ])('refuses %s, and keeps the token', (_name, media) => {
    const { app, request } = setup();
    grantMicToken(5);
    expect(request(app, win(5), 'media', { ...AUDIO, ...media })).toBe(false);
    expect(request(app, win(5), 'media', AUDIO)).toBe(true);
  });

  it('refuses a check for the camera', () => {
    const { app, check } = setup();
    grantMicToken(5);
    expect(check(app, win(5), 'media', { ...CHECK_AUDIO, mediaType: 'video' })).toBe(false);
    expect(check(app, win(5), 'media', { ...CHECK_AUDIO, mediaType: 'unknown' })).toBe(false);
  });

  it('refuses with the voice flag off, even holding a token', () => {
    const { app, request, check } = setup();
    grantMicToken(5);
    voice.enabled = false;
    expect(check(app, win(5), 'media', CHECK_AUDIO)).toBe(false);
    expect(request(app, win(5), 'media', AUDIO)).toBe(false);
  });

  it.each([
    ['a subframe', win(5), { ...AUDIO, isMainFrame: false }],
    ['a missing isMainFrame', win(5), { requestingUrl: PROD_DOC, mediaTypes: ['audio'] }],
    ['another origin', win(5), { ...AUDIO, requestingUrl: 'https://example.com/' }],
    ['a file outside the renderer folder', win(5), { ...AUDIO, requestingUrl: 'file:///tmp/evil/index.html' }],
    ['a page on another scheme', win(5), { ...AUDIO, requestingUrl: 'other-app://p-123/page.html' }],
    ['a webview', { getType: () => 'webview', id: 5 }, AUDIO],
    ['null webContents', null, AUDIO],
  ])('refuses %s, holding a token', (_name, wc, details) => {
    const { app, request } = setup();
    grantMicToken(5);
    expect(request(app, wc, 'media', details)).toBe(false);
    expect(request(app, win(5), 'media', AUDIO)).toBe(true);
  });

  it('a voice flag that throws while deciding is a refusal, answered once', () => {
    const { app } = setup();
    grantMicToken(5);
    voice.enabled = true;
    const cb = vi.fn();
    app.request(win(5), 'media', cb, { ...AUDIO, get isMainFrame(): boolean { throw new Error('boom'); } });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(false);
  });

  it('the Browser webview session refuses the microphone, token or not', () => {
    const { browser, request, check } = setup();
    grantMicToken(5);
    expect(request(browser, win(5), 'media', AUDIO)).toBe(false);
    expect(check(browser, win(5), 'media', CHECK_AUDIO)).toBe(false);
    expect(request(browser, { getType: () => 'webview', id: 5 }, 'media', { ...AUDIO, requestingUrl: 'https://example.com/' })).toBe(false);
  });

  it('devices and display capture stay refused with a token', () => {
    const { app } = setup();
    grantMicToken(5);
    expect(app.device({ deviceType: 'usb', origin: 'file://' })).toBe(false);
    const cb = vi.fn();
    app.display({ frame: null, securityOrigin: 'file://' }, cb);
    expect(cb).toHaveBeenCalledWith(null);
  });
});

describe('app document scope', () => {
  it('scopes file entries to their folder and http entries to their origin', () => {
    expect(appDocumentScope(PROD_ENTRY)).toEqual({
      protocol: 'file:',
      origin: 'file://',
      folder: '/Applications/Clubhouse.app/Contents/Resources/app/.webpack/renderer/main_window/',
    });
    expect(appDocumentScope(DEV_ENTRY)).toEqual({ protocol: 'http:', origin: 'http://localhost:3000' });
    expect(isAppDocumentUrl(appDocumentScope(PROD_ENTRY), undefined)).toBe(false);
  });
});
