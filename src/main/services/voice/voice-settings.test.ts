import { app } from 'electron';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { setSettingsStoreAuditor } from '../settings-store';
import { _resetVoiceSettingsForTesting, readVoiceChoices, saveVoiceChoices } from './voice-settings';

const azureEndpoint = 'https://speech.services.ai.azure.com';
const azureTenantId = 'abcdefab-1234-4321-abcd-0123456789ab';
const saved = { provider: 'azure', voices: { azure: 'Aria' }, azureEndpoint, azureTenantId };
const audit = vi.fn();
let directory: string;
let file: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'voice-settings-'));
  file = join(directory, 'voice-settings.json');
  vi.spyOn(app, 'getPath').mockReturnValue(directory);
  setSettingsStoreAuditor(audit);
});

afterEach(() => {
  setSettingsStoreAuditor(null);
  _resetVoiceSettingsForTesting();
  removeTestTempDirSync(directory);
});

describe('voice settings', () => {
  it('starts with no provider or voices', () => {
    expect(readVoiceChoices()).toStrictEqual({ provider: '', voices: {} });
  });

  it('cleans saved choices without discarding a well-formed retired provider', () => {
    const longest = 'A'.repeat(64);
    writeFileSync(file, JSON.stringify({
      provider: 'retired',
      voices: {
        retired: 'en-US:Voice_2', short: 'A', long: longest, oversized: longest + 'A',
        empty: '', bad: 'two.words', 'bad id': 'Jane', numeric: 7,
      },
      azureEndpoint: azureEndpoint.toUpperCase() + '/', azureTenantId: azureTenantId.toUpperCase(),
      providerChoiceVersion: 3, extra: 'ignored',
    }));
    expect(readVoiceChoices()).toStrictEqual({
      provider: 'retired', voices: { retired: 'en-US:Voice_2', short: 'A', long: longest },
      azureEndpoint, azureTenantId, providerChoiceVersion: 3,
    });
  });

  it.each([-1, 1.5])('drops invalid settings including choice version %s', (providerChoiceVersion) => {
    writeFileSync(file, JSON.stringify({
      provider: 'bad id', azureEndpoint: 'https://example.org', azureTenantId: 'bad', providerChoiceVersion,
    }));
    expect(readVoiceChoices()).toStrictEqual({ provider: '', voices: {} });
  });

  it('keeps a cached snapshot separate from caller edits and later disk changes', () => {
    writeFileSync(file, JSON.stringify(saved));
    const result = readVoiceChoices();
    result.voices.azure = 'changed';
    writeFileSync(file, '{}');
    expect(readVoiceChoices()).toStrictEqual(saved);
  });

  it('persists a fresh provider pick and the normalized Azure configuration together', async () => {
    const result = await saveVoiceChoices({
      provider: 'azure', voice: 'Aria', azureEndpoint: ` ${azureEndpoint}/ `, azureTenantId: azureTenantId.toUpperCase(),
    });
    const expected = { ...saved, providerChoiceVersion: 1 };
    expect(result).toStrictEqual(expected);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toStrictEqual(expected);
    expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: 'voice' }));
  });

  it('changes a voice without upgrading a preview selection', async () => {
    writeFileSync(file, JSON.stringify(saved));
    expect(await saveVoiceChoices({ voice: 'Jane' })).toStrictEqual({ ...saved, voices: { azure: 'Jane' } });
  });

  it('records an explicit selection reset and retains voices across a provider switch', async () => {
    writeFileSync(file, JSON.stringify(saved));
    expect(await saveVoiceChoices({ provider: '' })).toStrictEqual({
      ...saved, provider: '', providerChoiceVersion: 1,
    });
    expect(await saveVoiceChoices({ provider: 'other', voice: 'Jane' })).toStrictEqual({
      ...saved, provider: 'other', voices: { azure: 'Aria', other: 'Jane' }, providerChoiceVersion: 1,
    });
  });

  it.each(['', '   '])('clears blank Azure settings (%j) without losing the voice or version', async (blank) => {
    writeFileSync(file, JSON.stringify({ ...saved, providerChoiceVersion: 3 }));
    expect(await saveVoiceChoices({ azureEndpoint: blank, azureTenantId: blank })).toStrictEqual({
      provider: 'azure', voices: saved.voices, providerChoiceVersion: 3,
    });
  });

  it.each([
    [{ azureEndpoint: 'http://speech.services.ai.azure.com' }, /https Azure Foundry/],
    [{ azureTenantId: 'invalid' }, /GUID/],
  ] as const)('rejects %o before saving any part of the update', async (invalid, message) => {
    const original = JSON.stringify(saved);
    writeFileSync(file, original);
    await expect(saveVoiceChoices({ provider: 'other', voice: 'new', ...invalid })).rejects.toThrow(message);
    expect(readVoiceChoices()).toStrictEqual(saved);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(audit).not.toHaveBeenCalled();
  });
});
