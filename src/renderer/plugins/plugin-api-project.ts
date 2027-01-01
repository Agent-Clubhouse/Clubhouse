import type {
  PluginContext,
  ProjectAPI,
  ProjectsAPI,
  GitAPI,
  DirectoryEntry,
  GitStatus,
  GitCommit,
  ProjectInfo,
} from '../../shared/plugin-types';
import type { Agent, GitInfo } from '../../shared/types';
import { resolvePath } from './plugin-api-files';
import { useProjectStore } from '../stores/projectStore';
import { useAgentStore } from '../stores/agentStore';
import { useChromeStore } from '../chrome/chromeStore';
import { sidebarProjectOrder } from '../chrome/sidebar/sidebarProjectOrder';
import { useRemoteProjectStore, isRemoteProjectId, parseNamespacedId } from '../stores/remoteProjectStore';

export function createProjectAPI(ctx: PluginContext): ProjectAPI {
  const { projectPath, projectId } = ctx;
  if (!projectPath || !projectId) {
    throw new Error('ProjectAPI requires projectPath and projectId');
  }

  // As api.files: a path that leaves the project is refused.
  const inProject = (relativePath: string) => resolvePath(projectPath, relativePath);

  return {
    projectPath,
    projectId,
    async readFile(relativePath: string): Promise<string> {
      return window.clubhouse.file.read(inProject(relativePath));
    },
    async writeFile(relativePath: string, content: string): Promise<void> {
      await window.clubhouse.file.write(inProject(relativePath), content);
    },
    async deleteFile(relativePath: string): Promise<void> {
      await window.clubhouse.file.delete(inProject(relativePath));
    },
    async fileExists(relativePath: string): Promise<boolean> {
      const fullPath = inProject(relativePath);
      try {
        await window.clubhouse.file.read(fullPath);
        return true;
      } catch { // telemetry-exempt: a failed read is the answer: the file does not exist.
        return false;
      }
    },
    async listDirectory(relativePath = '.'): Promise<DirectoryEntry[]> {
      const tree = await window.clubhouse.file.readTree(inProject(relativePath));
      return tree.map(({ name, path, isDirectory }: DirectoryEntry) => ({ name, path, isDirectory }));
    },
  };
}

const projectInfo = (p: { id: string; name: string; displayName?: string; path: string }): ProjectInfo =>
  ({ id: p.id, name: p.displayName || p.name, path: p.path });

export function createProjectsAPI(): ProjectsAPI {
  return {
    list(): ProjectInfo[] {
      // In the sidebar's order (#2447), so a canvas card's picker matches it: pinned first,
      // idle last.
      const projectState = useProjectStore.getState();
      const agents = Object.values(useAgentStore.getState().agents);
      const agentsByProject: Record<string, Agent[]> = {};
      for (const agent of agents) (agentsByProject[agent.projectId] ??= []).push(agent);
      const ordered = sidebarProjectOrder(projectState.projects, useChromeStore.getState(), {
        runningIds: new Set(agents.filter((a) => a.status === 'running').map((a) => a.projectId)),
        // Pickers open in app views (the canvas), where the sidebar exempts no selected project.
        activeProjectId: null,
        now: Date.now(),
        // The Recent order puts running agents first, as the sidebar's does (#3558); the picker lists
        // local projects only, so each row is just itself.
        agentsByProject,
        agentActivity: useChromeStore.getState().agentActivity,
      });
      return [...ordered, ...useRemoteProjectStore.getState().getAllRemoteProjects()].map(projectInfo);
    },
    getActive(): ProjectInfo | null {
      const store = useProjectStore.getState();
      const project = store.projects.find((p) => p.id === store.activeProjectId);
      return project ? projectInfo(project) : null;
    },
  };
}

export function createGitAPI(ctx: PluginContext): GitAPI {
  const { projectPath, projectId } = ctx;
  if (!projectPath) {
    throw new Error('GitAPI requires projectPath');
  }

  let readInfo: (subPath?: string) => Promise<Pick<GitInfo, 'status' | 'log' | 'branch'>>;
  let readDiff: (filePath: string, staged: boolean) => Promise<string>;
  if (projectId && isRemoteProjectId(projectId)) {
    const parsed = parseNamespacedId(projectId);
    if (!parsed) throw new Error('Invalid remote project ID');
    const gitOp = (params: { operation: string; [key: string]: unknown }) =>
      window.clubhouse.annexClient.gitOperation(parsed.satelliteId, parsed.agentId, params) as Promise<any>;
    readInfo = () => gitOp({ operation: 'info' });
    readDiff = (file, staged) => gitOp({ operation: 'diff', file, staged, pathScope: 'cwd' });
  } else {
    readInfo = (subPath) => window.clubhouse.git.info(subPath && subPath !== '.' ? `${projectPath}/${subPath}` : projectPath);
    readDiff = (filePath, staged) => window.clubhouse.git.diff(projectPath, filePath, staged, undefined, 'cwd');
  }

  return {
    async status(): Promise<GitStatus[]> {
      const { status } = await readInfo();
      return (status || []).map((s) => ({ path: s.path, status: s.status, staged: s.staged }));
    },
    async log(limit = 20): Promise<GitCommit[]> {
      const { log } = await readInfo();
      return (log || []).slice(0, limit).map(({ hash, shortHash, subject, author, date }) => ({ hash, shortHash, subject, author, date }));
    },
    async currentBranch(subPath?: string): Promise<string> {
      return (await readInfo(subPath)).branch;
    },
    async diff(filePath: string, staged = false): Promise<string> {
      return readDiff(filePath, staged);
    },
  };
}
