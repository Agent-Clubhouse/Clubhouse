/** Agents' picture files. */
import { iconFolder } from './icon-folder';

const icons = iconFolder('agent-icons');
export const getAgentIconsDir = icons.dir;
/** Where an agent icon file is, or null for a name outside the icons folder. */
export const agentIconFilePath = icons.filePath;
export const readAgentIconData = icons.read;
/** Stage an image; `updateDurable` owns postcommit cleanup. */
export const writeAgentIconFile = icons.write;
