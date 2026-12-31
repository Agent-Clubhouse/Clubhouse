import * as fs from 'fs/promises';
import * as path from 'path';
import { isHtmlPreviewMetadataPath, type HtmlPreviewTarget } from '../../shared/html-preview';
import { htmlScopeHash, type HtmlPreviewScope } from './html-preview-permissions';
import { chatLinkPathCandidates, resolveChatFile } from './agent-runtime/chat-files';
import { agentRegistry } from './agent-registry';
import * as projectStore from './project-store';
import * as annexPeers from './annex-peers';
const remoteId = (value?: string): string[] | undefined =>
  value?.startsWith('remote||') && value.split('||').length === 3 ? value.split('||').slice(1) : undefined;
const contains = (root: string, file: string) =>
  file === root || file.startsWith(root.replace(/[\\/]+$/, '') + path.sep);
const label = (value: string) =>
  Array.from(value, (char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? ' ' : char))
    .join('')
    .slice(0, 160);

function isMetadataSelection(selected: string): boolean {
  for (const { candidate, cleaned } of chatLinkPathCandidates(selected)) {
    if (isHtmlPreviewMetadataPath(candidate) || isHtmlPreviewMetadataPath(cleaned) || isMetadataFileUrl(candidate)) return true;
  }
  return false;
}

/** A file URL can name metadata even when it has no native path on this host. */
function isMetadataFileUrl(candidate: string): boolean {
  if (!/^\s*file:/i.test(candidate)) return false;
  let pathname: string;
  try {
    pathname = new URL(candidate).pathname;
  } catch {
    // telemetry-exempt: the other candidate spellings are still checked.
    return false;
  }
  return isHtmlPreviewMetadataPath(pathname) || pathname.split('/').some(segment => {
    try {
      return isHtmlPreviewMetadataPath(decodeURIComponent(segment));
    } catch {
      // telemetry-exempt: a malformed escape here cannot hide metadata in another segment.
      return false;
    }
  });
}

/** Main-derived identities only; a remote path is never resolved on the receiving filesystem. */
export async function resolveHtmlPreviewScope(target: HtmlPreviewTarget): Promise<HtmlPreviewScope & {
  localFile?: string;
  projectMetadataDirectories?: string[];
}> {
  const fallback = { fileLabel: label(target.path.split(/[\\/]/).pop() || 'HTML file') };
  const remoteProject = remoteId(target.projectId),
    remoteAgent = remoteId(target.agentId);
  if (
    (target.projectId?.startsWith('remote||') && !remoteProject) ||
    (target.agentId?.startsWith('remote||') && !remoteAgent)
  )
    return fallback;
  if (remoteProject || remoteAgent) {
    const [machine, original] = (remoteProject || remoteAgent)!;
    const peer = annexPeers.getPeer(machine);
    if (!peer) return fallback;
    const { getSatellite } = await import('./annex-client');
    const satellite = getSatellite(machine),
      snapshot = satellite?.snapshot;
    if (!snapshot) return fallback;
    const projectId = remoteProject
      ? original
      : Object.entries(snapshot.agents).find(([, agents]) =>
          agents.some((agent) => agent && typeof agent === 'object' && 'id' in agent && agent.id === original),
        )?.[0];
    const project = snapshot.projects.find(
      (project): project is { id: string; path: string; name: string } =>
        !!project &&
        typeof project === 'object' &&
        'id' in project &&
        project.id === projectId &&
        'path' in project &&
        typeof project.path === 'string' &&
        'name' in project &&
        typeof project.name === 'string',
    );
    if (!project) return fallback;
    const dialect = /^[A-Za-z]:[\\/]/.test(project.path) ? path.win32 : path.posix;
    const root = dialect.normalize(project.path),
      file = dialect.resolve(root, target.path);
    const hostKey = htmlScopeHash(['remote-host', machine, JSON.stringify(annexPeers.trustOf(peer))]);
    const belongs = file === root || file.startsWith(root.replace(/[\\/]+$/, '') + dialect.sep);
    const projectKey = belongs ? htmlScopeHash([hostKey, project.id, root]) : undefined;
    return {
      ...fallback,
      fileKey: htmlScopeHash([hostKey, projectKey || 'external', file]),
      projectKey,
      projectLabel: label(`${satellite?.alias || 'Paired computer'} / ${project.name}`),
    };
  }
  try {
    const metadataSelection = [target.path, target.selectedPath, target.root].some(
      selected => selected !== undefined && isMetadataSelection(selected),
    );
    const candidate =
      path.isAbsolute(target.path) || /^file:/i.test(target.path) || /^~[\\/]/.test(target.path)
        ? target.path
        : target.root
          ? path.resolve(target.root, target.path)
          : target.path;
    const real = await resolveChatFile(target.agentId || '', candidate);
    if (!(await fs.stat(real)).isFile()) return fallback;
    const projects = await projectStore.list();
    let admitted: (typeof projects)[number] | undefined;
    for (const project of projects) {
      const root = await fs.realpath(project.path).catch((): undefined => undefined);
      if (root && contains(root, real)) {
        admitted = project;
        break;
      }
      for (const registration of agentRegistry.getAllRegistrations().values()) {
        if (registration.projectPath !== project.path || !registration.cwd) continue;
        const checkout = await fs.realpath(registration.cwd).catch((): undefined => undefined);
        if (checkout && contains(checkout, real)) {
          admitted = project;
          break;
        }
      }
      if (admitted) break;
    }
    const projectKey = admitted
      ? htmlScopeHash(['local-project', admitted.id, await fs.realpath(admitted.path)])
      : undefined;
    const localRoot = target.agentId === undefined && target.root
      ? await resolveChatFile('', target.root).catch((): undefined => undefined)
      : undefined;
    return {
      fileLabel: label(path.basename(real)),
      fileKey: htmlScopeHash(['local-file', projectKey || 'external', real]),
      projectKey,
      projectLabel: admitted ? label(admitted.displayName || admitted.name) : undefined,
      ...(target.agentId === undefined && !metadataSelection && !isHtmlPreviewMetadataPath(real)
        && (!target.root || localRoot && localRoot !== real && contains(localRoot, real)) && {
        localFile: real,
        // A registered project's metadata or plugin storage can resolve outside the project.
        projectMetadataDirectories: projects.flatMap(project => {
          const metadata = path.join(project.path, '.clubhouse');
          return [
            metadata,
            path.join(metadata, 'plugin-data'),
            path.join(metadata, 'plugin-data-local'),
            path.join(project.path, '.clubhouse-dev'),
          ];
        }),
      }),
    };
  } catch {
    // telemetry-exempt: inability to bind an identity only disables optional remembering, never grants another scope.
    return fallback;
  }
}
