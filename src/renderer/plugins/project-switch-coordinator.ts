/**
 * Bookkeeping for moving project-scoped plugins from one project to another.
 *
 * Loading a target's plugin config can be superseded by a newer target; the
 * switch itself cannot, so switches run one at a time and each one is told
 * which project's plugins are really running.
 */
export interface ProjectPluginSwitch {
  projectId: string;
  projectPath: string;
  /** Resolves once the plugin system can take project-scoped plugins. */
  ready: Promise<void>;
  /** Load the target's plugin config. Must write nothing once `isSuperseded()` is true. */
  prepare: (isSuperseded: () => boolean) => Promise<void>;
  /** Deactivate `prevId`'s plugins, then activate `nextId`'s. */
  switchPlugins: (prevId: string | null, nextId: string, nextPath: string) => Promise<void>;
}

export interface ProjectPluginSwitchCoordinator {
  /**
   * Ask for `target`'s plugins to become the active ones, or pass null when
   * there is nothing to switch to (no project open, or one not yet listed).
   * Null leaves the running plugins in place for the next switch to remove.
   * Repeating the latest request does nothing. Rejects only if this request
   * fails while it is still the latest.
   */
  request: (target: ProjectPluginSwitch | null) => Promise<void>;
  /** The project whose switch last completed. */
  activeProjectId: () => string | null;
}

export function createProjectPluginSwitchCoordinator(): ProjectPluginSwitchCoordinator {
  let activeId: string | null = null;
  // Projects whose switch failed part way: some of their plugins may be running.
  const unsettled = new Set<string>();
  let latestKey: string | null = null;
  let generation = 0;
  let queue: Promise<void> = Promise.resolve();

  async function run(target: ProjectPluginSwitch, isSuperseded: () => boolean): Promise<void> {
    await target.ready;
    if (isSuperseded()) return;
    await target.prepare(isSuperseded);
    if (isSuperseded()) return;

    const turn = queue.then(async () => {
      if (isSuperseded()) return;
      const { projectId, projectPath } = target;
      const previous = new Set(unsettled);
      if (activeId) previous.add(activeId);
      previous.delete(projectId);
      try {
        if (previous.size === 0) await target.switchPlugins(null, projectId, projectPath);
        for (const prevId of previous) await target.switchPlugins(prevId, projectId, projectPath);
      } catch (err) {
        unsettled.add(projectId);
        throw err;
      }
      unsettled.clear();
      activeId = projectId;
    });
    queue = turn.catch(() => { /* reported to this turn's caller */ });
    await turn;
  }

  return {
    async request(target) {
      const key = target ? JSON.stringify([target.projectId, target.projectPath]) : null;
      if (key === latestKey) return;
      latestKey = key;
      const mine = ++generation;
      if (!target) return;
      const isSuperseded = () => mine !== generation;
      try {
        await run(target, isSuperseded);
      } catch (err) {
        if (!isSuperseded()) throw err;
      }
    },
    activeProjectId: () => activeId,
  };
}
