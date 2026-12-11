/**
 * CLI version policy for chat drivers (docs/structured-chat-research.md §7.1,
 * §8 decision 6): fall back only on a real failure.
 *
 * - Below a driver's minimum version, or on the known-bad list: the agent
 *   opens in the next mode down.
 * - Newer than the newest version a driver was tested with: chat stays on and
 *   the app log records it. These CLIs release daily, so the chat view shows
 *   the note only next to a real problem (unrecognized messages, a fatal error).
 * - Unknown version (the CLI didn't report one): no verdict, chat stays on.
 *
 * The known-bad list ships with the app (BUILTIN_CLI_DENYLIST). There is no remote
 * kill switch: a bad CLI release is answered with an app release (#2827, #3515).
 */

import type { ChatDriverId } from '../../../shared/chat';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { ANTIGRAVITY_CHAT_DRIVER_ID } from '../../../shared/providers/antigravity';

export interface CliVersionRange {
  /** Oldest version the driver works with. Unset when no hard floor is known. */
  minVersion?: string;
  /** Newest version the driver was tested with. Newer versions get a note, not a fallback. */
  testedMax?: string;
}

export interface CliDenylistEntry {
  /** Match one driver; or omit it and match every driver of `provider`. */
  driver?: ChatDriverId;
  provider?: string;
  /** Exact versions. */
  versions?: string[];
  /** Inclusive range, either end optional. */
  range?: { from?: string; to?: string };
  /** Shown to the user. */
  reason: string;
}

/**
 * Versions each driver was built and tested against. Bump `testedMax` with
 * each pinned CLI or SDK bump; set `minVersion` only when a driver needs a
 * protocol feature that older CLIs lack.
 */
export const TESTED_CLI_VERSIONS: Readonly<Partial<Record<ChatDriverId, CliVersionRange>>> = {
  // Agent SDK 0.3.316 ships with Claude Code 2.1.316. Tested 2026-11-01 on that
  // pair by handshake and a fake-model round trip through the MCP bridge
  // (send_message, read_output, a wire added mid-session, resume), no live prompt.
  // The SDK is now 0.3.336 (Claude Code 2.1.336). On 2026-12-10 both drivers
  // passed a credential-free initialize handshake on 2.1.336 and on 2.1.316, but
  // no bridge round trip: the fake-model smoke still fails before any Clubhouse
  // tool reaches the model (#3887), so testedMax and the nightly pin stay at 2.1.316.
  // Last live-tested on Claude Code 2.1.302 on 2026-10-18 (chat-itest-2026-10-18).
  claude_agent_sdk: { testedMax: '2.1.316' },
  claude_stream_json: { testedMax: '2.1.316' },
  // Tested 2026-11-01 on codex-cli 0.166.0 by handshake, schema diff and a
  // fake-model round trip through the MCP bridge, no live prompt. Last
  // live-tested on 0.163.0 on 2026-10-18 (resume, approvals, compaction, token
  // usage). Generated bindings moved to 0.174.0 on 2026-12-10 (schema diff, and a
  // credential-free initialize handshake on 0.174.0 and 0.166.0). No bridge round
  // trip: the fake-model smoke now fails before any Clubhouse tool reaches the
  // model, on 0.166.0 too (#3887), so testedMax and the nightly pin stay at 0.166.0.
  codex_app_server: { testedMax: '0.166.0' },
  // @microsoft/copilot-sdk 2.0.0 requires protocol 4; its paired runtime is
  // CLI 1.0.113. Deterministic boundary fixtures cover this pair and reject v3.
  // SDK 2.0.2 (2026-11-25) is still protocol 4 and bundles runtime 1.0.115; it
  // passed the same fixture replays, but no installed 1.0.115 handshake has run
  // in the sandboxed QA boundary, so testedMax stays 1.0.113.
  // SDK 2.0.4 (2026-12-07) is still protocol 4 and bundles runtime 1.0.117, with
  // the same fixture replays and no installed handshake; testedMax is unchanged.
  // Older protocol-3 feature-probe evidence is historical, not v2 coverage.
  copilot_sdk: { minVersion: '1.0.113', testedMax: '1.0.113' },
  // Antigravity CLI (#3800). Floor 1.5.10 from the CLI changelog, verbatim entries in
  // docs/antigravity-version-policy.md: `agy acp` is 1.5.0, cancel and update ordering 1.5.1,
  // a second permission approval hanging a turn 1.5.4, context usage 1.5.8, and 1.5.10 delivers
  // post-turn permission requests and stops subagents on cancel. No `testedMax`: no session or turn
  // has run against a real agy (#3802; the `initialize` on 1.5.28 recorded in that doc doesn't
  // count), so a newer version gets no note.
  [ANTIGRAVITY_CHAT_DRIVER_ID]: { minVersion: '1.5.10' },
};

/** Known-bad versions shipped with the app. */
export const BUILTIN_CLI_DENYLIST: readonly CliDenylistEntry[] = [];

export function cliLabel(provider: string): string {
  return providerDescriptor(provider)?.cliLabel ?? provider;
}

const VERSION_RE = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?/;
const EXACT_VERSION_RE = new RegExp(`^${VERSION_RE.source}$`);
const MAX_VERSION_LENGTH = 64;

/** Drop leading zeros so "02.1.0" and "2.1.0" match; keep the prerelease; drop build metadata. */
function normalize(m: RegExpExecArray): string {
  return `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? `-${m[4]}` : ''}`;
}

/**
 * First `x.y.z[-prerelease]` in a CLI's version text, e.g. "2.1.300 (Claude
 * Code)" → "2.1.300". Build metadata (`+…`) is dropped.
 */
export function parseCliVersion(raw: string | undefined): string | undefined {
  const m = raw ? VERSION_RE.exec(raw) : null;
  return m ? normalize(m) : undefined;
}

/** A value that is exactly one version (for denylist entries), normalized; undefined otherwise. */
export function parseExactVersion(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_VERSION_LENGTH) return undefined;
  const m = EXACT_VERSION_RE.exec(raw.trim());
  return m ? normalize(m) : undefined;
}

/** SemVer precedence: numeric core, a prerelease before its release, identifiers numeric where numeric. */
export function compareCliVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, ...rest] = v.split('+', 1)[0].split('-');
    return { nums: core.split('.').map((n) => Number(n) || 0), pre: rest.length ? rest.join('-').split('.') : undefined };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (!x.pre && !y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export function getCliDenylist(): CliDenylistEntry[] {
  return [...BUILTIN_CLI_DENYLIST];
}

// ── Verdict ─────────────────────────────────────────────────────────────────

export type CliVersionStatus = 'ok' | 'untested' | 'below_min' | 'known_bad' | 'unknown';

export interface CliVersionVerdict {
  status: CliVersionStatus;
  version?: string;
  /** User-facing explanation for anything but 'ok' and 'unknown'. */
  message?: string;
}

export interface CliVersionPolicy {
  tested: Readonly<Partial<Record<ChatDriverId, CliVersionRange>>>;
  denylist: readonly CliDenylistEntry[];
}

function denylistMatch(entry: CliDenylistEntry, driver: ChatDriverId, provider: string, version: string): boolean {
  if (entry.driver !== undefined && entry.driver !== driver) return false;
  if (entry.driver === undefined && entry.provider !== provider) return false;
  if (entry.versions?.some((v) => parseExactVersion(v) === version)) return true;
  if (entry.range) {
    const { from, to } = entry.range;
    return (!from || compareCliVersions(version, from) >= 0) && (!to || compareCliVersions(version, to) <= 0);
  }
  return false;
}

export function evaluateCliVersion(
  driver: ChatDriverId,
  provider: string,
  rawVersion: string | undefined,
  policy: CliVersionPolicy = { tested: TESTED_CLI_VERSIONS, denylist: getCliDenylist() },
): CliVersionVerdict {
  const version = parseCliVersion(rawVersion);
  if (!version) return { status: 'unknown' };
  const label = cliLabel(provider);
  const bad = policy.denylist.find((e) => denylistMatch(e, driver, provider, version));
  if (bad) return { status: 'known_bad', version, message: `${label} ${version} is known to break chat: ${bad.reason}` };
  const range = policy.tested[driver] ?? {};
  if (range.minVersion && compareCliVersions(version, range.minVersion) < 0) {
    return { status: 'below_min', version, message: `${label} ${version} is older than chat supports (${range.minVersion} or newer). Update it to use chat.` };
  }
  if (range.testedMax && compareCliVersions(version, range.testedMax) > 0) {
    return { status: 'untested', version, message: `${label} ${version} is newer than the version chat was tested with (${range.testedMax}).` };
  }
  return { status: 'ok', version };
}
