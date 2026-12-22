import { applyEdits, findNodeAtLocation, modify, parseTree } from 'jsonc-parser';
import { isHelperAutoRule, type HelperAutoRule } from '../../shared/helper-auto-rules';
import { randomUUID } from 'crypto';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';
import { readDisplaySettings, displayInput, type DisplayReceipt, type DisplayValue } from './display-settings';
import { DEFAULT_CONTROLLER_HELPER_CAP, DEFAULT_GLOBAL_HELPER_CAP, MAX_HELPER_LIMIT } from '../../shared/orchestration-policy';
import { autoReserve, AUTO_RESERVE_PROVIDERS, isAutoBudgetPolicy, readAutoBudgetSetting, type AutoBudgetPolicy, type AutoBudgetRules, type AutoBudgetSetting } from '../../shared/helper-auto-budget';
import { AUTO_LEVEL_FOLLOWS, AUTO_LEVELS, BUILTIN_PRESETS, PRESET_PROVIDERS, isAutoBoundLevel, normalizeSavedPresets, type AutoLevel, type PresetCell, type PresetProvider, type SavedPresets } from '../../shared/helper-routing';
import { isExperimentalProvider } from '../../shared/providers/descriptors';
import { GlobalHelperCapChangedError } from './orchestration-settings-errors';

export { GlobalHelperCapChangedError };

type PresetCellGenerations = Partial<Record<PresetProvider, Partial<Record<AutoLevel, string>>>>;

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
  /** Calibration-only identities. Public settings revisions keep their existing meaning. */
  helperPresetCellGenerations?: PresetCellGenerations;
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

function readCellGenerations(raw: unknown): PresetCellGenerations {
  const result: PresetCellGenerations = {};
  if (!raw || typeof raw !== 'object') return result;
  for (const provider of PRESET_PROVIDERS) {
    const row = (raw as Record<string, unknown>)[provider];
    if (!row || typeof row !== 'object') continue;
    for (const level of AUTO_LEVELS) {
      const value = (row as Record<string, unknown>)[level];
      if (typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)) {
        (result[provider] ??= {})[level] = value;
      }
    }
  }
  return result;
}

function configuredCell(presets: SavedPresets, provider: PresetProvider, level: AutoLevel): PresetCell {
  return presets[provider]?.[level] ?? (isAutoBoundLevel(level)
    ? configuredCell(presets, provider, AUTO_LEVEL_FOLLOWS[level])
    : BUILTIN_PRESETS[provider][level]);
}

function nextCellGenerations(current: OrchestrationSettings, presets: SavedPresets, providers: readonly PresetProvider[] = PRESET_PROVIDERS): PresetCellGenerations {
  const result: PresetCellGenerations = {};
  for (const provider of providers) {
    for (const level of AUTO_LEVELS) {
      const before = configuredCell(current.helperPresets ?? {}, provider, level);
      const after = configuredCell(presets, provider, level);
      const previous = current.helperPresetCellGenerations?.[provider]?.[level];
      (result[provider] ??= {})[level] = previous && before.model === after.model && before.effort === after.effort ? previous : randomUUID();
    }
  }
  return result;
}

/** The in-memory read model. Saves never serialize it; see writeChanges. */
function normalizeSettings(raw: Record<string, unknown>): OrchestrationSettings {
  return {
    helperAutoRules: Array.isArray(raw.helperAutoRules) ? raw.helperAutoRules.filter(isHelperAutoRule) : [],
    globalHelperCap: validCap(raw.globalHelperCap) ? raw.globalHelperCap : DEFAULT_GLOBAL_HELPER_CAP,
    ...(validCap(raw.controllerHelperCap) && { controllerHelperCap: raw.controllerHelperCap }),
    helperPresets: normalizeSavedPresets(raw.helperPresets),
    helperPresetsRevision: validRevision(raw.helperPresetsRevision),
    helperPresetCellGenerations: readCellGenerations(raw.helperPresetCellGenerations),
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
  { atomic: true, rollBackFailedSaves: true, displaySnapshot: true, audit: { key: 'orchestration', keys: ['globalHelperCap', 'controllerHelperCap'], ignore: ['helperPresets', 'helperPresetsRevision', 'helperPresetCellGenerations', 'autoHelpers', 'copilotAuto', 'helperAutoBudget', 'helperAutoRules'] } },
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

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord => !!value && typeof value === 'object' && !Array.isArray(value);
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const RULE_FIELDS = ['id', 'provider', 'startMs', 'endMs', 'createdAtMs', 'zone'] as const;

/** The file has no usable object; the store's own load/recovery path owns it. */
class UnusableSettingsText extends Error {}

/**
 * Edits the stored list in place. Entries the reader skips, and rules the
 * write keeps unchanged, retain their exact text and position. Only recognized
 * rules the write drops are removed; new or changed rules are appended.
 */
function patchRules(text: string, disk: unknown, after: readonly HelperAutoRule[]): string {
  if (!Array.isArray(disk)) return applyEdits(text, modify(text, ['helperAutoRules'], after, {}));
  const unmatched = [...after];
  const removals: number[] = [];
  disk.forEach((stored, index) => {
    if (!isHelperAutoRule(stored)) return;
    const match = unmatched.findIndex((rule) => RULE_FIELDS.every((field) => stored[field] === rule[field]));
    if (match >= 0) unmatched.splice(match, 1);
    else removals.push(index);
  });
  for (const index of removals.reverse()) text = applyEdits(text, modify(text, ['helperAutoRules', index], undefined, {}));
  for (const rule of unmatched) text = applyEdits(text, modify(text, ['helperAutoRules', -1], rule, { isArrayInsertion: true }));
  return text;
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

/** Routing sees committed mappings and generations, never the store's attempted write cache. */
async function updateSettings(update: (current: OrchestrationSettings) => OrchestrationSettings, restriction?: PendingRestriction, precondition?: SettingsCommitPrecondition): Promise<void> {
  if (pendingWrites === 0) publishedSettings = store.get();
  pendingWrites++;
  if (restriction) pendingRestrictions.add(restriction);
  try {
    publishedSettings = Object.freeze(await writeChanges(update, precondition));
  } finally {
    if (restriction) pendingRestrictions.delete(restriction);
    pendingWrites--;
  }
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
  await updateSettings((current) => {
    options.precondition?.check();
    if (options.expectedCap !== undefined && current.globalHelperCap !== options.expectedCap) throw new GlobalHelperCapChangedError();
    return {
      ...current,
      globalHelperCap: settings.globalHelperCap,
      ...(settings.controllerHelperCap !== undefined && { controllerHelperCap: settings.controllerHelperCap }),
    };
  }, restriction, options.precondition);
}

/** Live Dispatcher controller helpers allowed at once (#4749). Defaults sensibly; never overwrites a saved value. */
export function getControllerHelperCap(): number {
  return getSettings().controllerHelperCap ?? DEFAULT_CONTROLLER_HELPER_CAP;
}

/** Save the Dispatcher controller helper concurrency cap (#4749); throws on an invalid cap without touching disk. */
export async function saveControllerHelperCap(
  cap: number,
  options: { expectedCap?: number; precondition?: SettingsCommitPrecondition } = {},
): Promise<void> {
  if (!validCap(cap)) {
    throw new Error(`controllerHelperCap must be a whole number from 1 to ${MAX_HELPER_LIMIT}`);
  }
  await updateSettings((current) => {
    options.precondition?.check();
    const currentCap = current.controllerHelperCap ?? DEFAULT_CONTROLLER_HELPER_CAP;
    if (options.expectedCap !== undefined && currentCap !== options.expectedCap) throw new Error('controller_helper_cap_changed');
    return { ...current, controllerHelperCap: cap };
  }, { controllerHelperCap: cap }, options.precondition);
}

export function getAutoHelpers(): boolean {
  return getSettings().autoHelpers === true;
}

/** Turn Auto on or off for the app, moving the revision. */
export async function saveAutoHelpers(on: boolean): Promise<void> {
  await updateSettings((current) => ({ ...current, autoHelpers: on, helperPresetsRevision: (current.helperPresetsRevision ?? 0) + 1 }),
    on ? undefined : { autoHelpers: false });
}

export function getCopilotAuto(): boolean {
  return getSettings().copilotAuto !== false;
}

export async function saveCopilotAuto(on: boolean): Promise<void> {
  await updateSettings((current) => ({ ...current, copilotAuto: on, helperPresetsRevision: (current.helperPresetsRevision ?? 0) + 1 }),
    on ? undefined : { copilotAuto: false });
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
  await updateSettings((current) => ({ ...current, helperAutoBudget: saved,
    helperPresetsRevision: (current.helperPresetsRevision ?? 0) + 1 }), { autoBudget: saved });
}

/** A project's setting changed: an open page should refetch. */
export async function bumpPresetsRevision(): Promise<void> {
  await updateSettings((current) => ({ ...current, helperPresetsRevision: (current.helperPresetsRevision ?? 0) + 1 }));
}

export function getPresets(): SavedPresets {
  return getSettings().helperPresets ?? {};
}

export function getPresetsRevision(): number {
  return getSettings().helperPresetsRevision ?? 0;
}

export function getPresetCellGeneration(provider: PresetProvider, level: AutoLevel): string | undefined {
  return getSettings().helperPresetCellGenerations?.[provider]?.[level];
}

let cellGenerationInitialization: Promise<void> | undefined;

/** Once, outside the start lock. Missing or legacy metadata starts cold, never at a guessed revision. */
export async function ensurePresetCellGenerations(options: { antigravityEnabled?: boolean } = {}): Promise<void> {
  // A disabled experimental provider must not turn complete legacy metadata into a write.
  if (cellGenerationInitialization) await cellGenerationInitialization;
  const legacy = PRESET_PROVIDERS.filter((provider) => !isExperimentalProvider(provider));
  const complete = (providers: readonly PresetProvider[]) => providers.every((provider) => AUTO_LEVELS.every((level) => getPresetCellGeneration(provider, level)));
  if (complete(legacy) && (!options.antigravityEnabled || complete(['antigravity-cli']))) return;
  const initializing = (async () => {
    if (!complete(legacy)) {
      // Existing legacy initialization retains its existing behavior; not a migration of saved choices here.
      await updateSettings((current) => ({ ...current,
        helperPresetCellGenerations: { ...current.helperPresetCellGenerations, ...nextCellGenerations(current, current.helperPresets ?? {}, legacy) },
      }));
    }
    if (!options.antigravityEnabled || complete(['antigravity-cli'])) return;
    if (pendingWrites === 0) publishedSettings = store.get();
    pendingWrites++;
    try {
      if (!store.updateStoredText) throw new Error('Metadata text updates unavailable');
      publishedSettings = Object.freeze(await store.updateStoredText((original) => {
        const generations = JSON.parse(original).helperPresetCellGenerations;
        if (!generations || typeof generations !== 'object' || Array.isArray(generations)) throw new Error('Invalid generation record');
        const agy = generations['antigravity-cli'];
        if (agy !== undefined && (!agy || typeof agy !== 'object' || Array.isArray(agy))) throw new Error('Invalid Antigravity generation record');
        const current = readCellGenerations(generations);
        let text = original;
        for (const level of AUTO_LEVELS) {
          if (current['antigravity-cli']?.[level]) continue;
          // No formatting pass: unrelated fields, literals and whitespace retain their exact bytes.
          text = applyEdits(text, modify(text, ['helperPresetCellGenerations', 'antigravity-cli', level], randomUUID(), {}));
        }
        return text;
      }));
    } finally { pendingWrites--; }
  })();
  cellGenerationInitialization = initializing;
  try { await initializing; }
  finally { if (cellGenerationInitialization === initializing) cellGenerationInitialization = undefined; }
}

/** Save presets checked by services/helper-routing.ts, moving the revision. */
export async function savePresets(presets: SavedPresets): Promise<void> {
  await updateSettings((current) => ({
    ...current, helperPresets: presets, helperPresetsRevision: (current.helperPresetsRevision ?? 0) + 1,
    helperPresetCellGenerations: nextCellGenerations(current, presets),
  }));
}

export function getGlobalHelperCap(): number {
  return getSettings().globalHelperCap;
}

/** Selected scalar policy only. No generic initialization, presets, or writes. */
function displayField<T>(key: 'globalHelperCap' | 'controllerHelperCap' | 'autoHelpers' | 'copilotAuto', fallback: T, valid: (value: unknown) => value is T, options: { receipts?: DisplayReceipt[] }): DisplayValue<T> {
  const read = (): DisplayValue<T> => {
    // A pending save may have updated the store's accepted-memory cache. The
    // policy getter deliberately uses the published policy plus restrictions.
    // Display observes that same existing policy without calling store.get().
    if (pendingWrites > 0 && publishedSettings) {
      let cap = publishedSettings.globalHelperCap, controllerCap = publishedSettings.controllerHelperCap ?? DEFAULT_CONTROLLER_HELPER_CAP, auto = publishedSettings.autoHelpers === true, copilot = publishedSettings.copilotAuto !== false;
      for (const restriction of pendingRestrictions) {
        if (restriction.globalHelperCap !== undefined) cap = Math.min(cap, restriction.globalHelperCap);
        if (restriction.controllerHelperCap !== undefined) controllerCap = Math.min(controllerCap, restriction.controllerHelperCap);
        if (restriction.autoHelpers === false) auto = false;
        if (restriction.copilotAuto === false) copilot = false;
      }
      const value = key === 'globalHelperCap' ? cap : key === 'controllerHelperCap' ? controllerCap : key === 'autoHelpers' ? auto : copilot;
      const inputs = [{ field: `Published helper policy during pending save: ${key}`, source: 'host-cache' as const, observedAt: Date.now() }];
      return valid(value) ? { state: 'ok', value, inputs } : { state: 'unavailable', inputs };
    }
    const evidence = readDisplaySettings(store, 'orchestration-settings.json'), inputs = [displayInput(`Host helper policy: ${key}`, evidence)];
    if (evidence.state !== 'ok') return { state: 'unavailable', inputs };
    const value = Object.prototype.hasOwnProperty.call(evidence.raw, key) ? evidence.raw[key] : fallback;
    return valid(value) ? { state: 'ok', value, inputs } : { state: 'unavailable', inputs };
  };
  const result = read();
  const signature = (value: DisplayValue<T>) => JSON.stringify({ state: value.state, value: value.state === 'ok' ? value.value : undefined, source: value.inputs.map(({ field, source }) => ({ field, source })) });
  if (options.receipts) {
    const admitted = signature(result);
    options.receipts.push({ current: () => { try { return signature(read()) === admitted; } catch { return false; } } });
  }
  return result;
}

export function readGlobalHelperCapForDisplay(options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<number> {
  return displayField('globalHelperCap', DEFAULT_GLOBAL_HELPER_CAP, validCap, options);
}
export function readControllerHelperCapForDisplay(options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<number> {
  return displayField('controllerHelperCap', DEFAULT_CONTROLLER_HELPER_CAP, validCap, options);
}
export function readAutoHelpersForDisplay(options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<boolean> {
  return displayField('autoHelpers', false, (value): value is boolean => typeof value === 'boolean', options);
}
export function readCopilotAutoForDisplay(options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<boolean> {
  return displayField('copilotAuto', true, (value): value is boolean => typeof value === 'boolean', options);
}

export function getHelperAutoRules(): HelperAutoRule[] {
  return (getSettings().helperAutoRules ?? []).map((r) => ({ ...r }));
}

/** Caller owns the existing Auto/settings grant and optimistic revision check. */
export async function saveHelperAutoRules(rules: readonly HelperAutoRule[]): Promise<void> {
  if (!rules.every(isHelperAutoRule) || new Set(rules.map((r) => r.id)).size !== rules.length) {
    throw new Error('Invalid or duplicate Auto provider rules');
  }
  const saved = rules.map((r) => ({ id: r.id, provider: r.provider, startMs: r.startMs,
    endMs: r.endMs, createdAtMs: r.createdAtMs, zone: r.zone }));
  await updateSettings((current) => ({ ...current, helperAutoRules: saved,
    helperPresetsRevision: (current.helperPresetsRevision ?? 0) + 1 }));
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
  const result = read();
  if (options.receipts) {
    const admitted = JSON.stringify(result);
    options.receipts.push({ current: () => {
      try { return JSON.stringify(read()) === admitted; }
      catch {
        // telemetry-exempt: unavailable evidence invalidates a private receipt without exporting failure details.
        return false;
      }
    } });
  }
  return result;
}
