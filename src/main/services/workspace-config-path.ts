import { lstatSync, realpathSync } from 'node:fs';
import * as path from 'node:path';

export const MCP_CONFIG_MAX_BYTES = 256 * 1024;

/** Copilot receives the Clubhouse bridge and selected MCPs in its launch config. */
export function isCopilotWorkspaceMcpPath(file: string): boolean {
  return /(?:^|[\\/])\.github[\\/]mcp\.json$/i.test(file);
}

export class UnsafeWorkspaceConfigError extends Error {
  constructor() {
    super('Clubhouse could not safely prepare a workspace config. Check for symbolic links and inaccessible paths in the workspace config directories.');
  }
}

/** Check existing path components before a config write or snapshot. */
export function assertWorkspaceConfigPath(workspace: string, file: string): void {
  const relative = path.relative(workspace, file);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new UnsafeWorkspaceConfigError();
  let current = workspace;
  try {
    if (!lstatSync(workspace).isDirectory()) throw new UnsafeWorkspaceConfigError();
    const root = realpathSync(workspace);
    const segments = relative.split(path.sep);
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !(index === segments.length - 1 ? stat.isFile() : stat.isDirectory())) throw new UnsafeWorkspaceConfigError();
      if (path.relative(path.join(root, ...segments.slice(0, index + 1)), realpathSync(current))) throw new UnsafeWorkspaceConfigError();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    if (err instanceof UnsafeWorkspaceConfigError) throw err;
    throw new UnsafeWorkspaceConfigError();
  }
}
