import { describe, expect, it } from 'vitest';
import fixture from '../../test/fixtures/annex-mobile/client-info-v1.json';
import { parseAnnexClientHeader, parseAnnexClientInfo, serializeAnnexClientHeader } from './annex-client-info';
import { parseControlMessage } from './annex-control-protocol';

describe('client info wire contract v1 exact bytes shared with Go', () => {
  it.each(fixture.headers)('$name $case', ({ name, value, parsed, canonical, line }) => {
    expect(`${name}: ${value}`).toBe(line);
    expect(parseAnnexClientHeader(value)).toEqual(parsed);
    expect(serializeAnnexClientHeader(parsed)).toBe(canonical);
    if (canonical) expect(Buffer.from(serializeAnnexClientHeader(parsed)!, 'ascii')).toEqual(Buffer.from(canonical, 'ascii'));
  });
  it.each(fixture.objects)('object, JSON projections and hello $case', ({ value, parsed }) => {
    expect(parseAnnexClientInfo(value)).toEqual(parsed);
    const serialized = serializeAnnexClientHeader(value);
    expect(serialized ?? '').not.toMatch(/[\r\n\u2028\u2029]/);
    expect(parseAnnexClientHeader(serialized)).toEqual(parsed);
    expect(parseControlMessage(JSON.stringify({ v: 1, type: 'hello', features: [], client: value }))).toMatchObject({ ok: true, message: { client: parsed } });
  });
  it('pins the capabilities/network client JSON shapes and canonical server bytes', () => {
    const server = fixture.headers.find((item) => item.name === 'X-Clubhouse-Server' && item.case === 'valid')!;
    const client = fixture.headers.find((item) => item.name === 'X-Clubhouse-Client' && item.case === 'valid')!;
    expect(serializeAnnexClientHeader(fixture.json.capabilities.client)).toBe(server.value);
    expect(serializeAnnexClientHeader(fixture.json.network.members[0].client)).toBe(server.value);
    expect(serializeAnnexClientHeader(fixture.json.network.members[1].client)).toBe(client.value);
    expect(fixture.json.network.members[2]).not.toHaveProperty('client');
  });
  it('keeps hello v1 and older peers compatible, even with invalid informational protocol', () => {
    const hello = (client?: unknown) => parseControlMessage(JSON.stringify({ v: 1, type: 'hello', features: ['request', 'subscribe'], ...(client !== undefined && { client }) }));
    expect(hello()).toEqual({ ok: true, message: { v: 1, type: 'hello', features: ['request', 'subscribe'] } });
    expect(hello({ version: 'bad version', protocol: 1001 })).toMatchObject({ ok: true, message: { client: null } });
    expect(hello({ ...fixture.json.capabilities.client, protocol: 999, extra: 'ignored' })).toMatchObject({ ok: true, message: { client: { protocol: 999 } } });
  });
  it('drops arrays, multi-valued headers and byte-oversized unicode without throwing', () => {
    expect(parseAnnexClientHeader(['app=clubhouse-go'])).toBeNull();
    expect(parseAnnexClientHeader('app=clubhouse-go; future=' + 'é'.repeat(256))).toBeNull();
    expect(parseAnnexClientInfo([])).toBeNull();
  });
});
