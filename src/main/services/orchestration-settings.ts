import { applyEdits, findNodeAtLocation, modify, parseTree } from 'jsonc-parser';
import { isHelperAutoRule, type HelperAutoRule } from '../../shared/helper-auto-rules';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';
import { readDisplaySettings, displayInput, type DisplayReceipt, type DisplayValue } from './display-settings';
import { displayAnswer, readWithReceipt } from './display-receipt';
import { DEFAULT_CONTROLLER_HELPER_CAP, DEFAULT_GLOBAL_HELPER_CAP, MAX_HELPER_LIMIT } from '../../shared/orchestration-policy';
import { autoReserve, AUTO_RESERVE_PROVIDERS, isAutoBudgetPolicy, readAutoBudgetSetting, type AutoBudgetPolicy, type AutoBudgetRules, type AutoBudgetSetting } from '../../shared/helper-auto-budget';
import { normalizeSavedPresets, type SavedPresets } from '../../shared/helper-routing';
import { GlobalHelperCapChangedError } from './orchestration-settings-errors';
import { isRecord } from '../../shared/records';

export { GlobalHelperCapChangedError };

/** App-wide orchestration settings (#2228). Per-agent policy lives on the durable config. */
export interface OrchestrationSettings {
  /** Live helpers allowed at once across every orchestrator. */
  globalHelperCap: number;
  /** Live Dispatcher controller helpers allowed at once (#4749), separate from project orchestrator caps. */
  controllerHelperCap?: number;
  /** The user's helper presets (#2671): only what differs from the built-ins. */
  helperPresets?: SavedPresets;
  /** Moves on each presets write, so a stale edit can be refused. */
  helperPresetsRevision?: number;
  /** "Auto provider" for orchestrators that don't set it themselves (#2671). Off unless the user turns it on. */
  autoHelpers?: boolean;
  /** Copilot is allowed as Auto's last resort unless explicitly turned off (#3279). */
  copilotAuto?: boolean;
  /** Absent stays legacy. Explicit opt-in persists its selected reserves; no default migration. */
  helperAutoBudget?: unknown;
  helperAutoRules?: HelperAutoRule[];
}

function validRevision(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function validCap(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_HELPER_LIMIT;
}

/** The in-memory read model. Saves never serialize it; see writeChanges. */
function normalizeSettings(raw: Record<string, unknown>): OrchestrationSettings {
  return {
    helperAutoRules: Array.isArray(raw.helperAutoRules) ? raw.helperAutoRules.filter(isHelperAutoRule) : [],
    globalHelperCap: validCap(raw.globalHelperCap) ? raw.globalHelperCap : DEFAULT_GLOBAL_HELPER_CAP,
    ...(validCap(raw.controllerHelperCap) && { controllerHelperCap: raw.controllerHelperCap }),
    helperPresets: normalizeSavedPresets(raw.helperPresets),
    helperPresetsRevision: validRevision(raw.helperPresetsRevision),
    autoHelpers: raw.autoHelpers === true,
    copilotAuto: raw.copilotAuto !== false,
    ...(raw.helperAutoBudget !== undefined && { helperAutoBudget: raw.helperAutoBudget }),
  };
}

const store = createSettingsStore<OrchestrationSettings>(
  'orchestration-settings.json',
  { globalHelperCap: DEFAULT_GLOBAL_HELPER_CAP },
  normalizeSettings,
  // Presets and Auto have rows of their own, with reasons.
  { atomic: true, rollBackFailedSaves: true, displaySnapshot: true, audit: { key: 'orchestration', keys: ['globalHelperCap', 'controllerHelperCap'], ignore: ['helperPresets', 'helperPresetsRevision', 'autoHelpers', 'copilotAuto', 'helperAutoBudget', 'helperAutoRules'] } },
);

let pendingWrites = 0;
let publishedSettings: OrchestrationSettings | undefined;
type PendingRestriction = { globalHelperCap?: number; controllerHelperCap?: number; autoHelpers?: false; copilotAuto?: false; autoBudget?: AutoBudgetPolicy };
const pendingRestrictions = new Set<PendingRestriction>();

export function getSettings(): OrchestrationSettings {
  if (pendingWrites === 0 || !publishedSettings) return store.get();
  const settings = { ...publishedSettings };
  for (const restriction of pendingRestrictions) {
    if (restriction.autoHelpers === false) settings.autoHelpers = false;
    if (restriction.copilotAuto === false) settings.copilotAuto = false;
    if (restriction.globalHelperCap !== undefined) settings.globalHelperCap = Math.min(settings.globalHelperCap, restriction.globalHelperCap);
    if (restriction.controllerHelperCap !== undefined) {
      settings.controllerHelperCap = Math.min(settings.controllerHelperCap ?? DEFAULT_CONTROLLER_HELPER_CAP, restriction.controllerHelperCap);
    }
  }
  return Object.freeze(settings);
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const RULE_FIELDS = ['id', 'provider', 'startMs', 'endMs', 'createdAtMs', 'zone', 'priority'] as const;

/** The file has no usable object; the store's own load/recovery path owns it. */
class UnusableSettingsText extends Error {}

/**
 * Edits the stored list in place. Entries the reader skips, and rules the
 * write keeps unchanged, retain their exact text and position. Only recognized
 * rules the write drops are removed; new or changed rules are appended.
 */
function patchRules(text: string, disk: unknown, after: readonly HelperAutoRule[]): string {
  const node = Array.isArray(disk) ? findNodeAtLocation(parseTree(text)!, ['helperAutoRules']) : undefined;
  const children = node?.type === 'array' ? (node.children ?? []) : undefined;
  if (!Array.isArray(disk) || !node || !children || children.length !== disk.length) {
    return applyEdits(text, modify(text, ['helperAutoRules'], after, {}));
  }
  const unmatched = [...after];
  const kept: number[] = [];
  disk.forEach((stored, index) => {
    if (!isHelperAutoRule(stored)) { kept.push(index); return; }
    const match = unmatched.findIndex((rule) => RULE_FIELDS.every((field) => stored[field] === rule[field]));
    if (match >= 0) { unmatched.splice(match, 1); kept.push(index); }
  });
  // Splice kept slices directly from the AST offsets: jsonc-parser's array element deletion
  // can truncate the closing brace of the last element on single-line arrays.
  const parts: string[] = [];
  kept.forEach((index, pos) => {
    const child = children[index];
    const slice = text.slice(child.offset, child.offset + child.length);
    if (pos === 0) {
      parts.push(slice);
    } else if (kept[pos - 1] === index - 1) {
      const prev = children[index - 1];
      parts.push(text.slice(prev.offset + prev.length, child.offset) + slice);
    } else {
      parts.push(`, ${slice}`);
    }
  });
  for (const rule of unmatched) {
    parts.push((parts.length ? ', ' : '') + JSON.stringify(rule));
  }
  return `${text.slice(0, node.offset)}[${parts.join('')}]${text.slice(node.offset + node.length)}`;
}

/**
 * Edit only the paths whose normalized value changed. Anything the reader
 * normalized away or never reads (legacy, unknown, exact-number literals)
 * keeps its bytes. No formatting pass: it would reflow neighbors on the same
 * line, so changed values are written compactly.
 */
function patchChanges(text: string, disk: unknown, before: unknown, after: unknown, at: (string | number)[]): string {
  if (sameJson(before, after)) return text;
  if (at.length === 1 && at[0] === 'helperAutoRules' && Array.isArray(after)) return patchRules(text, disk, after as HelperAutoRule[]);
  if (after === undefined && isRecord(before) && isRecord(disk)) {
    // A recognized entry went away: remove what the reader read, keep its unread siblings.
    for (const key of Object.keys(before)) text = patchChanges(text, disk[key], before[key], undefined, [...at, key]);
    const left = findNodeAtLocation(parseTree(text)!, at);
    return left?.type === 'object' && !left.children?.length ? applyEdits(text, modify(text, at, undefined, {})) : text;
  }
  if (isRecord(after) && isRecord(disk)) {
    const previous = isRecord(before) ? before : {};
    for (const key of new Set([...Object.keys(previous), ...Object.keys(after)])) {
      text = patchChanges(text, disk[key], previous[key], after[key], [...at, key]);
    }
    return text;
  }
  if (after === undefined && disk === undefined) return text;
  return applyEdits(text, modify(text, at, after, {}));
}

/** Run the update against the file as stored, then write only what it changed. */
async function writeChanges(update: (current: OrchestrationSettings) => OrchestrationSettings, precondition?: SettingsCommitPrecondition): Promise<OrchestrationSettings> {
  if (!store.updateStoredText) return store.update(update, precondition);
  let read = false;
  try {
    return await store.updateStoredText((original) => {
      read = true;
      let raw: unknown;
      try { raw = JSON.parse(original); } catch { throw new UnusableSettingsText(); }
      if (!isRecord(raw)) throw new UnusableSettingsText();
      const current = Object.freeze(normalizeSettings({ globalHelperCap: DEFAULT_GLOBAL_HELPER_CAP, ...structuredClone(raw) }));
      return patchChanges(original, raw, current, update(current), []);
    }, precondition);
  } catch (err) {
    // Missing or unparseable: nothing to keep, and the store backs an unreadable file up before replacing it.
    if (err instanceof UnusableSettingsText) {
      // A warm cache never reloads, so say so: the store copies the unreadable bytes aside before replacing them.
      store.preserveUnreadableBeforeWrite?.();
      return store.update(update, precondition);
    }
    if (!read && (err as NodeJS.ErrnoException)?.code === 'ENOENT') return store.update(update, precondition);
    throw err;
  }
}

/** Routing sees committed mappings, never the store's attempted write cache. */
async function publishWrite(write: () => Promise<OrchestrationSettings>, restriction?: PendingRestriction): Promise<void> {
  if (pendingWrites === 0) publishedSettings = store.get();
  pendingWrites++;
  if (restriction) pendingRestrictions.add(restriction);
  try {
    publishedSettings = Object.freeze(await write());
  } finally {
    if (restriction) pendingRestrictions.delete(restriction);
    pendingWrites--;
  }
}

/** Saves a change that a page showing presets and Auto should refetch, so it moves the revision. */
async function saveRevised(change: (current: OrchestrationSettings) => Partial<OrchestrationSettings>, restriction?: PendingRestriction): Promise<void> {
  await publishWrite(() => writeChanges((current) => ({
    ...current, ...change(current), helperPresetsRevision: (current.helperPresetsRevision ?? 0) + 1,
  })), restriction);
}

/** Save settings; throws on an invalid cap so a bad value never lands on disk. */
export async function saveSettings(settings: OrchestrationSettings, options: { expectedCap?: number; precondition?: SettingsCommitPrecondition } = {}): Promise<void> {
  if (!validCap(settings?.globalHelperCap)) {
    throw new Error(`globalHelperCap must be a whole number from 1 to ${MAX_HELPER_LIMIT}`);
  }
  if (settings.controllerHelperCap !== undefined && !validCap(settings.controllerHelperCap)) {
    throw new Error(`controllerHelperCap must be a whole number from 1 to ${MAX_HELPER_LIMIT}`);
  }
  // Only the cap(s): presets have their own checked path, savePresets. A saved controllerHelperCap is never overwritten when omitted.
  const restriction: PendingRestriction = {
    globalHelperCap: settings.globalHelperCap,
    ...(settings.controllerHelperCap !== undefined && { controllerHelperCap: settings.controllerHelperCap }),
  };
  await publishWrite(() => writeChanges((current) => {
    options.precondition?.check();
    if (options.expectedCap !== undefined && current.globalHelperCap !== options.expectedCap) throw new GlobalHelperCapChangedError();
    return {
      ...current,
      globalHelperCap: settings.globalHelperCap,
      ...(settings.controllerHelperCap !== undefined && { controllerHelperCap: settings.controllerHelperCap }),
    };
  }, options.precondition), restriction);
}

/** Live Dispatcher controller helpers allowed at once (#4749). Defaults sensibly; never overwrites a saved value. */
export function getControllerHelperCap(): number {
  return getSettings().controllerHelperCap ?? DEFAULT_CONTROLLER_HELPER_CAP;
}

export function getAutoHelpers(): boolean {
  return getSettings().autoHelpers === true;
}

/** Turn Auto on or off for the app, moving the revision. */
export async function saveAutoHelpers(on: boolean): Promise<void> {
  await saveRevised(() => ({ autoHelpers: on }), on ? undefined : { autoHelpers: false });
}

export function getCopilotAuto(): boolean {
  return getSettings().copilotAuto !== false;
}

export async function saveCopilotAuto(on: boolean): Promise<void> {
  await saveRevised(() => ({ copilotAuto: on }), on ? undefined : { copilotAuto: false });
}

/** Settings show committed policy only; pending admission restrictions do not activate urgency. */
export function getAutoBudgetSetting(): AutoBudgetSetting | undefined {
  return readAutoBudgetSetting(getSettings().helperAutoBudget);
}

/** Compose conservative admission independently from the committed preference/loosening. */
export function getAutoBudgetRules(): AutoBudgetRules | undefined {
  const policy = getAutoBudgetSetting();
  if (policy === 'invalid') return { mode: 'invalid' };
  let rules: Exclude<AutoBudgetRules, { mode: 'invalid' }> | undefined = policy?.enabled
    ? { mode: 'reset_aware', reserves: { ...policy.reserves } } : undefined;
  for (const restriction of pendingRestrictions) {
    if (!restriction.autoBudget?.enabled) continue;
    // Until enabling commits, retain legacy's 5% ceiling as well as the requested stricter gates.
    rules ??= { mode: 'reserve_only', reserves: { 'claude-code': 5, 'codex-cli': 5, 'antigravity-cli': 5 } };
    for (const provider of AUTO_RESERVE_PROVIDERS) {
      rules.reserves[provider] = Math.max(autoReserve(rules.reserves, provider), autoReserve(restriction.autoBudget.reserves, provider));
    }
  }
  return rules;
}

/** Also used before the routing writer queue, so a restrictive edit cannot wait behind a model read. */
export function stageAutoBudgetRestriction(policy: AutoBudgetPolicy): () => void {
  if (!isAutoBudgetPolicy(policy)) throw new Error('Invalid Auto budget policy');
  const restriction: PendingRestriction = { autoBudget: { ...policy, reserves: { ...policy.reserves } } };
  pendingRestrictions.add(restriction);
  return () => { pendingRestrictions.delete(restriction); };
}

export async function saveAutoBudgetPolicy(policy: AutoBudgetPolicy): Promise<void> {
  if (!isAutoBudgetPolicy(policy)) throw new Error('Invalid Auto budget policy');
  const saved: AutoBudgetPolicy = { version: 1, enabled: policy.enabled, reserves: { ...policy.reserves } };
  await saveRevised(() => ({ helperAutoBudget: saved }), { autoBudget: saved });
}

/** A project's setting changed: an open page should refetch. */
export async function bumpPresetsRevision(): Promise<void> {
  await saveRevised(() => ({}));
}

export function getPresets(): SavedPresets {
  return getSettings().helperPresets ?? {};
}

export function getPresetsRevision(): number {
  return getSettings().helperPresetsRevision ?? 0;
}

/** Save presets checked by services/helper-routing-writes.ts, moving the revision. */
export async function savePresets(presets: SavedPresets): Promise<void> {
  await saveRevised(() => ({ helperPresets: presets }));
}

export function getGlobalHelperCap(): number {
  return getSettings().globalHelperCap;
}

/** Selected scalar policy only. No generic initialization, presets, or writes. */
function displayField<T>(key: 'globalHelperCap' | 'autoHelpers', fallback: T, valid: (value: unknown) => value is T, options: { receipts?: DisplayReceipt[] }): DisplayValue<T> {
  const read = (): DisplayValue<T> => {
    // A pending save may have updated the store's accepted-memory cache. The
    // policy getter deliberately uses the published policy plus restrictions.
    // Display observes that same existing policy without calling store.get().
    if (pendingWrites > 0 && publishedSettings) {
      const value: unknown = getSettings()[key] ?? fallback;
      const inputs = [{ field: `Published helper policy during pending save: ${key}`, source: 'host-cache' as const, observedAt: Date.now() }];
      return valid(value) ? { state: 'ok', value, inputs } : { state: 'unavailable', inputs };
    }
    const evidence = readDisplaySettings(store, 'orchestration-settings.json'), inputs = [displayInput(`Host helper policy: ${key}`, evidence)];
    if (evidence.state !== 'ok') return { state: 'unavailable', inputs };
    const value = Object.prototype.hasOwnProperty.call(evidence.raw, key) ? evidence.raw[key] : fallback;
    return valid(value) ? { state: 'ok', value, inputs } : { state: 'unavailable', inputs };
  };
  return readWithReceipt(read, displayAnswer, options.receipts);
}

export function readGlobalHelperCapForDisplay(options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<number> {
  return displayField('globalHelperCap', DEFAULT_GLOBAL_HELPER_CAP, validCap, options);
}
export function readAutoHelpersForDisplay(options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<boolean> {
  return displayField('autoHelpers', false, (value): value is boolean => typeof value === 'boolean', options);
}

export function getHelperAutoRules(): HelperAutoRule[] {
  return (getSettings().helperAutoRules ?? []).map((r) => ({ ...r }));
}

/** Read committed rules for a preview without loading or recovering an invalid settings file. */
export function peekHelperAutoRules(): HelperAutoRule[] {
  if (pendingWrites && publishedSettings) return (publishedSettings.helperAutoRules ?? []).map((rule) => ({ ...rule }));
  const evidence = readDisplaySettings(store, 'orchestration-settings.json');
  if (evidence.state !== 'ok') throw new Error('Cannot read the saved helper Auto rules.');
  return Array.isArray(evidence.raw.helperAutoRules) ? evidence.raw.helperAutoRules.filter(isHelperAutoRule).map((rule) => ({ ...rule })) : [];
}

/** Normalize only the rule fields the settings store owns. */
function cleanHelperAutoRules(rules: readonly HelperAutoRule[]): HelperAutoRule[] {
  if (!rules.every(isHelperAutoRule) || new Set(rules.map((r) => r.id)).size !== rules.length) {
    throw new Error('Invalid or duplicate Auto provider rules');
  }
  return rules.map((r) => ({ id: r.id, provider: r.provider, startMs: r.startMs,
    endMs: r.endMs, createdAtMs: r.createdAtMs, zone: r.zone,
    // A stored priority is kept as stored, even 0, so an untouched rule matches its text on disk.
    ...(r.priority !== undefined && { priority: r.priority }) }));
}

/** Caller owns the existing Auto/settings grant and optimistic revision check. */
export async function saveHelperAutoRules(rules: readonly HelperAutoRule[], expectedRevision = getPresetsRevision()): Promise<void> {
  const saved = cleanHelperAutoRules(rules);
  await saveRevised((current) => {
    if (expectedRevision !== (current.helperPresetsRevision ?? 0)) {
      throw new Error('Helper Auto rules changed. Refresh their settings and try again.');
    }
    return { helperAutoRules: saved };
  });
}

/** Read and transform the latest rules inside the same store transaction used by Settings. */
export async function transformHelperAutoRules(transform: (rules: HelperAutoRule[]) => HelperAutoRule[]): Promise<void> {
  await publishWrite(() => writeChanges((current) => {
    const before = current.helperAutoRules ?? [];
    const after = transform(before.map((rule) => ({ ...rule })));
    if (sameJson(before, after)) return current;
    return { ...current, helperAutoRules: cleanHelperAutoRules(after), helperPresetsRevision: (current.helperPresetsRevision ?? 0) + 1 };
  }));
}

/** Selected read projection only; pending saves are not presented as durable configured evidence. */
export interface GlobalHelperCapSettingsRead {
  stored: number | null;
  effective: number | null;
  source: 'app' | 'default' | 'uncertain';
  state: 'ok' | 'unavailable' | 'uncertain';
}

export function readGlobalHelperCapForSettings(options: { receipts?: DisplayReceipt[] } = {}): GlobalHelperCapSettingsRead {
  const read = (): GlobalHelperCapSettingsRead => {
    if (pendingWrites > 0) return { stored: null, effective: null, source: 'uncertain', state: 'uncertain' };
    const evidence = readDisplaySettings(store, 'orchestration-settings.json');
    if (evidence.state !== 'ok') return { stored: null, effective: null, source: 'uncertain', state: 'uncertain' };
    if (!Object.prototype.hasOwnProperty.call(evidence.raw, 'globalHelperCap')) return { stored: null, effective: DEFAULT_GLOBAL_HELPER_CAP, source: 'default', state: 'ok' };
    const value = evidence.raw.globalHelperCap;
    if (!validCap(value)) return { stored: typeof value === 'number' && Number.isFinite(value) ? value : null, effective: null, source: 'app', state: 'unavailable' };
    return { stored: value, effective: value, source: 'app', state: 'ok' };
  };
  return readWithReceipt(read, (value) => value, options.receipts);
}
