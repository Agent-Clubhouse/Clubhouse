import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { app } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as atomic from '../../util/atomic-file';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { AZURE_VOICE_LIVE_PROVIDER_ID, type VoiceDisclosureBinding, type VoiceDisclosureNoticeInput } from '../../../shared/voice';
import {
  _resetVoiceDisclosureForTesting, acceptVoiceDisclosure, buildVoiceDisclosureContext, defaultVoiceDisclosureContext,
  invalidatePendingVoiceDisclosures, issueVoiceDisclosurePrompt, isVoiceDisclosureAccepted,
} from './disclosure';

const input: VoiceDisclosureNoticeInput = {
  provider: AZURE_VOICE_LIVE_PROVIDER_ID, label: 'Azure Voice Live', audioRecipient: 'Azure', providerOwner: 'Microsoft',
  intendedHost: 'speech.services.ai.azure.com', keySource: { source: 'entra', command: 'az' },
  activePerMin: null, standbyPerMin: null, standbyAfterS: 60,
};
const azure = buildVoiceDisclosureContext(input);
const gpt = defaultVoiceDisclosureContext();

function metadata({ provider, version, noticeHash, intendedHost }: typeof azure) {
  return { provider, version, noticeHash, intendedHost };
}

function challenge(ctx = azure): VoiceDisclosureBinding {
  const prompt = issueVoiceDisclosurePrompt(ctx);
  return { ...metadata(prompt), session: prompt.session };
}

let directory: string;
let file: string;
beforeEach(() => {
  directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'notice-')));
  file = path.join(directory, 'voice-disclosure.json');
  vi.spyOn(app, 'getPath').mockReturnValue(directory);
});

afterEach(() => {
  _resetVoiceDisclosureForTesting();
  vi.restoreAllMocks();
  removeTestTempDirSync(directory);
});

it('freezes a copy of the displayed notice and hashes its exact ordered fields as UTF-8', () => {
  const bullets = ['Consent to café audio', 'Recipient'];
  const ctx = buildVoiceDisclosureContext(input, bullets);
  const bytes = JSON.stringify({ version: 1, provider: input.provider, intendedHost: input.intendedHost, bullets });
  bullets.reverse();
  expect(ctx.noticeHash).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(ctx.bullets).toEqual(['Consent to café audio', 'Recipient']);
  expect(Object.isFrozen(ctx)).toBe(true);
  expect(Object.isFrozen(ctx.bullets)).toBe(true);
});

it('persists only binding metadata and keeps independent acceptances across provider switches and reload', async () => {
  expect(await acceptVoiceDisclosure()).toBe(true);
  expect(isVoiceDisclosureAccepted(azure)).toBe(false);
  expect(await acceptVoiceDisclosure(azure, challenge())).toBe(true);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
    version: 2, accepted: true, acceptances: { [gpt.provider]: metadata(gpt), [azure.provider]: metadata(azure) },
  });
  _resetVoiceDisclosureForTesting();
  expect(isVoiceDisclosureAccepted()).toBe(true);
  expect(issueVoiceDisclosurePrompt(azure).accepted).toBe(true);
  expect(isVoiceDisclosureAccepted(buildVoiceDisclosureContext(input, ['Revised notice']))).toBe(false);
});

it('restricts boolean-only v2 consent to the unchanged default GPT notice', () => {
  fs.writeFileSync(file, JSON.stringify({ version: 2, accepted: true }));
  expect(isVoiceDisclosureAccepted()).toBe(true);
  expect(isVoiceDisclosureAccepted(azure)).toBe(false);
  expect(isVoiceDisclosureAccepted({ ...gpt, intendedHost: 'elsewhere.test' })).toBe(false);
});

it('requires a bound Azure challenge and consumes even a well-formed mismatch', async () => {
  const binding = challenge();
  expect(await acceptVoiceDisclosure(azure)).toBe(false);
  expect(await acceptVoiceDisclosure(azure, { ...binding, intendedHost: 'elsewhere.test' })).toBe(false);
  expect(await acceptVoiceDisclosure(azure, binding)).toBe(false);
  expect(fs.existsSync(file)).toBe(false);
});

it('rejects an obsolete challenge against the live context and invalidates outstanding sessions', async () => {
  const first = challenge();
  const second = challenge();
  const moved = { ...azure, intendedHost: 'new.test' };
  const forged = { ...challenge(), intendedHost: moved.intendedHost };
  expect(await acceptVoiceDisclosure(moved, forged)).toBe(false);
  expect(first.session).not.toBe(second.session);
  expect(await acceptVoiceDisclosure({ ...azure, noticeHash: 'a'.repeat(64) }, first)).toBe(false);
  invalidatePendingVoiceDisclosures();
  expect(await acceptVoiceDisclosure(azure, second)).toBe(false);
  expect(fs.existsSync(file)).toBe(false);
});

it('requires configuration for an invalid host even on the unbound GPT path', async () => {
  const ctx = { ...gpt, intendedHost: 'https://host.test/token' };
  expect(issueVoiceDisclosurePrompt(ctx)).toMatchObject({ needsConfig: true, accepted: false });
  expect(await acceptVoiceDisclosure(ctx)).toBe(false);
  expect(fs.existsSync(file)).toBe(false);
});

it('never treats a different provider or version as matching even with the same host and hash', async () => {
  expect(await acceptVoiceDisclosure({ ...gpt, provider: 'other' }, challenge(gpt))).toBe(false);
  expect(await acceptVoiceDisclosure({ ...azure, version: 2 }, challenge())).toBe(false);
  const obsolete = { ...azure, version: 2 };
  expect(await acceptVoiceDisclosure(obsolete, challenge(obsolete))).toBe(false);
  expect(fs.existsSync(file)).toBe(false);
});

it('ignores malformed binding shapes without consuming the challenge, then disallows replay', async () => {
  const binding = challenge();
  const extra = { ...binding, token: 'discard' };
  expect(await acceptVoiceDisclosure(azure, extra)).toBe(false);
  expect(fs.existsSync(file)).toBe(false);
  expect(await acceptVoiceDisclosure(azure, binding)).toBe(true);
  expect(await acceptVoiceDisclosure(azure, binding)).toBe(false);
});

it('keeps 32 valid challenges, evicting the oldest only when another configured prompt arrives', async () => {
  const bindings = Array.from({ length: 32 }, () => challenge());
  issueVoiceDisclosurePrompt({ ...azure, intendedHost: '' });
  expect(await acceptVoiceDisclosure(azure, bindings[0])).toBe(true);
  challenge();
  const last = challenge();
  expect(await acceptVoiceDisclosure(azure, bindings[1])).toBe(false);
  expect(await acceptVoiceDisclosure(azure, bindings[2])).toBe(true);
  expect(await acceptVoiceDisclosure(azure, last)).toBe(true);
});

it.each([{ version: 1, accepted: true }, { version: 2, accepted: 'true' }])(
  'rejects a stale or non-boolean legacy record %j', record => {
    fs.writeFileSync(file, JSON.stringify(record));
    expect(isVoiceDisclosureAccepted()).toBe(false);
  },
);

it('drops malformed rows and strips extra fields from retained rows on the next save', async () => {
  const row = { ...metadata(gpt), provider: 'retained' };
  fs.writeFileSync(file, JSON.stringify({ acceptances: {
    retained: { ...row, token: 'must disappear' },
    wrong_key: row,
    old: { ...row, provider: 'old', version: 1 },
    hash: { ...row, provider: 'hash', noticeHash: 'bad' },
    host: { ...row, provider: 'host', intendedHost: 'host/path' },
  } }));
  expect(await acceptVoiceDisclosure(azure, challenge())).toBe(true);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
    version: 0, accepted: false, acceptances: { retained: row, [azure.provider]: metadata(azure) },
  });
});

it('propagates a failed atomic write and consumes the session even on failure', async () => {
  const binding = challenge();
  const failure = new Error('write failed');
  vi.spyOn(atomic, 'replaceFile').mockRejectedValueOnce(failure);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(acceptVoiceDisclosure(azure, binding)).rejects.toBe(failure);
  expect(await acceptVoiceDisclosure(azure, binding)).toBe(false);
  _resetVoiceDisclosureForTesting();
  expect(isVoiceDisclosureAccepted(azure)).toBe(false);
});
