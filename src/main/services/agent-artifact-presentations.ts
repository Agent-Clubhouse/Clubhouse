/**
 * Tracks active agent-issued artifact presentations so Annex snapshots and live
 * events can notify paired phones when an agent presents an artifact in its panel.
 *
 * Leaf module: never loads Electron or the artifact engine, so Annex modules can
 * import it without pulling in artifact storage.
 */
import { randomUUID } from 'crypto';
import type { AgentArtifactPresentation, AgentArtifactPresentationEvent } from '../../shared/agent-artifact-types';
import { artifactPanelTitle, type PaneOpen, type PaneState } from '../../shared/agent-panel-mcp';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { sanitizeEmbeddedPaths } from './annex-config-format';

export interface RecordArtifactPresentationInput {
  agentId: string;
  projectId: string;
  artifactId: string;
  ownerAgentId: string;
  ownerProjectId: string;
  version: number | null;
  title?: string;
  presentationId?: string;
  presentedAt?: number;
}

const active = new Map<string, AgentArtifactPresentation>();
const inFlightResolutions = new Map<string, { token: number; artifactId?: string }>();
let nextResolutionToken = 0;
const listeners = new Set<(event: AgentArtifactPresentationEvent) => void>();

export interface ArtifactPresentationResolverHooks {
  presentFromPane(agentId: string, request: PaneOpen, state: PaneState): void;
  revalidateOwned(agentId: string): void;
  revalidateDispatcher(): void;
}

let resolverHooks: ArtifactPresentationResolverHooks | null = null;

/** Registers the main-process artifact presentation resolver without pulling it into leaf imports. */
export function registerArtifactPresentationResolver(hooks: ArtifactPresentationResolverHooks): void {
  resolverHooks = hooks;
}

/** Handles an agent-issued `surface: 'artifacts'` pane command, loading the resolver lazily if needed. */
export function notifyPaneArtifactCommand(agentId: string, request: PaneOpen, state: PaneState): void {
  if (request.surface !== 'artifacts') return;
  if (resolverHooks) {
    resolverHooks.presentFromPane(agentId, request, state);
    return;
  }
  const targetArtifactId = request.artifactId ?? state.innerTabs.artifacts?.activeTab ?? undefined;
  const resolution = beginPresentationResolution(agentId, targetArtifactId);
  void import('./agent-artifact-presentation-resolver')
    .then(mod => {
      if (resolution.isCurrent()) mod.presentArtifactFromPaneCommand(agentId, request, state);
    })
    .catch(() => {
      // telemetry-exempt: fail closed if the artifact presentation resolver is unavailable.
    })
    .finally(() => {
      resolution.finish();
    });
}

/** Clears presentations for `agentId` and revalidates any remaining presentations owned by `agentId`. */
export function notifyAgentAuthChangeForPresentations(agentId: string): void {
  closeArtifactPresentation(agentId);
  if (listArtifactPresentationsOwnedBy(agentId).length === 0) return;
  if (resolverHooks) {
    resolverHooks.revalidateOwned(agentId);
    return;
  }
  void import('./agent-artifact-presentation-resolver')
    .then(mod => mod.revalidateOwnedArtifactPresentations(agentId))
    .catch(() => {
      // telemetry-exempt: fail closed on resolver load failure by closing remaining owned presentations.
      for (const owned of listArtifactPresentationsOwnedBy(agentId)) {
        closeArtifactPresentationIfMatch(owned.agentId, owned.presentationId);
      }
    });
}

/** Revalidates active shared Dispatcher presentations without statically loading the resolver. */
export function notifyDispatcherPresentationRevalidation(): void {
  if (listSharedDispatcherArtifactPresentations().length === 0) return;
  if (resolverHooks) {
    resolverHooks.revalidateDispatcher();
    return;
  }
  void import('./agent-artifact-presentation-resolver')
    .then(mod => mod.revalidateDispatcherArtifactPresentations())
    .catch(() => {
      // telemetry-exempt: fail closed on resolver load failure by closing shared presentations.
      for (const shared of listSharedDispatcherArtifactPresentations()) {
        closeArtifactPresentationIfMatch(shared.agentId, shared.presentationId);
      }
    });
}

function invalidateResolution(agentId: string): void {
  inFlightResolutions.delete(agentId);
}

function invalidateResolutionsForArtifact(artifactId: string): void {
  for (const [agentId, entry] of inFlightResolutions) {
    if (entry.artifactId === artifactId) inFlightResolutions.delete(agentId);
  }
}

function emit(event: AgentArtifactPresentationEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // telemetry-exempt: listener failures must not disrupt presentation state or leak private titles.
    }
  }
}

export interface PresentationResolutionHandle {
  isCurrent(): boolean;
  finish(): void;
}

/**
 * Starts a bounded async resolution window for `agentId` (optionally scoped to `artifactId`).
 * Stays current only until superseded by another presentation, close, dismiss, auth change,
 * or artifact delete/clear, and frees its entry on `finish()`.
 */
export function beginPresentationResolution(agentId: string, artifactId?: string): PresentationResolutionHandle {
  const token = ++nextResolutionToken;
  inFlightResolutions.set(agentId, { token, artifactId });
  return {
    isCurrent: () => inFlightResolutions.get(agentId)?.token === token,
    finish: () => {
      if (inFlightResolutions.get(agentId)?.token === token) inFlightResolutions.delete(agentId);
    },
  };
}

/** Records (or replaces) the active artifact presentation for `input.agentId`. */
export function recordArtifactPresentation(input: RecordArtifactPresentationInput): AgentArtifactPresentation {
  invalidateResolution(input.agentId);
  const presentation: AgentArtifactPresentation = {
    agentId: input.agentId,
    projectId: input.projectId,
    presentationId: input.presentationId ?? randomUUID(),
    artifactId: input.artifactId,
    ownerAgentId: input.ownerAgentId,
    ownerProjectId: input.ownerProjectId,
    version: input.version ?? null,
    title: artifactPanelTitle(sanitizeEmbeddedPaths(input.title ?? '')),
    presentedAt: input.presentedAt ?? Date.now(),
  };
  active.set(presentation.agentId, presentation);
  emit({ action: 'presented', ...presentation });
  return { ...presentation };
}

/** Closes the active presentation for `agentId`, if any, and emits `'closed'`. */
export function closeArtifactPresentation(agentId: string): boolean {
  invalidateResolution(agentId);
  const existing = active.get(agentId);
  if (!existing) return false;
  active.delete(agentId);
  emit({
    action: 'closed',
    agentId: existing.agentId,
    projectId: existing.projectId,
    presentationId: existing.presentationId,
  });
  return true;
}

/** Closes `agentId`'s active presentation only if it still has `presentationId`. */
export function closeArtifactPresentationIfMatch(agentId: string, presentationId: string): boolean {
  const existing = active.get(agentId);
  if (!existing || existing.presentationId !== presentationId) return false;
  invalidateResolution(agentId);
  active.delete(agentId);
  emit({
    action: 'closed',
    agentId: existing.agentId,
    projectId: existing.projectId,
    presentationId: existing.presentationId,
  });
  return true;
}

/** Closes every active presentation referencing `artifactId` and cancels in-flight lookups for it. */
export function closeArtifactPresentationsForArtifact(artifactId: string): number {
  invalidateResolutionsForArtifact(artifactId);
  const matching = [...active.values()].filter(entry => entry.artifactId === artifactId);
  for (const entry of matching) {
    invalidateResolution(entry.agentId);
    active.delete(entry.agentId);
    emit({
      action: 'closed',
      agentId: entry.agentId,
      projectId: entry.projectId,
      presentationId: entry.presentationId,
    });
  }
  return matching.length;
}

/** Closes every active presentation issued by the Dispatcher (including cancelling in-flight lookups). */
export function closeArtifactPresentationsForDispatcher(dispatcherAgentId?: string | null): number {
  if (dispatcherAgentId) invalidateResolution(dispatcherAgentId);
  const matching = [...active.values()].filter(
    entry => entry.projectId === DISPATCHER_PROJECT_ID || (!!dispatcherAgentId && entry.agentId === dispatcherAgentId),
  );
  for (const entry of matching) {
    invalidateResolution(entry.agentId);
    active.delete(entry.agentId);
    emit({
      action: 'closed',
      agentId: entry.agentId,
      projectId: entry.projectId,
      presentationId: entry.presentationId,
    });
  }
  return matching.length;
}

/**
 * Dismisses `agentId`'s active presentation when `presentationId` matches, emitting `'dismissed'`.
 * Returns `false` idempotently when already dismissed or when a newer presentation is active.
 */
export function dismissArtifactPresentation(agentId: string, presentationId: string): boolean {
  const existing = active.get(agentId);
  if (!existing || existing.presentationId !== presentationId) return false;
  invalidateResolution(agentId);
  active.delete(agentId);
  emit({
    action: 'dismissed',
    agentId: existing.agentId,
    projectId: existing.projectId,
    presentationId: existing.presentationId,
  });
  return true;
}

export function getArtifactPresentation(agentId: string): AgentArtifactPresentation | undefined {
  const existing = active.get(agentId);
  return existing ? { ...existing } : undefined;
}

export function listArtifactPresentations(): AgentArtifactPresentation[] {
  return [...active.values()]
    .sort((a, b) => b.presentedAt - a.presentedAt || (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0))
    .map(entry => ({ ...entry }));
}

export function listArtifactPresentationsOwnedBy(ownerAgentId: string): AgentArtifactPresentation[] {
  return [...active.values()]
    .filter(entry => entry.ownerAgentId === ownerAgentId)
    .map(entry => ({ ...entry }));
}

export function listSharedDispatcherArtifactPresentations(): AgentArtifactPresentation[] {
  return [...active.values()]
    .filter(entry => entry.projectId === DISPATCHER_PROJECT_ID && entry.ownerAgentId !== entry.agentId)
    .map(entry => ({ ...entry }));
}

export function onArtifactPresentationChange(listener: (event: AgentArtifactPresentationEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function inFlightPresentationResolutionCountForTesting(): number {
  return inFlightResolutions.size;
}

export function resetArtifactPresentationsForTesting(options?: { keepListeners?: boolean }): void {
  active.clear();
  inFlightResolutions.clear();
  if (!options?.keepListeners) listeners.clear();
}
