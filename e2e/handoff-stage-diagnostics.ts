/**
 * Failure-only, rebuilt app-log filter for handoff refusal diagnostics.
 *
 * Reads `<userDataDir>/.clubhouse/logs/telemetry-*.jsonl`, keeps only main-process
 * `diag` entries under `core:handoff` whose `msg` is exactly `'Handoff by hand refused'`
 * or `'Handoff offer refused'` and whose `meta` contains only closed-enum stage fields.
 * Returns freshly constructed `{ message, stage, offerStage? }` or `{ message, offerStage }`
 * objects — never raw lines, prefixes, timestamps, trace ids, or extra fields.
 *
 * Kept free of Playwright imports so it can be unit-tested under vitest.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  HANDOFF_BY_HAND_REFUSED_MESSAGE,
  HANDOFF_BY_HAND_STAGES,
  HANDOFF_OFFER_REFUSED_MESSAGE,
  HANDOFF_OFFER_STAGES,
  type HandoffByHandStage,
  type HandoffOfferStage,
} from '../src/shared/handoff-stage-diagnostics';

export type HandoffByHandRefusalDiagnostic =
  | {
    message: typeof HANDOFF_BY_HAND_REFUSED_MESSAGE;
    stage: HandoffByHandStage;
    offerStage?: HandoffOfferStage;
  }
  | {
    message: typeof HANDOFF_OFFER_REFUSED_MESSAGE;
    offerStage: HandoffOfferStage;
  };

export interface FailureAttachmentTarget {
  readonly status?: string;
  readonly expectedStatus?: string;
  attach(name: string, options: { body: string; contentType: string }): Promise<void>;
}

export interface ProfileLogTarget {
  readonly label: string;
  readonly userDataDir: string;
}

const MAX_LINE_CHARS = 65_536;
const MAX_LOG_BYTES = 32 * 1024 * 1024;
const MAX_REFUSAL_ENTRIES = 256;
const LOG_FILE_PATTERN = /^telemetry-.*\.jsonl$/;
const ALLOWED_TOP_KEYS = new Set(['t', 'ts', 'ns', 'level', 'msg', 'meta', 'traceId', 'spanId']);
const ALLOWED_BY_HAND_META_KEYS = new Set(['stage', 'offerStage']);
const hasOwn = Object.prototype.hasOwnProperty;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parse a single JSONL app-log line and rebuild a closed diagnostic object, or
 * return `null` for malformed, non-matching, unknown-enum, or extra-field entries.
 */
export function parseHandoffRefusalLine(line: string): HandoffByHandRefusalDiagnostic | null {
  if (!line || line.length > MAX_LINE_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_TOP_KEYS.has(key)) return null;
  }
  if (
    parsed.t !== 'diag'
    || typeof parsed.ts !== 'string'
    || parsed.ns !== 'core:handoff'
    || parsed.level !== 'warn'
  ) {
    return null;
  }
  if (hasOwn.call(parsed, 'traceId') && typeof parsed.traceId !== 'string') return null;
  if (hasOwn.call(parsed, 'spanId') && typeof parsed.spanId !== 'string') return null;

  const meta = parsed.meta;
  if (!isPlainObject(meta)) return null;
  const metaKeys = Object.keys(meta);

  if (parsed.msg === HANDOFF_BY_HAND_REFUSED_MESSAGE) {
    if (metaKeys.length === 0 || metaKeys.some((key) => !ALLOWED_BY_HAND_META_KEYS.has(key))) return null;
    const stage = HANDOFF_BY_HAND_STAGES.find((allowed) => allowed === meta.stage);
    if (!stage) return null;
    if (hasOwn.call(meta, 'offerStage')) {
      const offerStage = HANDOFF_OFFER_STAGES.find((allowed) => allowed === meta.offerStage);
      if (!offerStage || stage !== 'offer') return null;
      return { message: HANDOFF_BY_HAND_REFUSED_MESSAGE, stage, offerStage };
    }
    return { message: HANDOFF_BY_HAND_REFUSED_MESSAGE, stage };
  }

  if (parsed.msg === HANDOFF_OFFER_REFUSED_MESSAGE) {
    if (metaKeys.length !== 1 || metaKeys[0] !== 'offerStage') return null;
    const offerStage = HANDOFF_OFFER_STAGES.find((allowed) => allowed === meta.offerStage);
    if (!offerStage) return null;
    return { message: HANDOFF_OFFER_REFUSED_MESSAGE, offerStage };
  }

  return null;
}

/** Extract all valid rebuilt handoff refusal entries from raw log text. */
export function extractHandoffRefusalsFromLogText(text: string): HandoffByHandRefusalDiagnostic[] {
  const entries: HandoffByHandRefusalDiagnostic[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (entries.length >= MAX_REFUSAL_ENTRIES) break;
    const entry = parseHandoffRefusalLine(line);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Collect rebuilt handoff refusal entries from `<userDataDir>/.clubhouse/logs`. */
export function collectHandoffRefusalsFromProfile(userDataDir: string): HandoffByHandRefusalDiagnostic[] {
  const folder = path.join(userDataDir, '.clubhouse', 'logs');
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch {
    return [];
  }
  const files = names.filter((name) => LOG_FILE_PATTERN.test(name)).sort((a, b) => a.localeCompare(b));
  const entries: HandoffByHandRefusalDiagnostic[] = [];
  let remainingBytes = MAX_LOG_BYTES;
  for (const name of files) {
    if (entries.length >= MAX_REFUSAL_ENTRIES || remainingBytes <= 0) break;
    const file = path.join(folder, name);
    let raw: string;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > remainingBytes) continue;
      remainingBytes -= stat.size;
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const entry of extractHandoffRefusalsFromLogText(raw)) {
      if (entries.length >= MAX_REFUSAL_ENTRIES) break;
      entries.push(entry);
    }
  }
  return entries;
}

/**
 * Attach rebuilt handoff refusal diagnostics for each profile ONLY when
 * the Playwright test failed. Never throws or masks the underlying test failure.
 */
export async function attachHandoffRefusalsOnFailure(
  info: FailureAttachmentTarget | undefined,
  targets: ReadonlyArray<ProfileLogTarget>,
): Promise<void> {
  if (!info || !info.status || info.status === info.expectedStatus) return;
  const seenDirs = new Set<string>();
  const usedLabels = new Map<string, number>();
  for (const target of targets) {
    if (!target.userDataDir || seenDirs.has(target.userDataDir)) continue;
    seenDirs.add(target.userDataDir);
    const baseLabel = target.label.toLowerCase().replace(/[^a-z0-9_-]/g, '_') || 'app';
    const count = (usedLabels.get(baseLabel) ?? 0) + 1;
    usedLabels.set(baseLabel, count);
    const suffix = count === 1 ? baseLabel : `${baseLabel}-${count}`;
    const entries = collectHandoffRefusalsFromProfile(target.userDataDir);
    try {
      await info.attach(`handoff-by-hand-refusals-${suffix}.json`, {
        body: JSON.stringify(entries, null, 2),
        contentType: 'application/json',
      });
    } catch {
      // Observation must never replace or mask the test failure.
    }
  }
}
