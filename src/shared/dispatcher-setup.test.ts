import { describe, expect, it } from 'vitest';
import { DEFAULT_DISPATCHER_PERSONALITY } from './dispatcher-personality';
import {
  cleanSetupInput, cleanTryItOutRequest, DISPATCHER_SETUP_STATUSES, isSetupStatus, NO_DISPATCHER_SETUP, normalizeSetupState,
} from './dispatcher-setup';
import { ICON_DATA_URL_MAX_LENGTH } from './icon-limits';

describe('saved Dispatcher setup', () => {
  it('distinguishes no offer from missing or invalid saved state', () => {
    expect(NO_DISPATCHER_SETUP).toStrictEqual({ status: 'done', upgrade: false });
    for (const input of [null, 'done', {}, { status: 'Done' }, { status: ['later'] }]) {
      expect(normalizeSetupState(input)).toBeNull();
    }
  });

  it('keeps recognized statuses and only a literal true upgrade flag', () => {
    expect(DISPATCHER_SETUP_STATUSES).toEqual(['pending', 'later', 'done']);
    for (const status of DISPATCHER_SETUP_STATUSES) {
      expect(normalizeSetupState({ status, upgrade: true, ignored: 1 })).toStrictEqual({ status, upgrade: true });
    }
    expect(isSetupStatus('done ')).toBe(false);
    expect(normalizeSetupState({ status: 'later', upgrade: 'true' })).toEqual({ status: 'later', upgrade: false });
    expect(normalizeSetupState({ status: 'pending' })).toEqual({ status: 'pending', upgrade: false });
  });
});

const draft = {
  name: '  River\n  Song  ', color: 'emerald', provider: 'codex-cli', behavior: 'thorough',
  personality: { preset: 'custom', text: '  Stay brief.\r\nBe kind.  ' },
};
const preview = {
  name: 'River Song', provider: 'codex-cli', behavior: 'thorough',
  personality: { preset: 'custom', text: 'Stay brief.\nBe kind.' },
};

describe('Dispatcher setup input', () => {
  it('returns only the cleaned choices relevant to each action', () => {
    const input = { ...draft, ignored: 'extra' };
    expect(cleanSetupInput(input)).toStrictEqual({ ...preview, color: 'emerald' });
    expect(cleanTryItOutRequest({ ...input, image: 'bad' })).toStrictEqual(preview);
    expect(cleanSetupInput({ ...draft, behavior: 'standard', personality: null }).personality)
      .toEqual(DEFAULT_DISPATCHER_PERSONALITY);
  });

  it('requires a name and color only on save', () => {
    for (const name of ['\t\n', 42]) {
      expect(() => cleanSetupInput({ ...draft, name })).toThrow('Give it a name.');
    }
    for (const color of ['', 42]) {
      expect(() => cleanSetupInput({ ...draft, color })).toThrow('Pick a color.');
    }
    expect(cleanTryItOutRequest({ provider: 'local', behavior: 'light' })).toStrictEqual({
      name: '', provider: 'local', behavior: 'light', personality: DEFAULT_DISPATCHER_PERSONALITY,
    });
  });

  it('distinguishes removing an image from keeping it and accepts the exact data URL limit', () => {
    expect(cleanSetupInput({ ...draft, image: null }).image).toBeNull();
    expect(cleanSetupInput({ ...draft, image: 42 })).not.toHaveProperty('image');
    const image = 'data:image/png;base64,'.padEnd(ICON_DATA_URL_MAX_LENGTH, 'a');
    expect(cleanSetupInput({ ...draft, image }).image).toBe(image);
    for (const invalid of [image + 'a', 'data:text/plain,hello', 'prefix:data:image/png;base64,AA==']) {
      expect(() => cleanSetupInput({ ...draft, image: invalid })).toThrow('That image can’t be used.');
    }
  });

  it('reports missing inputs for the requested action', () => {
    for (const input of [null, 'draft']) {
      expect(() => cleanSetupInput(input)).toThrow('Setup sent nothing to save.');
      expect(() => cleanTryItOutRequest(input)).toThrow('Nothing to try.');
    }
  });

  for (const clean of [cleanSetupInput, cleanTryItOutRequest]) {
    it(clean.name + ' rejects unusable providers and unrecognized behaviors', () => {
      for (const provider of ['', 42]) {
        expect(() => clean({ ...draft, provider })).toThrow('Pick what it runs on.');
      }
      expect(() => clean({ ...draft, behavior: 'heavy' })).toThrow('Pick Light, Standard or Thorough.');
    });
  }
});
