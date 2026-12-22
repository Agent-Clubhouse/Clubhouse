import { create } from 'zustand';
import { Project } from '../../shared/types';
import { useBadgeStore } from './badgeStore';
import { guarded } from './navigationGuard';
import { useUIStore } from './uiStore';

interface ProjectState {
  projects: Project[];
  activeProjectId: string | null;
  gitStatus: Record<string, boolean>; // projectId -> hasGit
  projectIcons: Record<string, string>; // projectId -> data URL
  setActiveProject: (id: string | null) => void;
  /** False until the first loadProjects settles, so an empty list can be told from "not loaded yet". */
  projectsLoaded: boolean;
  /** Why the list could not be read, until a read succeeds. An empty list then says nothing about what's on disk (#4474). */
  projectsError: string | null;
  loadProjects: () => Promise<void>;
  /** Re-read how the known projects look, leaving the list and its order alone (#2597). */
  syncProjectDisplay: () => Promise<void>;
  addProject: (path: string) => Promise<Project>;
  removeProject: (id: string) => Promise<void>;
  pickAndAddProject: () => Promise<Project | null>;
  checkGit: (projectId: string, dirPath: string) => Promise<boolean>;
  gitInit: (projectId: string, dirPath: string) => Promise<boolean>;
  updateProject: (id: string, updates: Partial<Pick<Project, 'color' | 'icon' | 'emoji' | 'name' | 'displayName' | 'orchestrator'>>) => Promise<void>;
  pickProjectIcon: (projectId: string) => Promise<void>;
  pickProjectImage: () => Promise<string | null>;
  saveCroppedProjectIcon: (projectId: string, dataUrl: string) => Promise<void>;
  reorderProjects: (orderedIds: string[]) => Promise<void>;
  loadProjectIcon: (project: Project) => Promise<void>;
}

/**
 * The last project opened: its plugins, and their unsaved work, stay loaded
 * while no project is selected, until a different one is opened (#6130).
 */
let loadedProjectId: string | null = null;

/**
 * Run something that closes a project. Closing the loaded one asks first; on
 * Cancel the action is dropped (#6130).
 */
export function guardProjectClose(id: string, action: () => void): void {
  guarded(action, () => id !== loadedProjectId, 'project');
}

/** Only the active project's git status is shown, so only it is checked: each check starts a git process. */
function checkActiveGit(get: () => ProjectState): void {
  const { activeProjectId, projects, gitStatus, checkGit } = get();
  const project = projects.find((p) => p.id === activeProjectId);
  if (project && gitStatus[project.id] === undefined) void checkGit(project.id, project.path);
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  projects: [],
  projectsLoaded: false,
  projectsError: null,
  activeProjectId: null,
  gitStatus: {},
  projectIcons: {},

  setActiveProject: (id) => {
    const switchTo = () => {
      set({ activeProjectId: id });
      checkActiveGit(get);
    };
    // Switching away unmounts the agent settings pane, so it asks first when
    // that holds unsaved edits (#4509). Choosing the current project doesn't.
    // Opening a different project also unloads Files and its drafts (#6130).
    const unloads = id !== null && id !== loadedProjectId;
    guarded(switchTo, () => get().activeProjectId === id, unloads ? 'project' : 'any');
  },

  loadProjects: async () => {
    let projects: Project[];
    try {
      projects = await window.clubhouse.project.list();
    } catch (err) {
      set({ projectsLoaded: true, projectsError: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    set({ projects, projectsLoaded: true, projectsError: null });
    checkActiveGit(get);
    // Load icons for projects that have them
    for (const p of projects) {
      if (p.icon) {
        get().loadProjectIcon(p);
      }
    }
  },

  syncProjectDisplay: async () => {
    const listed: Project[] = await window.clubhouse.project.list();
    if (get().projectsError) set({ projectsError: null });
    const latest = new Map<string, Project>(listed.map((p) => [p.id, p]));
    const known = get().projects;
    // Removes belong to whoever made them: their own replies update the list.
    const updated = known.map((p) => {
      const next = latest.get(p.id);
      if (!next) return p;
      const same = p.name === next.name && p.displayName === next.displayName && p.color === next.color && p.emoji === next.emoji && p.icon === next.icon;
      return same ? p : { ...p, name: next.name, displayName: next.displayName, color: next.color, emoji: next.emoji, icon: next.icon };
    });
    // A project added in main (the Dispatcher's add_project, #3239) joins the end of the list.
    // Before the first load there's no list to join; loadProjects reads it whole.
    const knownIds = new Set(known.map((p) => p.id));
    const added = get().projectsLoaded ? listed.filter((p) => !knownIds.has(p.id)) : [];
    if (added.length === 0 && updated.every((p, i) => p === known[i])) return;
    set({ projects: [...updated, ...added] });
    // A project can be opened before the list that has it arrives.
    checkActiveGit(get);
    const iconChanged = updated.filter((p, i) => p.icon !== known[i].icon);
    set((s) => {
      const projectIcons = { ...s.projectIcons };
      for (const p of iconChanged) delete projectIcons[p.id];
      return { projectIcons };
    });
    for (const p of iconChanged) void get().loadProjectIcon(p);
    for (const p of added) if (p.icon) void get().loadProjectIcon(p);
  },

  addProject: async (path) => {
    const project = await window.clubhouse.project.add(path);
    // A folder that's already a project comes back as that project (#3236): select it, don't list it twice.
    set((s) => (s.projects.some((p) => p.id === project.id) ? {} : { projects: [...s.projects, project] }));
    guarded(
      () => set({ activeProjectId: project.id }),
      () => get().activeProjectId === project.id,
      project.id !== loadedProjectId ? 'project' : 'any',
    );
    get().checkGit(project.id, project.path);
    if (project.icon) {
      get().loadProjectIcon(project);
    }
    return project;
  },

  removeProject: (id) => new Promise<void>((resolve, reject) => {
    const remove = async () => {
      await window.clubhouse.project.remove(id);
      set((s) => {
        const projects = s.projects.filter((p) => p.id !== id);
        const { [id]: _, ...gitStatus } = s.gitStatus;
        const { [id]: __, ...projectIcons } = s.projectIcons;
        const activeProjectId =
          s.activeProjectId === id
            ? projects[0]?.id ?? null
            : s.activeProjectId;
        return { projects, activeProjectId, gitStatus, projectIcons };
      });
      checkActiveGit(get);
      useBadgeStore.getState().clearProjectBadges(id);
      // If settings was scoped to the removed project, fall back to app-level
      // so re-entering settings doesn't land on an empty "Select a project" state.
      if (useUIStore.getState().settingsContext === id) {
        useUIStore.getState().setSettingsContext('app');
      }
    };
    // Closing the loaded project asks first, before anything is unregistered.
    // On Cancel the request is dropped and this never settles (#6130).
    guardProjectClose(id, () => { remove().then(resolve, reject); });
  }),

  pickAndAddProject: async () => {
    const dirPath = await window.clubhouse.project.pickDirectory();
    if (!dirPath) return null;
    return get().addProject(dirPath);
  },

  checkGit: async (projectId, dirPath) => {
    const hasGit = await window.clubhouse.project.checkGit(dirPath);
    set((s) => ({ gitStatus: { ...s.gitStatus, [projectId]: hasGit } }));
    return hasGit;
  },

  gitInit: async (projectId, dirPath) => {
    const ok = await window.clubhouse.project.gitInit(dirPath);
    if (ok) {
      set((s) => ({ gitStatus: { ...s.gitStatus, [projectId]: true } }));
    }
    return ok;
  },

  updateProject: async (id, updates) => {
    const projects = await window.clubhouse.project.update(id, updates);
    set({ projects });
    // If icon was removed (or emoji set which clears icon), clear from cache
    if (updates.icon === '' || updates.emoji) {
      set((s) => {
        const { [id]: _, ...projectIcons } = s.projectIcons;
        return { projectIcons };
      });
    }
  },

  pickProjectIcon: async (projectId) => {
    const filename = await window.clubhouse.project.pickIcon(projectId);
    if (!filename) return;
    // Reload projects to get updated icon field
    const projects = await window.clubhouse.project.list();
    set({ projects });
    // Load the new icon into cache
    const project = projects.find((p: Project) => p.id === projectId);
    if (project?.icon) {
      get().loadProjectIcon(project);
    }
  },

  pickProjectImage: async () => {
    return window.clubhouse.project.pickImage();
  },

  saveCroppedProjectIcon: async (projectId, dataUrl) => {
    const filename = await window.clubhouse.project.saveCroppedIcon(projectId, dataUrl);
    if (!filename) return;
    // Reload projects to get updated icon field
    const projects = await window.clubhouse.project.list();
    set({ projects });
    // Store the cropped data URL directly (no need to re-read)
    set((s) => ({
      projectIcons: { ...s.projectIcons, [projectId]: dataUrl },
    }));
  },

  reorderProjects: async (orderedIds) => {
    const projects = await window.clubhouse.project.reorder(orderedIds);
    set({ projects });
  },

  loadProjectIcon: async (project) => {
    if (!project.icon) return;
    const dataUrl = await window.clubhouse.project.readIcon(project.icon);
    if (dataUrl) {
      set((s) => ({
        projectIcons: { ...s.projectIcons, [project.id]: dataUrl },
      }));
    }
  },
}));

useProjectStore.subscribe((state) => {
  if (state.activeProjectId) loadedProjectId = state.activeProjectId;
});
