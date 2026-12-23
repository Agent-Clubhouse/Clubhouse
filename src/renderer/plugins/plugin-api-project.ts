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

  return {
    projectPath,
    projectId,
    async readFile(relativePath: string): Promise<string> {
      const fullPath = `${projectPath}/${relativePath}`;
      return window.clubhouse.file.read(fullPath);
    },
    async writeFile(relativePath: string, content: string): Promise<void> {
      const fullPath = `${projectPath}/${relativePath}`;
      await window.clubhouse.file.write(fullPath, content);
    },
    async deleteFile(relativePath: string): Promise<void> {
      const fullPath = `${projectPath}/${relativePath}`;
      await window.clubhouse.file.delete(fullPath);
    },
    async fileExists(relativePath: string): Promise<boolean> {
      try {
        const fullPath = `${projectPath}/${relativePath}`;
        await window.clubhouse.file.read(fullPath);
        return true;
      } catch {
        return false;
      }
    },
    async listDirectory(relativePath = '.'): Promise<DirectoryEntry[]> {
      const fullPath = `${projectPath}/${relativePath}`;
      const tree = await window.clubhouse.file.readTree(fullPath);
      return tree.map((node: { name: string; path: string; isDirectory: boolean }) => ({
        name: node.name,
        path: node.path,
        isDirectory: node.isDirectory,
      }));
    },
  };
}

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
      const local = ordered.map((p) => ({
        id: p.id,
        name: p.displayName || p.name,
        path: p.path,
      }));
      const remote = useRemoteProjectStore.getState().getAllRemoteProjects().map((p) => ({
        id: p.id,
        name: p.displayName || p.name,
        path: p.path,
      }));
      return [...local, ...remote];
    },
    getActive(): ProjectInfo | null {
      const store = useProjectStore.getState();
      const project = store.projects.find((p) => p.id === store.activeProjectId);
      if (!project) return null;
      return { id: project.id, name: project.displayName || project.name, path: project.path };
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
      return (log || []).slice(0, limit).map((e) => ({
        hash: e.hash,
        shortHash: e.shortHash,
        subject: e.subject,
        author: e.author,
        date: e.date,
      }));
    },
    async currentBranch(subPath?: string): Promise<string> {
      return (await readInfo(subPath)).branch;
    },
    async diff(filePath: string, staged = false): Promise<string> {
      return readDiff(filePath, staged);
    },
  };
}
