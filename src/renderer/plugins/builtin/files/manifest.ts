import type { PluginManifest } from '../../../../shared/plugin-types';

const FOLDER_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;

export const manifest: PluginManifest = {
  id: 'files',
  name: 'Files',
  version: '1.0.0',
  description: 'Project file browser with Monaco editor, markdown preview, and image display.',
  author: 'Clubhouse',
  engine: { api: 0.9 },
  scope: 'project',
  permissions: ['files', 'files.watch', 'git', 'commands', 'notifications', 'storage', 'canvas', 'annex', 'projects'],
  contributes: {
    // Not shown here: a paired computer on v0.43 builds its Files tab for this computer's projects from it.
    tab: { label: 'Files', title: 'Files', icon: FOLDER_ICON, layout: 'sidebar-content' },
    canvasWidgets: [
      {
        id: 'file-viewer',
        label: 'File Viewer',
        icon: FOLDER_ICON,
        defaultSize: { width: 560, height: 480 },
        metadataKeys: ['projectId', 'filePath', 'rootPath'],
      },
    ],
    settings: [
      {
        key: 'showHiddenFiles',
        type: 'boolean',
        label: 'Show hidden files',
        description: 'Display files and directories starting with a dot.',
        default: true,
      },
    ],
    help: {},
  },
  settingsPanel: 'declarative',
};
