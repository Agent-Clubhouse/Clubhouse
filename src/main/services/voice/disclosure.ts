/**
 * Provider-aware voice disclosure v3 with consent binding:
 * acceptance binds to `{ provider, version, noticeHash, intendedHost, session }`,
 * not to a version number alone.
 *
 * - Saved acceptance (in voice-disclosure.json, under userData) is keyed per
 *   provider and stores only `{ provider, version, noticeHash, intendedHost }`.
 *   No secrets, tokens or keys ever appear in consent keys, disk files or logs.
 * - Switching provider A -> B requires accepting B's notice; switching back
 *   B -> A keeps A's acceptance while A's notice and host are unchanged.
 * - Changing a provider's notice text/version or intended host invalidates
 *   that provider's saved acceptance and all pending consent challenges.
 * - Pending UI consent challenges carry an opaque `session` token; changing
 *   provider or host while a prompt is open invalidates the pending acceptance
 *   so stale consent is refused and writes nothing.
 */
import { createHash, randomUUID } from 'crypto';
import {
  GPT_LIVE_DESCRIPTOR,
  VOICE_DISCLOSURE_VERSION,
  buildVoiceDisclosureBullets,
  isVoiceDisclosureBinding,
  type VoiceDisclosureBinding,
  type VoiceDisclosureNoticeInput,
  type VoiceDisclosurePrompt,
} from '../../../shared/voice';
import { createSettingsStore } from '../settings-store';

export interface VoiceDisclosureContext {
  readonly provider: string;
  readonly providerLabel: string;
  readonly audioRecipient: string;
  readonly version: number;
  readonly intendedHost: string;
  readonly noticeHash: string;
  readonly bullets: readonly string[];
}

interface SavedAcceptance {
  provider: string;
  version: number;
  noticeHash: string;
  intendedHost: string;
}

interface DisclosureFile {
  version: number;
  acceptances: Record<string, SavedAcceptance>;
}

const PROVIDER_ID_RE = /^[a-z0-9_-]{1,64}$/;
const HASH_RE = /^[a-f0-9]{16,128}$/;
const HOST_RE = /^[a-z0-9.-]{1,253}$/;
const MAX_PROVIDERS = 16;
const MAX_PENDING_CHALLENGES = 32;

/** Compute a deterministic SHA-256 hash of a provider's disclosure notice. No secrets. */
export function hashVoiceDisclosureNotice(params: {
  version: number;
  provider: string;
  intendedHost: string;
  bullets: readonly string[];
}): string {
  const canonical = JSON.stringify({
    version: params.version,
    provider: params.provider,
    intendedHost: params.intendedHost,
    bullets: [...params.bullets],
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Build the frozen consent context for a provider's current notice and intended host. */
export function buildVoiceDisclosureContext(
  input: VoiceDisclosureNoticeInput,
  bulletsOverride?: readonly string[],
): VoiceDisclosureContext {
  const bullets = Object.freeze([...(bulletsOverride ?? buildVoiceDisclosureBullets(input))]);
  const noticeHash = hashVoiceDisclosureNotice({
    version: VOICE_DISCLOSURE_VERSION,
    provider: input.provider,
    intendedHost: input.intendedHost,
    bullets,
  });
  return Object.freeze({
    provider: input.provider,
    providerLabel: input.label,
    audioRecipient: input.audioRecipient,
    version: VOICE_DISCLOSURE_VERSION,
    intendedHost: input.intendedHost,
    noticeHash,
    bullets,
  });
}

/** Default GPT-Live context when callers/tests invoke disclosure checks with no argument. */
export function defaultVoiceDisclosureContext(): VoiceDisclosureContext {
  return buildVoiceDisclosureContext({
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
  });
}

/** Whether two disclosure contexts bind the exact same provider, version, notice hash and intended host. */
export function sameVoiceDisclosureContext(a: VoiceDisclosureContext, b: VoiceDisclosureContext): boolean {
  return a.provider === b.provider
    && a.version === b.version
    && a.noticeHash === b.noticeHash
    && a.intendedHost === b.intendedHost;
}

function cleanAcceptance(key: string, raw: unknown): SavedAcceptance | null {
  if (!PROVIDER_ID_RE.test(key) || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    r.provider !== key
    || typeof r.version !== 'number' || !Number.isInteger(r.version) || r.version !== VOICE_DISCLOSURE_VERSION
    || typeof r.noticeHash !== 'string' || !HASH_RE.test(r.noticeHash)
    || typeof r.intendedHost !== 'string' || !HOST_RE.test(r.intendedHost)
  ) {
    return null;
  }
  return {
    provider: key,
    version: r.version,
    noticeHash: r.noticeHash,
    intendedHost: r.intendedHost,
  };
}

function cleanFile(raw: Record<string, unknown>): DisclosureFile {
  const version = typeof raw.version === 'number' && Number.isInteger(raw.version) ? raw.version : 0;
  // v2 and earlier files have no provider-bound acceptances: force re-acceptance under v3.
  if (version !== VOICE_DISCLOSURE_VERSION || !raw.acceptances || typeof raw.acceptances !== 'object' || Array.isArray(raw.acceptances)) {
    return { version: 0, acceptances: {} };
  }
  const kept: Array<[string, SavedAcceptance]> = [];
  for (const [id, entry] of Object.entries(raw.acceptances as Record<string, unknown>).slice(0, MAX_PROVIDERS)) {
    const cleaned = cleanAcceptance(id, entry);
    if (cleaned) kept.push([id, cleaned]);
  }
  return { version: VOICE_DISCLOSURE_VERSION, acceptances: Object.fromEntries(kept) };
}

let store: ReturnType<typeof createSettingsStore<DisclosureFile>> | undefined;
function disk() {
  return store ??= createSettingsStore<DisclosureFile>(
    'voice-disclosure.json',
    { version: 0, acceptances: {} },
    cleanFile,
  );
}

/** Active pending disclosure prompt challenges, keyed by opaque `session` token. */
const pendingChallenges = new Map<string, VoiceDisclosureBinding>();

/** Invalidate every pending disclosure challenge (called on provider, endpoint, or flag change). */
export function invalidatePendingVoiceDisclosures(): void {
  pendingChallenges.clear();
}

function savedForProvider(file: DisclosureFile, provider: string): SavedAcceptance | undefined {
  const found = Object.entries(file.acceptances).find(([id]) => id === provider);
  return found ? found[1] : undefined;
}

/**
 * Accepted for the given provider, notice hash, version and intended host.
 * Defaults to GPT-Live's context when called with no argument.
 */
export function isVoiceDisclosureAccepted(context?: VoiceDisclosureContext): boolean {
  const ctx = context ?? defaultVoiceDisclosureContext();
  if (!ctx.intendedHost || !HOST_RE.test(ctx.intendedHost)) return false;
  const saved = disk().get();
  if (saved.version !== VOICE_DISCLOSURE_VERSION) return false;
  const entry = savedForProvider(saved, ctx.provider);
  if (!entry) return false;
  return entry.provider === ctx.provider
    && entry.version === ctx.version
    && entry.noticeHash === ctx.noticeHash
    && entry.intendedHost === ctx.intendedHost;
}

/** Issue a fresh consent challenge bound to the provider's current notice and intended host. */
export function issueVoiceDisclosurePrompt(context?: VoiceDisclosureContext): VoiceDisclosurePrompt {
  const ctx = context ?? defaultVoiceDisclosureContext();
  const session = `vdc_${randomUUID().replace(/-/g, '')}`;
  if (ctx.intendedHost && HOST_RE.test(ctx.intendedHost)) {
    if (pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
      const oldest = pendingChallenges.keys().next().value;
      if (oldest !== undefined) pendingChallenges.delete(oldest);
    }
    pendingChallenges.set(session, Object.freeze({
      provider: ctx.provider,
      version: ctx.version,
      noticeHash: ctx.noticeHash,
      intendedHost: ctx.intendedHost,
      session,
    }));
  }
  return {
    accepted: isVoiceDisclosureAccepted(ctx),
    provider: ctx.provider,
    providerLabel: ctx.providerLabel,
    audioRecipient: ctx.audioRecipient,
    version: ctx.version,
    noticeHash: ctx.noticeHash,
    intendedHost: ctx.intendedHost,
    session,
    bullets: ctx.bullets,
  };
}

/**
 * Record acceptance bound to `{ provider, version, noticeHash, intendedHost, session }`.
 * When `binding` is supplied, every field must match both the issued challenge and the
 * live `context`; otherwise acceptance is refused (returns false) and nothing is written.
 */
export async function acceptVoiceDisclosure(
  context?: VoiceDisclosureContext,
  binding?: VoiceDisclosureBinding,
): Promise<boolean> {
  const ctx = context ?? defaultVoiceDisclosureContext();
  if (!ctx.intendedHost || !HOST_RE.test(ctx.intendedHost)) return false;
  if (binding !== undefined) {
    if (!isVoiceDisclosureBinding(binding)) return false;
    const issued = pendingChallenges.get(binding.session);
    if (!issued) return false;
    pendingChallenges.delete(binding.session);
    const matchesIssued = issued.provider === binding.provider
      && issued.version === binding.version
      && issued.noticeHash === binding.noticeHash
      && issued.intendedHost === binding.intendedHost;
    const matchesCurrent = binding.provider === ctx.provider
      && binding.version === ctx.version
      && binding.version === VOICE_DISCLOSURE_VERSION
      && binding.noticeHash === ctx.noticeHash
      && binding.intendedHost === ctx.intendedHost;
    if (!matchesIssued || !matchesCurrent) return false;
  }
  const current = disk().get();
  const others = Object.entries(current.acceptances).filter(([id]) => id !== ctx.provider);
  const entry: SavedAcceptance = {
    provider: ctx.provider,
    version: ctx.version,
    noticeHash: ctx.noticeHash,
    intendedHost: ctx.intendedHost,
  };
  await disk().save({
    version: VOICE_DISCLOSURE_VERSION,
    acceptances: Object.fromEntries([...others, [ctx.provider, entry]]),
  });
  return true;
}

/** For tests: forget the cached store and pending challenges. */
export function _resetVoiceDisclosureForTesting(): void {
  store = undefined;
  pendingChallenges.clear();
}
