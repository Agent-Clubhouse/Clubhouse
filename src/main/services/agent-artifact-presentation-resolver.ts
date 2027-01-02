/**
 * Authorizes agent-issued artifacts pane commands (`artifact_show` and
 * `pane_open({ surface: 'artifacts', ... })`) against sealed artifact state and
 * Dispatcher visibility before recording or retaining presentations.
 */
import type { AgentArtifactPresentation } from '../../shared/agent-artifact-types';
import type { PaneOpen, PaneState } from '../../shared/agent-panel-mcp';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { agentArtifactManager } from './agent-artifact/manager';
import {
  beginPresentationResolution,
  closeArtifactPresentation,
  closeArtifactPresentationIfMatch,
  listArtifactPresentationsOwnedBy,
  listSharedDispatcherArtifactPresentations,
  recordArtifactPresentation,
  registerArtifactPresentationResolver,
} from './agent-artifact-presentations';
import { agentRegistry } from './agent-registry';
import { isTrackedDispatcherChat } from './clubhouse-mcp/dispatcher-gate';
import { isDispatcherEnabled } from './dispatcher/dispatcher-settings';

function resolveRequestedArtifact(request: PaneOpen, state: PaneState): { artifactId: string; version?: number } | null {
  if (request.artifactId) {
    return { artifactId: request.artifactId, version: request.version };
  }
  const artifactsTabs = state.innerTabs.artifacts;
  const activeTabId = artifactsTabs?.activeTab ?? undefined;
  const activeTab = activeTabId ? artifactsTabs?.tabs.find(tab => tab.id === activeTabId) : undefined;
  const artifactId = activeTab?.artifactId ?? (activeTabId && activeTabId !== 'artifacts' ? activeTabId : undefined);
  if (!artifactId) return null;
  return { artifactId, version: request.version ?? activeTab?.version };
}

/**
 * Resolves an agent-issued `surface: 'artifacts'` pane command fail-closed and
 * records a presentation only when the artifact is sealed and authorized for `agentId`.
 */
export function presentArtifactFromPaneCommand(agentId: string, request: PaneOpen, state: PaneState): void {
  if (request.surface !== 'artifacts') return;
  const target = resolveRequestedArtifact(request, state);
  if (!target) return;
  const manager = agentArtifactManager('existing');
  if (!manager) return;
  const matches = manager.published(target.artifactId);
  if (matches.length !== 1) return;
  const [published] = matches;
  if (target.version !== undefined && !published.summary.versions.includes(target.version)) return;

  if (published.identity.agentId === agentId) {
    if (isTrackedDispatcherChat(agentId) && !isDispatcherEnabled()) return;
    recordArtifactPresentation({
      agentId,
      projectId: published.identity.projectId,
      artifactId: published.identity.artifactId,
      ownerAgentId: agentId,
      ownerProjectId: published.identity.projectId,
      version: target.version ?? published.summary.latestVersion ?? null,
      title: request.title ?? published.summary.title,
    });
    return;
  }

  // Non-Dispatcher agents may never present another agent's artifact.
  if (!isTrackedDispatcherChat(agentId) || !isDispatcherEnabled()) return;

  const registration = agentRegistry.get(agentId);
  const nonce = registration?.nonce;
  const resolution = beginPresentationResolution(agentId, target.artifactId);
  void import('./agent-artifact/dispatcher-visibility')
    .then(({ findDispatcherArtifact }) => findDispatcherArtifact(manager, agentId, target.artifactId, target.version))
    .then(found => {
      if (!found || !resolution.isCurrent()) return;
      const liveRegistration = agentRegistry.get(agentId);
      if (!liveRegistration || liveRegistration !== registration || liveRegistration.nonce !== nonce) return;
      if (!isTrackedDispatcherChat(agentId) || !isDispatcherEnabled()) return;
      const latest = manager.published(found.artifactId);
      if (latest.length !== 1 || latest[0].identity.agentId !== found.ownerAgentId) return;
      recordArtifactPresentation({
        agentId,
        projectId: DISPATCHER_PROJECT_ID,
        artifactId: found.artifactId,
        ownerAgentId: found.ownerAgentId,
        ownerProjectId: latest[0].identity.projectId,
        version: found.version ?? latest[0].summary.latestVersion ?? null,
        title: found.title,
      });
    })
    .catch(() => {
      // telemetry-exempt: fail-closed Dispatcher artifact lookup must not fail pane commands or log private paths.
    })
    .finally(() => {
      resolution.finish();
    });
}

const inFlightRevalidations = new Set<string>();

function revalidateSharedPresentation(entry: AgentArtifactPresentation): void {
  if (entry.projectId !== DISPATCHER_PROJECT_ID || !isTrackedDispatcherChat(entry.agentId) || !isDispatcherEnabled()) {
    closeArtifactPresentationIfMatch(entry.agentId, entry.presentationId);
    return;
  }
  const manager = agentArtifactManager('existing');
  const matches = manager?.published(entry.artifactId) ?? [];
  if (!manager || matches.length !== 1 || matches[0].identity.agentId !== entry.ownerAgentId) {
    closeArtifactPresentationIfMatch(entry.agentId, entry.presentationId);
    return;
  }
  if (inFlightRevalidations.has(entry.presentationId)) return;
  inFlightRevalidations.add(entry.presentationId);
  void import('./agent-artifact/dispatcher-visibility')
    .then(({ findDispatcherArtifact }) => findDispatcherArtifact(manager, entry.agentId, entry.artifactId, entry.version ?? undefined))
    .then(found => {
      if (!found || found.ownerAgentId !== entry.ownerAgentId || !isDispatcherEnabled()) {
        closeArtifactPresentationIfMatch(entry.agentId, entry.presentationId);
      }
    })
    .catch(() => {
      // telemetry-exempt: fail closed by closing the presentation if visibility cannot be confirmed.
      closeArtifactPresentationIfMatch(entry.agentId, entry.presentationId);
    })
    .finally(() => {
      inFlightRevalidations.delete(entry.presentationId);
    });
}

/** Revalidates any remaining shared presentations owned by `agentId`. */
export function revalidateOwnedArtifactPresentations(agentId: string): void {
  for (const owned of listArtifactPresentationsOwnedBy(agentId)) {
    revalidateSharedPresentation(owned);
  }
}

/**
 * Clears any presentation issued by `agentId`, and revalidates any remaining
 * shared presentation owned by `agentId` (closing it if no longer authorized/visible).
 */
export function handleAgentAuthChangeForPresentations(agentId: string): void {
  closeArtifactPresentation(agentId);
  revalidateOwnedArtifactPresentations(agentId);
}

/** Revalidates active Dispatcher presentations of connected agents' shared artifacts. */
export function revalidateDispatcherArtifactPresentations(): void {
  for (const shared of listSharedDispatcherArtifactPresentations()) {
    revalidateSharedPresentation(shared);
  }
}

registerArtifactPresentationResolver({
  presentFromPane: presentArtifactFromPaneCommand,
  revalidateOwned: revalidateOwnedArtifactPresentations,
  revalidateDispatcher: revalidateDispatcherArtifactPresentations,
});
