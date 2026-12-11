import { describe, expect, it } from 'vitest';
import { AZURE_VOICE_LIVE_PROVIDER_ID, GPT_LIVE_DESCRIPTOR, SPOKEN_APPROVALS_ON_DISCLOSURE, buildVoiceDisclosureBullets, type VoiceDisclosureNoticeInput } from './voice';

// The off sentence, pinned to its exact text before Spoken approvals existed (shared/voice.ts on main),
// so an existing acceptance's noticeHash still matches with the setting off.
const NEVER = 'Voice never answers approvals or permission requests. Those wait for you in Clubhouse.';
const PROVIDER_OFF = 'Voice never answers approvals or permission requests. Spoken approvals are off for this provider; approvals wait for a tap in Clubhouse.';

const gpt = (spokenApprovals?: boolean): VoiceDisclosureNoticeInput => ({
  provider: GPT_LIVE_DESCRIPTOR.id,
  label: GPT_LIVE_DESCRIPTOR.label,
  providerOwner: GPT_LIVE_DESCRIPTOR.provider,
  audioRecipient: GPT_LIVE_DESCRIPTOR.audioRecipient,
  intendedHost: 'api.openai.com',
  keySource: GPT_LIVE_DESCRIPTOR.keySource,
  pricingMode: GPT_LIVE_DESCRIPTOR.pricingMode,
  activePerMin: GPT_LIVE_DESCRIPTOR.activePerMin,
  standbyPerMin: GPT_LIVE_DESCRIPTOR.standbyPerMin,
  standbyAfterS: GPT_LIVE_DESCRIPTOR.standbyAfterS,
  supportsVoiceApprovals: GPT_LIVE_DESCRIPTOR.supportsVoiceApprovals,
  ...(spokenApprovals === undefined ? {} : { spokenApprovals }),
});

describe('the disclosure says what Spoken approvals does, for each setting', () => {
  it.each([['missing (the default)', undefined], ['off', false]] as const)('%s: voice never answers approvals', (_name, value) => {
    const bullets = buildVoiceDisclosureBullets(gpt(value));
    expect(bullets).toContain(NEVER);
    expect(bullets).not.toContain(SPOKEN_APPROVALS_ON_DISCLOSURE);
  });

  it('on: says plainly that a clear yes answers the waiting request after an exact read-back, and what can go wrong', () => {
    const bullets = buildVoiceDisclosureBullets(gpt(true));
    expect(bullets).toContain(SPOKEN_APPROVALS_ON_DISCLOSURE);
    expect(SPOKEN_APPROVALS_ON_DISCLOSURE).toMatch(/^Spoken approvals are on for one-to-one calls with your Dispatcher from this computer:/);
    expect(SPOKEN_APPROVALS_ON_DISCLOSURE).toContain('a clear yes on the call answers the waiting permission request, once, after it is read back to you exactly');
    // The residual, named: misrecognition, another voice in the room, echo.
    expect(SPOKEN_APPROVALS_ON_DISCLOSURE).toContain('A misheard word, another voice in the room or echo from your speakers can count as a yes.');
    // The same context is checked for a group call, which has no arbiter: it says so.
    expect(SPOKEN_APPROVALS_ON_DISCLOSURE).toContain('Group calls and calls from paired devices never answer approvals.');
    expect(bullets.join(' ')).not.toContain('Voice never answers approvals');
  });

  it('a provider without spoken approvals (Azure Voice Live) keeps its own line, even with the setting on', () => {
    const bullets = buildVoiceDisclosureBullets({ ...gpt(true), provider: AZURE_VOICE_LIVE_PROVIDER_ID, supportsVoiceApprovals: false });
    expect(bullets).toContain(PROVIDER_OFF);
    expect(bullets).not.toContain(SPOKEN_APPROVALS_ON_DISCLOSURE);
  });

  it('the off text is the literal pre-change sentence, so an existing acceptance still matches', () => {
    expect(buildVoiceDisclosureBullets(gpt())).toEqual(buildVoiceDisclosureBullets(gpt(false)));
    expect(buildVoiceDisclosureBullets(gpt()).filter((b) => /approv/i.test(b))).toEqual([
      'Voice never answers approvals or permission requests. Those wait for you in Clubhouse.',
    ]);
  });
});
