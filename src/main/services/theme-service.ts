import { nativeTheme } from 'electron';
import { BUILTIN_THEME_IDS, ThemeId } from '../../shared/types';
import { resolveThemeReplacement } from '../../shared/theme-replacements';
import { appearanceSide, getThemePair, originalThemePair, resolveThemeSide, THEME_APPEARANCES, THEME_PREVIEW_CHANGED_MESSAGE, type PairedAppearance, type ThemeAppearance, type ThemeSelectionChange } from '../../shared/theme-pairs';
import { publishAppearanceSettings } from './update-settings';
import { isPreviewEligible } from './preview-eligible';
import { getPluginThemes } from './plugin-theme-store';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';

export interface ThemeSettings {
  themeId: ThemeId;
  /** Kept for plugin themes only, so a missing one falls back to the same light or dark. */
  themeType?: 'dark' | 'light';
}

interface StoredThemeSettings extends ThemeSettings {
  paired?: {
    restore: ThemeSettings;
    appearance: ThemeAppearance;
    pairId?: string;
  };
}

function savedSide(type: unknown): ThemeSettings['themeType'] {
  return type === 'light' || type === 'dark' ? type : undefined;
}

const store = createSettingsStore<StoredThemeSettings>('theme-settings.json', {
  themeId: 'catppuccin-mocha',
}, (raw) => {
  const settings = raw as unknown as StoredThemeSettings;
  if (typeof settings.themeId !== 'string') return { themeId: 'catppuccin-mocha' };
  const selected = { ...settings, themeId: resolveThemeReplacement(settings.themeId) };
  if (!savedSide(selected.themeType)) delete selected.themeType;
  const paired = selected.paired;
  if (!paired || !THEME_APPEARANCES.includes(paired.appearance) || typeof paired.restore?.themeId !== 'string') {
    delete selected.paired;
  } else if (paired.pairId !== undefined && (typeof paired.pairId !== 'string' || !getThemePair(paired.pairId))) {
    // Keep the saved concrete selection and the ability to turn the experiment off.
    selected.paired = { restore: paired.restore, appearance: paired.appearance };
  }
  return selected;
}, {
  audit: { key: 'theme', project: projectThemeAudit },
  publicationQueue: publishAppearanceSettings,
  rollBackFailedSaves: true,
  skipUnchangedUpdates: true,
});

function projectThemeAudit(before: StoredThemeSettings, after: StoredThemeSettings) {
  // Compare both sides under the same Preview eligibility as the write.
  const paused = !!(before.paired || after.paired) && !isPreviewEligible();
  const project = ({ paired, themeType: _type, ...single }: StoredThemeSettings) => ({
    ...single,
    themeId: paused && paired ? resolveThemeReplacement(paired.restore.themeId) : single.themeId,
  });
  const previous = project(before);
  const next = project(after);
  // Keep the existing theme ID audit. IDs newly exposed by the restore path
  // can be private, so only report a change when either choice is non-built-in.
  const builtIns: readonly string[] = BUILTIN_THEME_IDS;
  const keys = paused && !(builtIns.includes(previous.themeId) && builtIns.includes(next.themeId)) ? [] : ['themeId'];
  return { before: previous, after: next, keys };
}

function normalize(themeId: ThemeId, current: ThemeSettings): ThemeSettings {
  themeId = resolveThemeReplacement(themeId);
  if ((BUILTIN_THEME_IDS as readonly string[]).includes(themeId)) return { themeId };
  const themeType = getPluginThemes().find((theme) => theme.id === themeId)?.type
    ?? (current.themeId === themeId ? savedSide(current.themeType) : undefined);
  return { themeId, ...(themeType ? { themeType } : {}) };
}

function effective(settings: StoredThemeSettings, eligible = !!settings.paired && isPreviewEligible()): ThemeSettings & { paired?: PairedAppearance } {
  const { paired, ...single } = settings;
  if (!paired) return single;
  if (!eligible) return normalize(paired.restore.themeId, paired.restore);
  const side = appearanceSide(paired.appearance, paired.appearance === 'system' && nativeTheme.shouldUseDarkColors);
  const themeId = paired.pairId && resolveThemeSide(paired.pairId, side)?.id;
  return {
    ...(themeId ? { themeId } : single),
    paired: { ...(paired.pairId ? { pairId: paired.pairId } : {}), appearance: paired.appearance, side },
  };
}

function selectOriginal(themeId: string, current: StoredThemeSettings, eligible: boolean): StoredThemeSettings {
  const single = normalize(themeId, current);
  if (!current.paired) return single;
  if (!eligible) {
    // The top-level selection belongs to the dormant pair and also serves readers
    // that predate paired settings. The current off-mode selection lives in restore.
    return { ...current, paired: { ...current.paired, restore: normalize(themeId, current.paired.restore) } };
  }
  const original = originalThemePair(single.themeId);
  return {
    ...single,
    paired: {
      ...current.paired,
      pairId: original?.pairId,
      appearance: original?.side ?? current.paired.appearance,
    },
  };
}

export class ThemePairsDisabledError extends Error {
  constructor() {
    super('Paired themes are disabled. Use a Preview build or enable the Preview channel, then enable Paired themes in Settings > Experimental.');
  }
}

export class ThemePreviewChangedError extends Error {
  constructor() { super(THEME_PREVIEW_CHANGED_MESSAGE); }
}

/** Bind the Preview context read in the queue to the final atomic write check. */
function updateSelection(
  derive: (current: StoredThemeSettings, bindPreview: () => boolean) => StoredThemeSettings,
  precondition?: SettingsCommitPrecondition,
): Promise<StoredThemeSettings> {
  let eligible: boolean | undefined;
  return store.update((current) => derive(current, () => {
    eligible = isPreviewEligible();
    return eligible;
  }), {
    ...precondition,
    prepare: async () => { await precondition?.prepare(); },
    check: () => {
      precondition?.check();
      if (eligible !== undefined && eligible !== isPreviewEligible()) throw new ThemePreviewChangedError();
    },
  });
}

/** Each command derives from the last committed selection inside the store queue. */
export async function changeSelection(change: ThemeSelectionChange, precondition?: SettingsCommitPrecondition): Promise<void> {
  await updateSelection((current, bindPreview) => {
    const eligible = (current.paired || ('pairedThemes' in change && change.pairedThemes)) ? bindPreview() : false;
    if ('themeId' in change) return selectOriginal(change.themeId, current, eligible);
    if ('pairedThemes' in change) {
      if (change.pairedThemes && !eligible) throw new Error('Paired themes require Preview');
      if (change.pairedThemes === !!current.paired) return current;
      if (current.paired) return normalize(current.paired.restore.themeId, current.paired.restore);
      const restore = normalize(current.themeId, current);
      const original = originalThemePair(restore.themeId);
      return { ...restore, paired: { restore, pairId: original?.pairId, appearance: original?.side ?? restore.themeType ?? 'dark' } };
    }
    if (!current.paired || !eligible) throw new ThemePairsDisabledError();
    if ('pairId' in change && !getThemePair(change.pairId)) throw new Error('Unknown theme pair');
    if ('appearance' in change && !THEME_APPEARANCES.includes(change.appearance)) throw new Error('Unknown theme appearance');
    const next = { ...current, paired: { ...current.paired, ...change } };
    const { themeId } = effective(next, eligible);
    return { ...normalize(themeId, current), paired: next.paired };
  }, precondition);
}

/** Remember a plugin's side even if it registered after the selection was saved. */
export async function rememberThemeType(): Promise<void> {
  await store.update((current) => {
    const selected = normalize(current.themeId, current);
    const paired = current.paired;
    const restore = paired && normalize(paired.restore.themeId, paired.restore);
    if (selected.themeType === current.themeType && restore?.themeType === paired?.restore.themeType) return current;
    const { themeType: _previous, ...saved } = current;
    return { ...saved, ...selected, ...(paired && restore ? { paired: { ...paired, restore } } : {}) };
  });
}

export const getSettings = () => effective(store.get());
/** A startup rewrite can wait behind a selection queued while it was writing. */
export const getSettingsAfterPendingChanges = (): Promise<ThemeSettings> =>
  store.update((current) => current).then((current) => effective(current));
export const saveSettings = (settings: ThemeSettings, precondition?: SettingsCommitPrecondition): Promise<void> =>
  changeSelection({ themeId: settings.themeId }, precondition);
export const updateSettings = (fn: (current: ThemeSettings) => ThemeSettings, precondition?: SettingsCommitPrecondition): Promise<ThemeSettings> =>
  updateSelection((current, bindPreview) => {
    const eligible = !!current.paired && bindPreview();
    const view = effective(current, eligible);
    const next = fn(view);
    // An identity update is also used to write back a legacy pack replacement.
    if (next === view) {
      const { themeType: _previous, ...saved } = current;
      return { ...saved, ...normalize(current.themeId, current) };
    }
    const { themeType: _type, paired: _paired, ...other } = next as ReturnType<typeof effective>;
    return { ...other, ...selectOriginal(next.themeId, current, eligible) };
  }, precondition).then((current) => effective(current));
