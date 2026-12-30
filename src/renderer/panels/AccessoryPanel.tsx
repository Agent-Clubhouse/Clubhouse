import { useEffect, useState } from 'react';
import { useUpdateStore } from '../stores/updateStore';
import { SettingsSubPage } from '../../shared/types';
import { useFeedbackStore } from '../stores/feedbackStore';

export interface SettingsCategory {
  label: string;
  page: SettingsSubPage;
  /** The sidebar group the page sits in. Pages without one are plain App pages. */
  group?: 'managed';
  /** Indented under the group's "Agent parts" label. */
  part?: boolean;
}

/** Clubhouse-managed agents (#2819): the group that follows About and Agents & CLIs. */
const MANAGED_PAGES: SettingsCategory[] = [
  { label: 'Instruction blocks', page: 'managed-blocks', group: 'managed', part: true },
  { label: 'Skills', page: 'managed-skills', group: 'managed', part: true },
  { label: 'MCP servers', page: 'managed-mcp', group: 'managed', part: true },
  { label: 'Templates', page: 'managed-templates', group: 'managed' },
  { label: 'Helpers', page: 'helpers', group: 'managed' },
  { label: 'Move to managed', page: 'managed-switch', group: 'managed' },
];

/**
 * The settings categories, split into app-wide and per-project pages. Used by the
 * sidebar's settings navigator and the command palette.
 */
export function useSettingsCategories(): { app: SettingsCategory[]; project: SettingsCategory[] } {
  const previewChannel = useUpdateStore((s) => s.settings.previewChannel);
  const previewSaveRevision = useUpdateStore((s) => s.previewSaveRevision);
  const [showExperimental, setShowExperimental] = useState(false);
  const initFeedback = useFeedbackStore((s) => s.init);
  useEffect(() => { void initFeedback(); }, [initFeedback]);
  useEffect(() => {
    let readVersion = 0;
    const refresh = () => {
      const version = ++readVersion;
      void window.clubhouse.app.isPreviewEligible().then(
        (isPreview) => { if (version === readVersion) setShowExperimental(isPreview); },
        () => { if (version === readVersion) setShowExperimental(false); },
      );
    };
    // Paired-host saves may change eligibility without mutating this window's update store.
    const unsubscribe = window.clubhouse.app.onThemeChanged(refresh);
    refresh();
    return () => { ++readVersion; unsubscribe(); };
  }, [previewChannel, previewSaveRevision]);

  const app: SettingsCategory[] = [
    { label: 'About', page: 'about' },
    { label: 'Agents & CLIs', page: 'orchestrators' },
    ...MANAGED_PAGES,
    // Auto and the difficulty presets (#3186): they pick for more than helpers, so not under Managed agents.
    { label: 'Smart routing', page: 'smart-selection' },
    // Plan limits and token use for every provider (docs/usage-attribution.md).
    { label: 'Usage', page: 'usage' },
    { label: 'Dispatcher', page: 'dispatcher' },
    // After Dispatcher for now; the settings reorganization (#2750) moves it.
    { label: 'Actions', page: 'actions' },
    { label: 'Group Projects', page: 'group-projects' },
    { label: 'Display & UI', page: 'display' },
    { label: 'External editor', page: 'editor' },
    { label: 'Keyboard shortcuts', page: 'keyboard-shortcuts' },
    { label: 'Notifications & alerts', page: 'notifications' },
    { label: 'Plugins', page: 'plugins' },
    // Annex is stable (#1151), so its page shows with Preview off too (#2811). One page for the network (#3067).
    { label: 'Annex Network', page: 'annex' },
    { label: 'Repository imports', page: 'repository-imports' },
    { label: 'Updates', page: 'updates' },
    { label: 'Logging', page: 'logging' },
    { label: 'Feedback', page: 'feedback' },
    ...(showExperimental ? [{ label: 'Experimental', page: 'experimental' as SettingsSubPage }] : []),
    { label: "What's new", page: 'whats-new' },
  ];
  const project: SettingsCategory[] = [
    { label: 'General', page: 'project' },
    { label: 'Agents & CLIs', page: 'orchestrators' },
    { label: 'Plugins', page: 'plugins' },
  ];
  return { app, project };
}

/** Whether `page` is the selected settings page (plugin detail counts as Plugins). */
export function isSettingsPageActive(current: SettingsSubPage, page: SettingsSubPage): boolean {
  return current === page
    || (page === 'plugins' && current === 'plugin-detail')
    || (page === 'annex' && current === 'annex-control')
    || (page === 'helpers' && current === 'managed-orchestration');
}
