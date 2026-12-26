import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isRemoteAgentDetails, REMOTE_DETAILS_CARD_IDS, REMOTE_DETAILS_MAX_BYTES, REMOTE_DETAILS_MAX_ROWS,
  type RemoteAgentDetails, type RemoteDetailsCard,
} from '../../shared/remote-agent-details';
import { card, display, row, section, selectedConnectionPageEnvelope } from './remote-details-presentation';

afterEach(() => { vi.useRealTimers(); });

describe('display', () => {
  it('redacts the entire credential even when only a prefix would fit', () => {
    const prefix = 'Connected as client ';
    expect(display(prefix + 'sk-' + 'x'.repeat(32), 32)).toBe(prefix + '<redacted>');
    expect(display('token=hidden ' + 'z'.repeat(80), 44)).toBe('token=<redacted> zzz… [text truncated]');
  });

  it('scrubs secrets before replacing controls and leaves printable Unicode alone', () => {
    expect(display('token=one\0two ready\t外\n\x1f!\x7f')).toBe('token=<redacted> ready 外  ! ');
  });

  it.each([32, 2048])('cuts only above the %i character limit, reserving 24 characters', (max) => {
    const full = 'A' + 'b'.repeat(max - 1);
    const limit = max === 2048 ? undefined : max;
    expect(display(full, limit)).toBe(full);
    expect(display(full + 'c', limit)).toBe(full.slice(0, max - 24) + '… [text truncated]');
  });
});

describe('Details cards', () => {
  it('starts with a clean card observed at the current host time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(123456789);
    const expected: RemoteDetailsCard = {
      id: 'settings', title: 'Saved settings', state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 123456789,
    };
    expect(card('settings', 'Saved settings')).toStrictEqual(expected);
  });

  it('skips missing values but displays zero and false, sanitizing both columns', () => {
    const c = card('settings', 'Settings');
    for (const value of [undefined, null, '']) row(c, 'absent', value);
    row(c, 'Count', 0);
    row(c, 'Enabled', false);
    row(c, 'Host\npassword=private', 'API_key=secret\tconnected');
    expect(c.rows).toStrictEqual([
      { label: 'Count', value: '0' },
      { label: 'Enabled', value: 'false' },
      { label: 'Host password=<redacted>', value: 'API_key=<redacted> connected' },
    ]);
    expect(c.omitted).toBe(0);
  });

  it('keeps the first full set of rows and counts only additional displayable rows', () => {
    const c = card('actions', 'Actions');
    for (let i = 0; i < REMOTE_DETAILS_MAX_ROWS + 2; i++) row(c, 'Index', i);
    row(c, 'absent', null);
    expect(c.rows).toHaveLength(REMOTE_DETAILS_MAX_ROWS);
    expect(c.rows.at(-1)).toEqual({ label: 'Index', value: String(REMOTE_DETAILS_MAX_ROWS - 1) });
    expect(c.omitted).toBe(2);
  });

  it('lets synchronous and asynchronous sections finish populating the card', async () => {
    const c = card('session', 'Session');
    await section(c, () => { c.summary = 'Connected'; });
    let release: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const notesAtCompletion = section(c, async () => {
      await ready;
      c.notes.push(c.summary);
    }).then(() => c.notes.slice());
    release();
    expect(await notesAtCompletion).toEqual(['Connected']);
    expect(c.state).toBe('ok');
  });

  it.each(['throw', 'reject'])('appends only safe host diagnostics on %s', async (failure) => {
    const c = card('session', 'Session');
    c.notes.push('Existing notice');
    const before = structuredClone(c);
    const fail = () => { throw new Error('private host path'); };
    await section(c, failure === 'throw' ? fail : async () => fail());
    expect(c).toStrictEqual({
      ...before, state: 'error', summary: 'Couldn’t read from host',
      notes: ['Existing notice', 'Couldn’t read this section. Refresh to try again.'],
    });
  });
});

function details(...cards: RemoteDetailsCard[]): RemoteAgentDetails {
  return {
    version: 1, agentId: 'a', readOnly: true, readAt: 20, providerId: 'copilot', running: true, status: 'running',
    spawnedAt: 1, sessionId: 's', nativeSessionId: null, settings: null, connectionPages: 1, cards,
  };
}

function connections(): RemoteDetailsCard {
  return {
    ...card('connections', 'Connections'), summary: 'Outgoing', notes: ['Saved on host'],
    rows: [{ label: 'Peer', value: 'North' }, { label: 'Peer', value: 'South' }],
    connectionPage: { source: 'outgoing', offset: 0, projectOffset: 0, next: null, known: 2, complete: true },
  };
}

const notice = 'Source field text was truncated to fit the page envelope. Every selected record and field remains represented.';
const bytes = (value: RemoteAgentDetails) => Buffer.byteLength(JSON.stringify(value));

// Include the wire flags in the budget, even when they aren't present on the input yet.
function envelope(...cards: RemoteDetailsCard[]): RemoteAgentDetails {
  return { ...details(...cards), connectionPageEnvelope: 1, connectionPageOnly: true };
}

describe('selectedConnectionPageEnvelope', () => {
  it('leaves missing and failed Connections pages intact even on a tiny budget', () => {
    const failed = card('connections', 'Connections');
    failed.state = 'error';
    for (const result of [details(card('session', 'Session')), details(failed)]) {
      const before = structuredClone(result);
      selectedConnectionPageEnvelope(result, 1);
      expect(result).toStrictEqual(before);
    }
  });

  it('keeps only the selected body and removes unrelated evidence, settings and other pages', () => {
    const selected = connections();
    const cards = REMOTE_DETAILS_CARD_IDS.map((id) => id === 'connections' ? selected : card(id, id));
    const other = cards[0];
    other.omitted = 3;
    other.rows.push({ label: 'a', value: '1' }, { label: 'b', value: '2' });
    other.notes.push('local notice');
    const result: RemoteAgentDetails = {
      ...details(...cards),
      settings: {
        version: 1, agentId: 'a', readOnly: true, provider: 'Copilot', model: 'default', runtime: 'chat',
        access: 'ask', executionPolicy: 'default', autoSleep: null, context: null,
        setup: { state: 'ok', managed: false, template: null, instructions: '', skills: [], mcps: [] },
      },
      providerEvidenceState: 'current',
      providerEvidence: {
        version: 1, agentId: 'a', runId: 'r', sessionId: 's', nativeSessionId: null, providerId: 'copilot',
        driver: 'copilot_sdk', startedAt: 1, startSeq: 1, readAt: 20, lastSeq: 1, completeFromStart: true,
        values: {}, observedAt: {}, omitted: {},
      },
      outgoingWires: { source: 'selected-outgoing-binding-records', state: 'unavailable', reason: 'changed' },
      helperPage: {
        version: 1, source: 'selected-direct-helpers', state: 'ok', offset: 0, next: null, total: 0,
        liveCount: 0, disposedCount: 0, pendingCount: 0, rows: [], pending: [], notes: [],
      },
      inventoryPages: 1, inventorySources: ['selected-managed-skills'], inventoryPageOnly: true,
      inventoryPage: {
        version: 1, source: 'selected-managed-skills', state: 'unavailable', reason: 'changed', offset: 0, observedAt: 2, notes: [],
      },
    };
    const expected = cards.map((c): RemoteDetailsCard => c === selected ? structuredClone(c) : {
      ...c, requested: false, rows: [], notes: [], omitted: c === other ? 5 : 0,
      summary: 'Not included in this selected Connections page',
    });

    selectedConnectionPageEnvelope(result);
    expect(result).toStrictEqual(envelope(...expected));
    expect(isRemoteAgentDetails(result, 'a')).toBe(true);
  });

  it.each([undefined, 0, -1, 1.5, NaN, Infinity, REMOTE_DETAILS_MAX_BYTES * 2])(
    'uses the host ceiling for a budget of %s bytes', (budget) => {
      const c = connections();
      c.rows = Array.from({ length: REMOTE_DETAILS_MAX_ROWS }, () => ({ label: 'L'.repeat(1500), value: 'V'.repeat(1500) }));
      const result = details(c);
      expect(bytes(result)).toBeGreaterThan(REMOTE_DETAILS_MAX_BYTES);
      selectedConnectionPageEnvelope(result, budget);
      expect(bytes(result)).toBeLessThanOrEqual(REMOTE_DETAILS_MAX_BYTES);
      expect(c.rows).toHaveLength(REMOTE_DETAILS_MAX_ROWS);
      expect(c.rows[0].value).toBe('V'.repeat(1000) + '… [text truncated]');
    },
  );

  it('leaves a multibyte page at the exact byte limit alone and shrinks it one byte below', () => {
    const c = connections();
    c.rows[0].value = '猫'.repeat(1400);
    const expected = envelope(structuredClone(c));
    const result = details(c);
    selectedConnectionPageEnvelope(result, bytes(expected));
    expect(result).toStrictEqual(expected);
    selectedConnectionPageEnvelope(result, bytes(expected) - 1);
    expect(c.rows[0].value).toBe('猫'.repeat(1000) + '… [text truncated]');
  });

  it('honors even a one-byte budget on a selected page', () => {
    expect(() => selectedConnectionPageEnvelope(details(connections()), 1)).toThrow(new Error('details_page_limit'));
  });

  it.each([1024, 512, 256, 128, 64])('stops at the first fitting field size of %i', (limit) => {
    const c = connections();
    c.rows[0] = { label: 'L'.repeat(1800), value: 'V'.repeat(1800) };
    c.summary = 'S'.repeat(1800);
    c.notes = ['N'.repeat(1800)];
    const expected = structuredClone(c);
    const cut = (text: string) => text.slice(0, limit - 24) + '… [text truncated]';
    expected.summary = cut(c.summary);
    expected.rows[0] = { label: cut(c.rows[0].label), value: cut(c.rows[0].value) };
    expected.notes = [cut(c.notes[0]), limit === 64 ? cut(notice) : notice];
    const result = details(c);
    const target = envelope(expected);
    selectedConnectionPageEnvelope(result, bytes(target));
    expect(result).toStrictEqual(target);
  });

  it.each([19, 20])('preserves up to 19 of %i source notes and reports any omission', (count) => {
    const c = connections();
    c.notes = Array.from({ length: count }, (_, i) => 'Note ' + i);
    // Evicting a large last note alone could make the page fit. Fields still get the first 1024-character cut.
    if (count === 20) c.notes[19] = 'X'.repeat(1500);
    c.rows[0].value = 'v'.repeat(2000);
    const kept = c.notes.slice(0, 19);
    selectedConnectionPageEnvelope(details(c), bytes(envelope(c)) - 1);
    expect(c.rows[0].value).toBe('v'.repeat(1000) + '… [text truncated]');
    expect(c.notes).toStrictEqual([...kept, count === 20 ? notice + ' 1 additional notice omitted.' : notice]);
  });

  it('fails when even the smallest page exceeds the UTF-8 budget', () => {
    const c = connections();
    c.rows[0].value = '界'.repeat(500);
    const smallest = structuredClone(c);
    smallest.rows[0].value = '界'.repeat(40) + '… [text truncated]';
    smallest.notes.push(notice.slice(0, 40) + '… [text truncated]');
    const expected = envelope(smallest);
    const budget = bytes(expected) - 1;
    expect(JSON.stringify(expected).length).toBeLessThan(budget);
    const result = details(c);
    expect(() => selectedConnectionPageEnvelope(result, budget)).toThrow(new Error('details_page_limit'));
    expect(result).toStrictEqual(expected);
  });
});
