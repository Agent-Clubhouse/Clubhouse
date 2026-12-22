import commandPalette from './content/general-command-palette.md';
import updates from './content/general-updates.md';
import projectsGit from './content/projects-git.md';
import agentsChatChrome from './content/agents-chat.chrome.md';
import agentsOrchestratedHelpersChrome from './content/agents-orchestrated-helpers.chrome.md';
import agentsConnectionsChrome from './content/agents-connections.chrome.md';
import canvasChrome from './content/canvas.chrome.md';
import agentsActions from './content/agents-actions.md';
import groupProjects from './content/group-projects.md';
import groupProjectGlossary from './content/group-project-glossary.md';
import agentsHandoffs from './content/agents-handoffs.md';
import { PREPARE_HANDOFF_SKILL_MD } from '../../../shared/prepare-handoff-skill';

/**
 * The prepare-handoff skill exactly as agents get it (#3344), so the Handoffs
 * article can link to what it says. Generated from the delivered text.
 */
export const PREPARE_HANDOFF_SKILL_TOPIC_CONTENT = [
  '# The prepare-handoff skill',
  '',
  'Clubhouse gives this skill to agents that may offer handoffs, at their next start. This is its exact text. [Back to Handoffs](#help:agents-handoffs)',
  '',
  '```markdown',
  PREPARE_HANDOFF_SKILL_MD.trimEnd(),
  '```',
  '',
].join('\n');
import agentsDispatcherChrome from './content/agents-dispatcher.chrome.md';
import agentsManagedChrome from './content/agents-managed.chrome.md';
import agentsAccessChrome from './content/agents-access.chrome.md';
import settingsOrchestrators from './content/settings-orchestrators.md';
import agentsAntigravity from './content/agents-antigravity.md';
import agentsClisUsageChrome from './content/agents-clis-usage.chrome.md';
import settingsLogging from './content/settings-logging.md';
import settingsPrivacyChrome from './content/settings-privacy.chrome.md';
import comingFromClassicChrome from './content/general-coming-from-classic.chrome.md';
import gettingStartedChrome from './content/general-getting-started.chrome.md';
import navigationChrome from './content/general-navigation.chrome.md';
import keyboardShortcutsChrome from './content/general-keyboard-shortcuts.chrome.md';
import projectsOverviewChrome from './content/projects-overview.chrome.md';
import projectsSettingsChrome from './content/projects-settings.chrome.md';
import agentsOverviewChrome from './content/agents-overview.chrome.md';
import agentsDurableChrome from './content/agents-durable.chrome.md';
import agentsQuickChrome from './content/agents-quick.chrome.md';
import agentsTerminalChrome from './content/agents-terminal.chrome.md';
import pluginsOverviewChrome from './content/plugins-overview.chrome.md';
import pluginsPermissionsChrome from './content/plugins-permissions.chrome.md';
import pluginsCreatingChrome from './content/plugins-creating.chrome.md';
import settingsThemesChrome from './content/settings-themes.chrome.md';
import settingsSoundChrome from './content/settings-sound.chrome.md';
import settingsNotificationsChrome from './content/settings-notifications.chrome.md';
import settingsAnnexChrome from './content/settings-annex.chrome.md';
import troubleshootingCommonChrome from './content/troubleshooting-common.chrome.md';
import troubleshootingSafeModeChrome from './content/troubleshooting-safe-mode.chrome.md';

export interface HelpTopic {
  id: string;
  title: string;
  content: string;
}

export interface HelpSection {
  id: string;
  title: string;
  topics: HelpTopic[];
}

/** The Dispatcher's article (#3053). */
export const DISPATCHER_TOPIC: HelpTopic = { id: 'agents-dispatcher', title: 'Dispatcher', content: agentsDispatcherChrome };
export const GROUP_PROJECT_TOPICS: HelpTopic[] = [
  { id: 'group-projects', title: 'Group projects', content: groupProjects },
  { id: 'group-project-glossary', title: 'Group project glossary', content: groupProjectGlossary },
];

/**
 * Every built-in article. Titles are sentence case. The welcome tour and saved
 * selections link to topic ids, so keep them stable.
 */
export const HELP_SECTIONS: HelpSection[] = [
  {
    id: 'general',
    title: 'General',
    topics: [
      { id: 'getting-started', title: 'Getting started', content: gettingStartedChrome },
      { id: 'command-palette', title: 'Command palette', content: commandPalette },
      { id: 'navigation', title: 'Navigation and layout', content: navigationChrome },
      { id: 'keyboard-shortcuts', title: 'Keyboard shortcuts', content: keyboardShortcutsChrome },
      { id: 'coming-from-classic', title: 'Coming from classic', content: comingFromClassicChrome },
      { id: 'updates', title: 'Updates', content: updates },
    ],
  },
  {
    id: 'projects',
    title: 'Projects',
    topics: [
      { id: 'projects-overview', title: 'Managing projects', content: projectsOverviewChrome },
      { id: 'projects-git', title: 'Git', content: projectsGit },
      { id: 'projects-settings', title: 'Project settings', content: projectsSettingsChrome },
    ],
  },
  {
    id: 'agents',
    title: 'Agents and orchestrators',
    topics: [
      { id: 'agents-overview', title: 'Agents', content: agentsOverviewChrome },
      { id: 'agents-chat', title: 'Chat and media', content: agentsChatChrome },
      { id: 'agents-managed', title: 'Managed agents', content: agentsManagedChrome },
      { id: 'agents-access', title: 'Access and Clubhouse permissions', content: agentsAccessChrome },
      { id: 'agents-durable', title: 'Durable agents', content: agentsDurableChrome },
      { id: 'agents-quick', title: 'Quick agents', content: agentsQuickChrome },
      { id: 'agents-terminal', title: 'CLI and transcripts', content: agentsTerminalChrome },
      { id: 'agents-orchestrated-helpers', title: 'Helpers and Smart routing', content: agentsOrchestratedHelpersChrome },
      DISPATCHER_TOPIC,
      { id: 'agents-connections', title: 'Connections', content: agentsConnectionsChrome },
      { id: 'canvas', title: 'Canvas', content: canvasChrome },
      ...GROUP_PROJECT_TOPICS,
      { id: 'agents-actions', title: 'Actions', content: agentsActions },
      { id: 'agents-handoffs', title: 'Handoffs', content: agentsHandoffs },
      { id: 'agents-prepare-handoff', title: 'The prepare-handoff skill', content: PREPARE_HANDOFF_SKILL_TOPIC_CONTENT },
      { id: 'orchestrators', title: 'Agents and CLIs', content: settingsOrchestrators },
      { id: 'agents-antigravity', title: 'Antigravity CLI', content: agentsAntigravity },
      { id: 'agents-clis-usage', title: 'CLIs and usage', content: agentsClisUsageChrome },
    ],
  },
  {
    id: 'plugins',
    title: 'Plugins',
    topics: [
      { id: 'plugins-overview', title: 'Installing and using plugins', content: pluginsOverviewChrome },
      { id: 'plugins-permissions', title: 'Plugin permissions', content: pluginsPermissionsChrome },
      { id: 'plugins-creating', title: 'Creating plugins', content: pluginsCreatingChrome },
    ],
  },
  {
    id: 'settings',
    title: 'Settings',
    topics: [
      { id: 'settings-themes', title: 'Display and UI', content: settingsThemesChrome },
      { id: 'settings-sound', title: 'Sound', content: settingsSoundChrome },
      { id: 'settings-notifications', title: 'Notifications and alerts', content: settingsNotificationsChrome },
      { id: 'settings-annex', title: 'Annex Network', content: settingsAnnexChrome },
      { id: 'settings-logging', title: 'Logging and diagnostics', content: settingsLogging },
      { id: 'settings-privacy', title: 'Privacy and diagnostics', content: settingsPrivacyChrome },
    ],
  },
  {
    id: 'troubleshooting',
    title: 'Troubleshooting',
    topics: [
      { id: 'troubleshooting-common', title: 'Common issues', content: troubleshootingCommonChrome },
      { id: 'troubleshooting-safe-mode', title: 'Safe mode and recovery', content: troubleshootingSafeModeChrome },
    ],
  },
];

/** Older name for HELP_SECTIONS, still imported outside this folder. */
export const CHROME_HELP_SECTIONS = HELP_SECTIONS;

/** The built-in sections. */
export function getHelpSections(): HelpSection[] {
  return HELP_SECTIONS;
}
