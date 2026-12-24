/**
 * Provider-aware voice disclosure with consent binding:
 *
 * - GPT-Live keeps VOICE_DISCLOSURE_VERSION = 2 so the paired-device (phone)
 *   v1 wire and existing saved `{ version: 2, accepted: true }` files remain
 *   valid without forcing GPT-Live users to re-accept.
 * - Azure Voice Live (and any non-GPT-Live provider) versions its notice
 *   separately (AZURE_VOICE_DISCLOSURE_VERSION = 1), bound to
 *   `{ provider, version, noticeHash, intendedHost, session }`.
 * - Non-GPT-Live providers REQUIRE an explicit matching consent binding when
 *   accepting; unbound acceptance is refused and writes nothing.
 * - Saved acceptance (voice-disclosure.json under userData) stores only
 *   non-secret metadata (`provider`, `version`, `noticeHash`, `intendedHost`,
 *   plus GPT-Live's legacy v2 boolean). No secrets, keys or tokens ever appear.
 * - Switching provider A -> B requires accepting B's notice; switching back
 *   B -> A keeps A's acceptance while A's notice and host are unchanged.
 * - Changing a provider's notice text/version or intended host invalidates
 *   that provider's saved acceptance and all pending consent challenges.
 */
import { createHash, randomUUID } from 'crypto';
import {
  AZURE_VOICE_DISCLOSURE_VERSION,
  AZURE_VOICE_LIVE_PROVIDER_ID,
  GPT_LIVE_DESCRIPTOR,
  VOICE_DISCLOSURE_VERSION,
  buildVoiceDisclosureBullets,
  isVoiceDisclosureBinding,
  voiceNoticeInput,
  type VoiceDisclosureBinding,
  type VoiceDisclosureNoticeInput,
  type VoiceDisclosurePrompt,
} from '../../../shared/voice';
import { createSettingsStore } from '../settings-store';
import { cleanPerProvider, forProvider, withProvider } from './per-provider';

export interface VoiceDisclosureContext {
  readonly provider: string;
  readonly providerLabel: string;
  readonly audioRecipient: string;
  readonly version: number;
  readonly intendedHost: string;
  readonly noticeHash: string;
  readonly bullets: readonly string[];
}

/** What an acceptance is bound to. */
interface SavedAcceptance {
  provider: string;
  version: number;
  noticeHash: string;
  intendedHost: string;
}

interface DisclosureFile {
  /** Legacy GPT-Live v2 compatibility fields (kept intact for phone v1 wire & existing GPT-Live users). */
  version: number;
  accepted: boolean;
  /** Per-provider consent-bound acceptances (no secrets). */
  acceptances?: Record<string, SavedAcceptance>;
}

const HASH_RE = /^[a-f0-9]{16,128}$/;
const HOST_RE = /^[a-z0-9.-]{1,253}$/;
const MAX_PENDING_CHALLENGES = 32;

/** Disclosure version per provider: GPT-Live stays at v2; Azure versions independently. */
export function disclosureVersionForProvider(providerId: string): number {
  if (providerId === AZURE_VOICE_LIVE_PROVIDER_ID) return AZURE_VOICE_DISCLOSURE_VERSION;
  return VOICE_DISCLOSURE_VERSION;
}

/** Build the frozen consent context for a provider's current notice and intended host. */
export function buildVoiceDisclosureContext(
  input: VoiceDisclosureNoticeInput,
  bulletsOverride?: readonly string[],
): VoiceDisclosureContext {
  const version = disclosureVersionForProvider(input.provider);
  const bullets = Object.freeze([...(bulletsOverride ?? buildVoiceDisclosureBullets(input))]);
  const { provider, intendedHost, audioRecipient } = input;
  // What an acceptance is bound to: the fields' order is part of the hash. No secrets.
  const notice = JSON.stringify({ version, provider, intendedHost, bullets });
  const noticeHash = createHash('sha256').update(notice, 'utf8').digest('hex');
  return Object.freeze({ provider, providerLabel: input.label, audioRecipient, version, intendedHost, noticeHash, bullets });
}

/** Default GPT-Live context when callers/tests invoke disclosure checks with no argument. */
export function defaultVoiceDisclosureContext(): VoiceDisclosureContext {
  return buildVoiceDisclosureContext(voiceNoticeInput(GPT_LIVE_DESCRIPTOR, 'api.openai.com'));
}

/** Whether two disclosure contexts bind the exact same provider, version, notice hash and intended host. */
export function sameVoiceDisclosureContext(a: Readonly<SavedAcceptance>, b: Readonly<SavedAcceptance>): boolean {
  return a.provider === b.provider
    && a.version === b.version
    && a.noticeHash === b.noticeHash
    && a.intendedHost === b.intendedHost;
}

function acceptanceOf({ provider, version, noticeHash, intendedHost }: VoiceDisclosureContext): SavedAcceptance {
  return { provider, version, noticeHash, intendedHost };
}

/** Whether the provider's host is known: without one, nothing can be accepted. */
function hasIntendedHost(context: VoiceDisclosureContext): boolean {
  return !!context.intendedHost && HOST_RE.test(context.intendedHost);
}

function cleanAcceptance(raw: unknown, key: string): SavedAcceptance | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const version = disclosureVersionForProvider(key);
  if (
    r.provider !== key
    || r.version !== version
    || typeof r.noticeHash !== 'string' || !HASH_RE.test(r.noticeHash)
    || typeof r.intendedHost !== 'string' || !HOST_RE.test(r.intendedHost)
  ) {
    return null;
  }
  return { provider: key, version, noticeHash: r.noticeHash, intendedHost: r.intendedHost };
}

function cleanFile(raw: Record<string, unknown>): DisclosureFile {
  const version = typeof raw.version === 'number' && Number.isInteger(raw.version) ? raw.version : 0;
  const acceptances = cleanPerProvider(raw.acceptances, cleanAcceptance);
  return { version, accepted: raw.accepted === true, ...(Object.keys(acceptances).length > 0 && { acceptances }) };
}

let store: ReturnType<typeof createSettingsStore<DisclosureFile>> | undefined;
function disk() {
  return store ??= createSettingsStore<DisclosureFile>(
    'voice-disclosure.json',
    { version: 0, accepted: false },
    cleanFile,
  );
}

/** Active pending disclosure prompt challenges, keyed by opaque `session` token. */
const pendingChallenges = new Map<string, VoiceDisclosureBinding>();

/** Invalidate every pending disclosure challenge (called on provider, endpoint, or flag change). */
export function invalidatePendingVoiceDisclosures(): void {
  pendingChallenges.clear();
}

/**
 * Accepted for the given provider, notice hash, version and intended host.
 * Defaults to GPT-Live's context when called with no argument (so phone/remote
 * callers checking GPT-Live v2 stay backwards-compatible).
 */
export function isVoiceDisclosureAccepted(context?: VoiceDisclosureContext): boolean {
  const ctx = context ?? defaultVoiceDisclosureContext();
  if (!hasIntendedHost(ctx)) return false;
  const saved = disk().get();
  const entry = forProvider(saved.acceptances, ctx.provider);
  if (entry) return sameVoiceDisclosureContext(entry, ctx);
  // Legacy v2 compatibility: existing `{ version: 2, accepted: true }` files store no hash, so
  // they remain valid for GPT-Live when `saved.version === VOICE_DISCLOSURE_VERSION` and the caller's
  // `ctx` matches `defaultVoiceDisclosureContext()` (provider, version, noticeHash, intendedHost). Never valid for Azure.
  return saved.accepted === true
    && saved.version === VOICE_DISCLOSURE_VERSION
    && sameVoiceDisclosureContext(ctx, defaultVoiceDisclosureContext());
}

/** Issue a fresh consent challenge bound to the provider's current notice and intended host. */
export function issueVoiceDisclosurePrompt(context?: VoiceDisclosureContext): VoiceDisclosurePrompt {
  const ctx = context ?? defaultVoiceDisclosureContext();
  const hasHost = hasIntendedHost(ctx);
  const session = `vdc_${randomUUID().replace(/-/g, '')}`;
  if (hasHost) {
    if (pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
      const oldest = pendingChallenges.keys().next().value;
      if (oldest !== undefined) pendingChallenges.delete(oldest);
    }
    pendingChallenges.set(session, Object.freeze({ ...acceptanceOf(ctx), session }));
  }
  return {
    ...ctx,
    accepted: isVoiceDisclosureAccepted(ctx),
    session,
    ...(!hasHost ? { needsConfig: true } : {}),
  };
}

/**
 * Record acceptance bound to `{ provider, version, noticeHash, intendedHost, session }`.
 * - Non-GPT-Live providers (including Azure) REQUIRE an explicit matching `binding`;
 *   unbound calls are refused (returns false) and write nothing.
 * - When `binding` is supplied, every field must match both the issued challenge and the
 *   live `context`; otherwise acceptance is refused (returns false) and nothing is written.
 */
export async function acceptVoiceDisclosure(
  context?: VoiceDisclosureContext,
  binding?: VoiceDisclosureBinding,
): Promise<boolean> {
  const ctx = context ?? defaultVoiceDisclosureContext();
  if (!hasIntendedHost(ctx)) return false;
  if (ctx.provider !== GPT_LIVE_DESCRIPTOR.id && binding === undefined) {
    return false;
  }
  if (binding !== undefined) {
    if (!isVoiceDisclosureBinding(binding)) return false;
    const issued = pendingChallenges.get(binding.session);
    if (!issued) return false;
    pendingChallenges.delete(binding.session);
    if (!sameVoiceDisclosureContext(issued, binding) || !sameVoiceDisclosureContext(binding, ctx)) return false;
    if (binding.version !== disclosureVersionForProvider(ctx.provider)) return false;
  }
  const current = disk().get();
  const isGpt = ctx.provider === GPT_LIVE_DESCRIPTOR.id;
  const next: DisclosureFile = {
    version: isGpt ? VOICE_DISCLOSURE_VERSION : current.version,
    accepted: isGpt ? true : current.accepted,
    acceptances: withProvider(current.acceptances, ctx.provider, acceptanceOf(ctx)),
  };
  await disk().save(next);
  return true;
}

/** For tests: forget the cached store and pending challenges. */
export function _resetVoiceDisclosureForTesting(): void {
  store = undefined;
  pendingChallenges.clear();
}
