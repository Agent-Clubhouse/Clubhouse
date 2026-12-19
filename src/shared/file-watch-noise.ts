/**
 * Folders whose contents churn during installs, git operations, builds and
 * test runs. The recursive file watchers drop events from inside them (#1696).
 * The file tree and search skip most of the same folders, but still list
 * `coverage`, so it is not shared with them.
 */
export const WATCH_NOISE_DIRS: readonly string[] = [
  'node_modules', '.git', '.webpack', 'dist', '.next', '__pycache__', 'coverage',
];

/** Characters that make a path unsafe to use as a literal watch glob. */
const GLOB_SPECIAL = /[*?{}[\]()\\]/;

/**
 * Whether a project-relative file path lies inside a folder the watchers drop
 * (any directory segment, not the file's own name).
 */
export function isInsideWatchNoiseDir(relativePath: string): boolean {
  const segments = relativePath.replace(/\\/g, '/').split('/');
  return segments.slice(0, -1).some((segment) => WATCH_NOISE_DIRS.includes(segment));
}

/**
 * Whether a file inside a dropped folder can be watched by naming it exactly.
 * A path with glob syntax in it would be read as a pattern, so it is skipped.
 */
export function canWatchExactly(relativePath: string): boolean {
  return !!relativePath && !relativePath.startsWith('/') && !/^[A-Za-z]:/.test(relativePath) && !/^~(?:[\\/]|$)/.test(relativePath)
    && !GLOB_SPECIAL.test(relativePath)
    && !relativePath.split('/').some((segment) => segment === '' || segment === '..');
}
