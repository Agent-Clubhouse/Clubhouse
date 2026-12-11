import { describe, it, expect, vi } from 'vitest';

vi.mock('../experimental-settings', () => ({ getSettings: () => ({}), isGraduatedFeatureOn: () => false }));
vi.mock('../../util/shell', () => ({ getShellEnvironment: () => ({}), readLoginShellEnvironmentUncached: async () => null }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { VoiceApiKey } from './voice-credentials';
import { LIVE_REDACTED, liveErrorDetail, redactLiveText } from './live-redaction';

// Fake values only.
const KEY = 'sk-test-REDACTSENTINEL-0123456789abcdef';
/** A key with no well-known shape: only the exact-value pass can catch it. */
const ODD_KEY = 'plainREDACTSENTINELvalue42';
const SDP = [
  'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=ice-ufrag:REDACTSENTINELu', 'a=ice-pwd:REDACTSENTINELpassword', 'a=fingerprint:sha-256 AA:REDACTSENTINEL', '',
].join('\r\n');

describe('redactLiveText', () => {
  it.each([
    ['the key by its shape', `Incorrect API key provided: ${KEY}`],
    ['a key of any shape, by its exact value', `token ${ODD_KEY} rejected`],
    ['an Authorization header', `{"Authorization":"Bearer ${ODD_KEY}"}`],
    ['an Authorization line', `Authorization: Bearer ${ODD_KEY}\r\nHost: x`],
    ['a whole SDP', `offer was:\r\n${SDP}`],
    ['stray SDP credential lines', 'saw a=ice-pwd:REDACTSENTINELpw and a=ice-ufrag:REDACTSENTINELu and a=fingerprint:sha-256 REDACTSENTINEL'],
    ['a JSON-escaped SDP', `{"detail":"bad","request":{"transport":{"sdp":${JSON.stringify(SDP)}}}}`],
    ['a twice-escaped SDP', JSON.stringify({ message: `body: ${JSON.stringify({ sdp: SDP })}` })],
    ['an escaped SDP credential line on its own', 'x\\r\\na=ice-pwd:REDACTSENTINELpw\\r\\n'],
    ['a flattened one-line SDP', SDP.replace(/\r\n/g, ' ')],
  ])('removes %s', (_n, text) => {
    const out = redactLiveText(text, new VoiceApiKey(ODD_KEY));
    expect(out).not.toContain('REDACTSENTINEL');
  });

  it('blanks every line of an escaped or flattened SDP, not only the credential lines', () => {
    for (const text of [JSON.stringify({ sdp: SDP }), `offer: ${SDP.replace(/\r\n/g, ' ')}`]) {
      const out = redactLiveText(text);
      expect(out).not.toContain('IN IP4');
      expect(out).not.toContain('UDP/TLS');
      expect(out).toMatch(/<sdp \d+ chars>/);
    }
  });

  it('ends a plain-text SDP at its last line, so a hint after it survives', () => {
    for (const text of [`bad offer:\r\n${SDP}\r\n(code sdp_invalid)`, `bad offer:\n${SDP.replace(/\r\n/g, '\n')}(code sdp_invalid)`]) {
      const out = redactLiveText(text);
      expect(out).not.toContain('REDACTSENTINEL');
      expect(out).not.toContain('IN IP4');
      expect(out).toContain('(code sdp_invalid)');
      expect(out).toMatch(/<sdp \d+ chars>/);
    }
  });

  it.each([' | ', '; ', ' , ', '\t'])('blanks a one-line SDP joined with %j', (sep) => {
    const out = redactLiveText(`offer: ${SDP.split('\r\n').join(sep)}`);
    expect(out).not.toContain('REDACTSENTINEL');
    expect(out).not.toContain('IN IP4');
    expect(out).not.toContain('UDP/TLS');
  });

  it('blanks an SDP whose lines end in a lone CR', () => {
    const out = redactLiveText(`offer:\r${SDP.replace(/\r\n/g, '\r')}`);
    expect(out).not.toContain('REDACTSENTINEL');
    expect(out).not.toContain('IN IP4');
    expect(out).toMatch(/<sdp \d+ chars>/);
  });

  it.each([
    ['a stray candidate line', 'saw a=candidate:1 1 udp 2122260223 192.0.2.77 54400 typ host REDACTSENTINEL'],
    ['a stray connection line', 'peer at c=IN IP4 192.0.2.77 REDACTSENTINEL, then failed'],
    ['an escaped candidate line', 'x\\r\\na=candidate:1 1 udp 1 198.51.100.9 9 typ host REDACTSENTINEL\\r\\n'],
    ['an IPv6 connection line', 'c=IN IP6 2001:db8::REDACTSENTINEL'],
  ])('blanks %s', (_n, text) => {
    const out = redactLiveText(text);
    expect(out).not.toContain('REDACTSENTINEL');
    expect(out).not.toMatch(/192\.0\.2\.77|198\.51\.100\.9|2001:db8/);
  });

  it.each([
    ['joined by <br>', 'v=0<br>o=- 4611731400430051336 2 IN IP4 198.51.100.7<br>s=-<br>t=0 0'],
    ['joined by six spaces', 'v=0      o=- 4611731400430051336 2 IN IP4 198.51.100.7      s=-'],
    ['an IPv6 origin alone', 'origin was o=alice 99 3 IN IP6 2001:db8::7 then nothing'],
  ])('blanks the origin line of an SDP %s', (_name, text) => {
    const out = redactLiveText(text);
    expect(out).not.toContain('4611731400430051336');
    expect(out).not.toContain('198.51.100.7');
    expect(out).not.toContain('2001:db8::7');
    expect(out).toContain(`o=${LIVE_REDACTED}`);
  });

  it('keeps the JSON around an escaped SDP', () => {
    const out = redactLiveText(`{"detail":"bad offer","sdp":${JSON.stringify(SDP)},"code":"x"}`);
    expect(out).toMatch(/^\{"detail":"bad offer","sdp":"<sdp \d+ chars>","code":"x"\}$/);
  });

  it('keeps ordinary text and says where something went', () => {
    expect(redactLiveText('HTTP 429: rate limit reached for requests')).toBe('HTTP 429: rate limit reached for requests');
    expect(redactLiveText(`key ${KEY}`)).toContain(LIVE_REDACTED);
    expect(redactLiveText(`x\r\n${SDP}`)).toMatch(/<sdp \d+ chars>/);
  });
});

describe('liveErrorDetail', () => {
  it('scrubs, flattens and cuts an error', () => {
    const detail = liveErrorDetail(new TypeError(`failed\nwith ${KEY} ${'x'.repeat(1000)}`), new VoiceApiKey(KEY));
    expect(detail.startsWith('TypeError: failed with')).toBe(true);
    expect(detail).not.toContain('REDACTSENTINEL');
    expect(detail.length).toBeLessThanOrEqual(301);
  });

  it('reads nothing from a non-error, non-string', () => {
    expect(liveErrorDetail({ message: KEY })).toBe('');
  });
});
