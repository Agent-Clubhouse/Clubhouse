import type { PluginManifest } from '../../../../shared/plugin-types';

// Tab icon: 4-directional move/pan icon
const CANVAS_TAB_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></svg>`;

// Rail icon: same move icon for the sidebar rail
const CANVAS_RAIL_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></svg>`;

export const manifest: PluginManifest = {
  id: 'canvas',
  name: 'Canvas',
  version: '0.1.0',
  description: 'Free-form spatial workspace for arranging agent views, file views, and browser views.',
  author: 'Clubhouse',
  engine: { api: 0.9 },
  scope: 'dual',
  // 'agents.free-agent-mode' (dangerous) is granted deliberately: the "+ New Agent"
  // picker exposes a user-initiated Free Agent Mode toggle (AddAgentDialog), and
  // without this permission every create silently threw at the plugin-api-agents.ts
  // gate. Usage is limited to that single opt-in call site — never defaulted on.
  permissions: ['commands', 'storage', 'agents', 'agents.free-agent-mode', 'projects', 'widgets', 'navigation', 'files', 'git', 'terminal', 'annex'],
  contributes: {
    tab: { label: 'Canvas', title: 'Canvas', icon: CANVAS_TAB_ICON, layout: 'full' },
    railItem: { label: 'Canvas', title: 'Canvas', icon: CANVAS_RAIL_ICON, position: 'top' },
    commands: [
      { id: 'reset-viewport', title: 'Reset Canvas Viewport', defaultBinding: 'Meta+Shift+0' },
    ],
    storage: { scope: 'project-local' },
    settings: [
      {
        key: 'bidirectional-wires',
        type: 'boolean',
        label: 'Show connections as two-way',
        description: 'Display only: one-way connections are drawn as two-way. Access does not change.',
        default: false,
      },
      {
        key: 'create-bidirectional-wires',
        type: 'boolean',
        label: 'Create two-way connections',
        description: 'Changes access: connecting two agents also connects them back.',
        default: true,
      },
    ],
    help: {},
  },
  settingsPanel: 'declarative',
};
