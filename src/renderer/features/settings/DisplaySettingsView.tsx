import { useId, useMemo, useRef, useState } from 'react';
import { useThemeStore } from '../../stores/themeStore';
import { getTheme } from '../../themes';
import { usePluginStore } from '../../plugins/plugin-store';
import type { ThemeDefinition, ThemeId } from '../../../shared/types';
import { getThemePair, originalThemePair, themePairStandIn, type PairedAppearance, type ThemeAppearance, type ThemeSelectionChange } from '../../../shared/theme-pairs';
import { groupThemePairs, groupThemes, themeSource, type ThemeKindFilter } from './theme-picker';
import { useChromeStore, SIDEBAR_SORTS, type SidebarSort } from '../../chrome/chromeStore';
import { IDLE_DAY_CHOICES } from '../../chrome/projectActivity';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { SettingsPage, SettingsSection, SettingsBlock, SettingsSelect, SettingsSelectField, SettingsToggleField, settingsInput, settingsError, settingsHelp, SETTING_NOT_SAVED_TEXT } from './SettingsLayout';

/** The sidebar's idle window (docs/chrome-redesign-spec.md §2 idle rule). */
function IdleProjectsSetting() {
  const idleDays = useChromeStore((s) => s.idleDays);
  const setIdleDays = useChromeStore((s) => s.setIdleDays);
  return (
    <SettingsSelectField
      label="Idle projects"
      help="Unpinned projects with no agent runs and no opened tabs for this long fold into one row at the bottom of the sidebar."
      aria-label="Idle after"
      data-testid="idle-days"
      value={idleDays}
      onChange={(value) => setIdleDays(Number(value))}
      className="cursor-pointer"
      options={IDLE_DAY_CHOICES.map((d) => ({ value: d, label: d === 0 ? 'Never' : `After ${d} days` }))}
    />
  );
}

const SORT_LABELS: Record<SidebarSort, string> = { manual: 'Manual', recent: 'Most recent first' };

/** Manual or recent order for the sidebar's projects or agents (#2116). */
function SidebarSortSetting({ kind }: { kind: 'project' | 'agent' }) {
  const sort = useChromeStore((s) => (kind === 'project' ? s.projectSort : s.agentSort));
  const setSort = useChromeStore((s) => (kind === 'project' ? s.setProjectSort : s.setAgentSort));
  const noun = kind === 'project' ? 'projects' : 'agents';
  return (
    <SettingsSelectField
      label={kind === 'project' ? 'Project order' : 'Agent order'}
      help={kind === 'project'
        ? 'Manual keeps the order you set by dragging or Move up and Move down. Most recent first puts the projects with the latest agent activity on top.'
        : 'Manual keeps the order you set by dragging or Move up and Move down. Most recent first puts the agents that woke or worked last on top.'}
      aria-label={`Order ${noun}`}
      data-testid={`${kind}-sort`}
      value={sort}
      onChange={(value) => setSort(value as SidebarSort)}
      className="cursor-pointer"
      options={SIDEBAR_SORTS.map((value) => ({ value, label: SORT_LABELS[value] }))}
    />
  );
}

const KIND_LABELS: Record<ThemeKindFilter, string> = { all: 'All themes', dark: 'Dark', light: 'Light' };

/** One theme, drawn in its own colors. */
function ThemeCard({ theme, selected, gradientsEnabled, onPick, detail }: { theme: ThemeDefinition; selected: boolean; gradientsEnabled: boolean; onPick: () => void; detail?: string }) {
  const hasGradient = gradientsEnabled && theme.gradients?.background;
  const cardStyle: React.CSSProperties = {
    backgroundColor: theme.colors.base,
    ...(hasGradient ? { backgroundImage: theme.gradients!.background } : {}),
  };
  const nameStyle: React.CSSProperties = {
    color: theme.colors.text,
    ...(gradientsEnabled && theme.fonts?.ui ? { fontFamily: theme.fonts.ui } : {}),
  };
  return (
    <button
      onClick={onPick}
      type="button"
      aria-pressed={selected}
      data-testid={`theme-card-${theme.id}`}
      className={`flex flex-col rounded-lg border-2 p-3 transition-colors cursor-pointer focus-ring ${
        selected ? 'border-ctp-accent' : 'border-surface-1 hover:border-ctp-subtext0'
      }`}
      style={cardStyle}
    >
      <div className="flex gap-1.5 mb-2" aria-hidden="true">
        {[theme.colors.mantle, theme.colors.surface0, theme.colors.text, theme.colors.accent].map((color, i) => (
          <div key={i} className="w-5 h-5 rounded-full" style={{ backgroundColor: color }} />
        ))}
      </div>
      <span className={`${textRole.compact} ${textRole.emphasis} text-left`} style={nameStyle}>{theme.name}</span>
      {detail && <span className={`${textRole.help} text-left`} style={nameStyle}>{detail}</span>}
    </button>
  );
}

/**
 * Every built-in and plugin theme, searchable, filterable by light or dark,
 * and grouped by where it comes from (#2754). The current theme is named
 * above the list, so it stays findable when a search hides its card.
 */
function ThemePicker({ themeId, applied, availableThemeIds, gradientsEnabled, onPick, paired, onChange }: {
  themeId: ThemeId;
  /** The theme showing, which is the fallback when the saved one isn't installed. */
  applied: ThemeDefinition;
  availableThemeIds: ThemeId[];
  gradientsEnabled: boolean;
  onPick: (id: ThemeId) => void;
  paired?: PairedAppearance;
  onChange: (change: ThemeSelectionChange) => void;
}) {
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState<ThemeKindFilter>('all');
  const plugins = usePluginStore((s) => s.plugins);
  const idBase = useId();
  const pluginName = (pluginId: string) => plugins[pluginId]?.manifest.name;
  const themes = useMemo(
    () => availableThemeIds.map((id) => getTheme(id)).filter((t): t is ThemeDefinition => !!t),
    [availableThemeIds],
  );
  const currentPair = paired?.pairId ? getThemePair(paired.pairId) : undefined;
  const activeKind = paired ? 'all' : kind;
  const groups = paired
    ? [...groupThemePairs(themes, query, paired.side), ...groupThemes(themes.filter((theme) => !originalThemePair(theme.id) || (!currentPair && theme.id === themeId)), { query, kind: activeKind, pluginName })]
    : groupThemes(themes, { query, kind: activeKind, pluginName });
  const selectedId = currentPair ? `pair:${currentPair.id}` : themeId;
  const current = themes.find((t) => t.id === themeId);
  const currentShown = groups.some((g) => g.themes.some((t) => t.id === selectedId));
  const filtered = query.trim() !== '' || activeKind !== 'all';
  // The button pressed goes away, so focus goes back to the search.
  const clear = () => { setQuery(''); setKind('all'); searchRef.current?.focus(); };
  const shownCount = groups.reduce((n, g) => n + g.themes.length, 0);
  // A saved theme that isn't installed (a removed plugin, a pack theme from before #2753) shows the fallback.
  const missing = !current;
  const markedId = missing ? applied.id : selectedId;

  return (
    <div data-testid="theme-picker">
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <input
          ref={searchRef}
          type="search"
          aria-label="Search themes"
          placeholder="Search themes"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className={`${settingsInput} flex-1 basis-40 min-w-0 max-w-full`}
        />
        {paired ? <SettingsSelect
          aria-label="Appearance"
          className="min-w-0 max-w-full"
          value={paired.appearance}
          onChange={(value) => onChange({ appearance: value as ThemeAppearance })}
          options={[
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
            { value: 'system', label: 'Match my computer' },
          ]}
        /> : <SettingsSelect
          aria-label="Show"
          value={kind}
          onChange={(value) => setKind(value as ThemeKindFilter)}
          className="cursor-pointer min-w-0 max-w-full"
          options={Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }))}
        />}
      </div>
      <p role="status" className="sr-only" data-testid="theme-picker-status">
        {filtered ? (shownCount === 0 ? 'No themes match' : `${shownCount} ${shownCount === 1 ? 'theme' : 'themes'}`) : ''}
      </p>
      {missing && (
        <p className={`${settingsHelp} mb-3`} data-testid="current-theme">
          Your saved theme isn't installed, so {applied.name} is showing. Pick a theme below.
        </p>
      )}
      {current && (
        <p className={`${settingsHelp} mb-3`} data-testid="current-theme">
          Using {currentPair?.name ?? current.name}, from {currentPair?.group ?? themeSource(current, pluginName, themes).label}.
          {!currentShown && (
            <>
              {' '}It's hidden by the search or filter.{' '}
              <button type="button" onClick={clear} className="underline text-ctp-text focus-ring rounded-sm cursor-pointer">Show all themes</button>
            </>
          )}
        </p>
      )}
      {groups.length === 0 ? (
        <div data-testid="theme-picker-empty">
          <p className={settingsHelp}>No themes match{query.trim() ? ` "${query.trim()}"` : ''}{activeKind !== 'all' ? ` among ${kind} themes` : ''}.</p>
          <Button kind="ghost" onClick={clear} className="mt-2">Clear search and filter</Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {groups.map((group, i) => {
            // From the position: a key like "collection:Tech Modern" has a space, which aria-labelledby splits on.
            const headingId = `${idBase}-group-${i}`;
            return (
              <section key={group.key} aria-labelledby={headingId} data-testid={`theme-group-${group.key}`}>
                <h4 id={headingId} className={`${textRole.subheading} text-ctp-subtext1 mb-1.5`}>{group.label}</h4>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(min(8.5rem,100%),1fr))] gap-2">
                  {group.themes.map((theme) => {
                    const pair = group.key.startsWith('mood:') ? getThemePair(theme.id.slice('pair:'.length)) : undefined;
                    const borrowed = pair && themePairStandIn(pair);
                    const standIn = borrowed && getTheme(borrowed.id);
                    const detail = standIn && borrowed
                      ? `${borrowed.side === 'light' ? 'Light' : 'Dark'} uses ${standIn.name} as a stand-in.`
                      : undefined;
                    return (
                      <ThemeCard
                        key={theme.id}
                        theme={theme}
                        selected={theme.id === markedId}
                        gradientsEnabled={gradientsEnabled}
                        detail={detail}
                        onPick={() => pair ? onChange({ pairId: pair.id }) : onPick(theme.id)}
                      />
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function DisplaySettingsView() {
  const themeId = useThemeStore((s) => s.themeId);
  const setTheme = useThemeStore((s) => s.setTheme);
  const appliedTheme = useThemeStore((s) => s.theme);
  const availableThemeIds = useThemeStore((s) => s.availableThemeIds);
  const gradientsEnabled = useThemeStore((s) => s.experimentalGradients);
  const paired = useThemeStore((s) => s.paired);
  const changeSelection = useThemeStore((s) => s.changeSelection);
  const [themeSaveFailed, setThemeSaveFailed] = useState(false);
  const saveTheme = async (change: () => Promise<void>) => {
    setThemeSaveFailed(false);
    try {
      await change();
    } catch {
      // telemetry-exempt: the settings page displays the failed save.
      setThemeSaveFailed(true);
    }
  };
  const setThemeGradients = useThemeStore((s) => s.setThemeGradients);
  const [gradientsSaving, setGradientsSaving] = useState(false);
  const [gradientsSaveFailed, setGradientsSaveFailed] = useState(false);
  const changeGradients = async (on: boolean) => {
    setGradientsSaving(true);
    setGradientsSaveFailed(false);
    setGradientsSaveFailed(!await setThemeGradients(on));
    setGradientsSaving(false);
  };

  return (
    <SettingsPage title="Display & UI" description="App appearance and sidebar views.">
      <SettingsSection title="Views">
        <IdleProjectsSetting />
        <SidebarSortSetting kind="project" />
        <SidebarSortSetting kind="agent" />
      </SettingsSection>

      <SettingsSection title="Color theme">
        <SettingsToggleField
          label="Theme gradients & fonts"
          help="Let themes use their own font families and background gradients. Themes that don't define any look the same either way."
          testId="theme-gradients-row"
          checked={gradientsEnabled}
          disabled={gradientsSaving}
          onChange={(on) => { void changeGradients(on); }}
        />
        {gradientsSaveFailed && (
          <SettingsBlock>
            <p className={settingsError} role="alert">{SETTING_NOT_SAVED_TEXT}</p>
          </SettingsBlock>
        )}
        <SettingsBlock>
          {themeSaveFailed && <p className={settingsError} role="alert">{SETTING_NOT_SAVED_TEXT}</p>}
          <ThemePicker themeId={themeId} applied={appliedTheme} availableThemeIds={availableThemeIds} gradientsEnabled={gradientsEnabled}
            paired={paired} onPick={(id) => { void saveTheme(() => setTheme(id)); }}
            onChange={(change) => { void saveTheme(() => changeSelection(change)); }} />
        </SettingsBlock>
      </SettingsSection>
    </SettingsPage>
  );
}
