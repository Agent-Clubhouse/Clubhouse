import { skillsFolderOf } from '../../../../shared/skills-folder';
import type { OrchestratorInfo } from '../../../../shared/types';

/** How a CLI's conventions name the files and folders its settings pages write. */
export function conventionLabels(conventions: OrchestratorInfo['conventions']) {
  const instructionsFile = (() => {
    if (!conventions) return 'instructions';
    const { configDir, localInstructionsFile } = conventions;
    // Claude Code: CLAUDE.md lives at project root, not under configDir
    if (localInstructionsFile === 'CLAUDE.md') return 'CLAUDE.md';
    return `${configDir}/${localInstructionsFile}`;
  })();
  return {
    instructionsFile,
    skillsFolder: conventions ? `${skillsFolderOf(conventions)}/` : '.claude/skills/',
    mcpFile: conventions?.mcpConfigFile || '.mcp.json',
    permissionRules: conventions?.permissionRules !== false,
    permissionsFile: conventions?.permissionRules === false ? 'Not supported by this CLI' : conventions ? `${conventions.configDir}/${conventions.localSettingsFile}` : '.claude/settings.local.json',
  };
}
