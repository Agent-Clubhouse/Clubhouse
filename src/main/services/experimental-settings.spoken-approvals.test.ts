import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/test-app' },
}));

const previewEligible = vi.hoisted(() => ({ value: true }));
vi.mock('./preview-eligible', () => ({ isPreviewEligible: () => previewEligible.value }));

const saved = vi.hoisted(() => ({ text: '{}', exists: true }));
vi.mock('fs', async () => {
  const { atomicFsPromises } = await import('../../../test/atomic-fs-mock');
  const writeFile = vi.fn(async () => {});
  return {
    existsSync: vi.fn(() => saved.exists),
    readFileSync: vi.fn(() => { if (!saved.exists) throw new Error('ENOENT'); return saved.text; }),
    promises: { ...atomicFsPromises(writeFile), writeFile },
  };
});

import { resetAllSettingsStoresForTests } from './settings-store';
import { getSettings } from './experimental-settings';
import { AZURE_VOICE_LIVE_PROVIDER_ID, GPT_LIVE_DESCRIPTOR, VOICE_SPOKEN_APPROVALS_FLAG, spokenApprovalsFor as spokenApprovalsForFlags, type VoiceBackendInfo } from '../../shared/voice';

/** What voice-session-service and voice-backends read: the saved flags through experimental-settings. */
const spokenApprovalsFor = (info: { supportsVoiceApprovals?: boolean }) => spokenApprovalsForFlags(info, getSettings());
const isSpokenApprovalsOn = () => spokenApprovalsFor({ supportsVoiceApprovals: true });

/** Spoken approvals: its own opt-in, off unless saved true, in every build, whatever Voice reads. */
describe.each([true, false])('Spoken approvals, preview-eligible %s', (eligible) => {
  beforeEach(() => {
    resetAllSettingsStoresForTests();
    previewEligible.value = eligible;
    saved.exists = true;
  });

  it('is off on a fresh profile (no settings file)', () => {
    saved.exists = false;
    expect(isSpokenApprovalsOn()).toBe(false);
    expect(spokenApprovalsFor(GPT_LIVE_DESCRIPTOR)).toBe(false);
  });

  it('is off with nothing saved for it, Voice on by default', () => {
    saved.text = '{}';
    expect(isSpokenApprovalsOn()).toBe(false);
  });

  it('is off after migrating saved preview voice settings that never had it', () => {
    saved.text = JSON.stringify({ voiceDispatcher: true, voiceAzureLive: true, voiceRemoteCalls: true, voiceGroupCalls: true });
    expect(isSpokenApprovalsOn()).toBe(false);
    expect(spokenApprovalsFor(GPT_LIVE_DESCRIPTOR)).toBe(false);
  });

  it('is off when saved false, and on only when saved true', () => {
    saved.text = JSON.stringify({ [VOICE_SPOKEN_APPROVALS_FLAG]: false });
    expect(isSpokenApprovalsOn()).toBe(false);
    resetAllSettingsStoresForTests();
    saved.text = JSON.stringify({ [VOICE_SPOKEN_APPROVALS_FLAG]: true });
    expect(isSpokenApprovalsOn()).toBe(true);
    expect(spokenApprovalsFor(GPT_LIVE_DESCRIPTOR)).toBe(true);
  });

  it('never applies to a backend without spoken approvals (Azure Voice Live), even when on', () => {
    saved.text = JSON.stringify({ [VOICE_SPOKEN_APPROVALS_FLAG]: true });
    const azure: VoiceBackendInfo = { ...GPT_LIVE_DESCRIPTOR, id: AZURE_VOICE_LIVE_PROVIDER_ID, supportsVoiceApprovals: false };
    expect(spokenApprovalsFor(azure)).toBe(false);
    expect(spokenApprovalsFor({})).toBe(false);
  });
});
