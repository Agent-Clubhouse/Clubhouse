import { nativeTheme } from 'electron';
import { BUILTIN_THEME_IDS, ThemeId } from '../../shared/types';
import { resolveThemeReplacement } from '../../shared/theme-replacements';
import { appearanceSide, getThemePair, originalThemePair, resolveThemeSide, THEME_APPEARANCES, type PairedAppearance, type ThemeAppearance, type ThemeSelectionChange } from '../../shared/theme-pairs';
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
}, { audit: { key: 'theme', keys: ['themeId'], ignore: ['themeType', 'paired'] }, rollBackFailedSaves: true, skipUnchangedUpdates: true });

function normalize(themeId: ThemeId, current: ThemeSettings): ThemeSettings {
  themeId = resolveThemeReplacement(themeId);
  if ((BUILTIN_THEME_IDS as readonly string[]).includes(themeId)) return { themeId };
  const themeType = getPluginThemes().find((theme) => theme.id === themeId)?.type
    ?? (current.themeId === themeId ? savedSide(current.themeType) : undefined);
  return { themeId, ...(themeType ? { themeType } : {}) };
}

function effective(settings: StoredThemeSettings): ThemeSettings & { paired?: PairedAppearance } {
  const { paired, ...single } = settings;
  if (!paired) return single;
  if (!isPreviewEligible()) return normalize(paired.restore.themeId, paired.restore);
  const side = appearanceSide(paired.appearance, paired.appearance === 'system' && nativeTheme.shouldUseDarkColors);
  const themeId = paired.pairId && resolveThemeSide(paired.pairId, side)?.id;
  return {
    ...(themeId ? { themeId } : single),
    paired: { ...(paired.pairId ? { pairId: paired.pairId } : {}), appearance: paired.appearance, side },
  };
}

function selectOriginal(themeId: string, current: StoredThemeSettings): StoredThemeSettings {
  const single = normalize(themeId, current);
  if (!current.paired) return single;
  if (!isPreviewEligible()) {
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

/** Each command derives from the last committed selection inside the store queue. */
export async function changeSelection(change: ThemeSelectionChange, precondition?: SettingsCommitPrecondition): Promise<void> {
  await store.update((current) => {
    if ('themeId' in change) return selectOriginal(change.themeId, current);
    if ('pairedThemes' in change) {
      if (change.pairedThemes && !isPreviewEligible()) throw new Error('Paired themes require Preview');
      if (change.pairedThemes === !!current.paired) return current;
      if (current.paired) return normalize(current.paired.restore.themeId, current.paired.restore);
      const restore = normalize(current.themeId, current);
      const original = originalThemePair(restore.themeId);
      return { ...restore, paired: { restore, pairId: original?.pairId, appearance: original?.side ?? restore.themeType ?? 'dark' } };
    }
    if (!current.paired || !isPreviewEligible()) throw new Error('Paired themes are disabled');
    if ('pairId' in change && !getThemePair(change.pairId)) throw new Error('Unknown theme pair');
    if ('appearance' in change && !THEME_APPEARANCES.includes(change.appearance)) throw new Error('Unknown theme appearance');
    const next = { ...current, paired: { ...current.paired, ...change } };
    const { themeId } = effective(next);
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
  store.update((current) => current).then(effective);
export const saveSettings = (settings: ThemeSettings, precondition?: SettingsCommitPrecondition): Promise<void> =>
  changeSelection({ themeId: settings.themeId }, precondition);
export const updateSettings = (fn: (current: ThemeSettings) => ThemeSettings, precondition?: SettingsCommitPrecondition): Promise<ThemeSettings> =>
  store.update((current) => {
    const view = effective(current);
    const next = fn(view);
    // An identity update is also used to write back a legacy pack replacement.
    if (next === view) {
      const { themeType: _previous, ...saved } = current;
      return { ...saved, ...normalize(current.themeId, current) };
    }
    const { themeType: _type, paired: _paired, ...other } = next as ReturnType<typeof effective>;
    return { ...other, ...selectOriginal(next.themeId, current) };
  }, precondition).then(effective);
