import type { HumanGroupRolesView } from '../../../../shared/human-group-roles';
/**
 * Unified hook that abstracts local vs remote data access for group project widgets.
 * When the widget renders on a satellite canvas (remote), data comes from the remote
 * project store and mutations go through the annex client proxy. When local, the standard
 * IPC bridge and Zustand stores are used.
 */
import { useMemo, useCallback } from 'react';
import type { GroupProject } from '../../../../shared/group-project-types';
import type { TopicDigest, BulletinMessage, DigestSince } from '../../../../shared/group-project-types';
import type { AnnexAPI } from '../../../../shared/plugin-types';
import { useGroupProjectStore } from '../../../stores/groupProjectStore';
import { useMcpBindingStore } from '../../../stores/mcpBindingStore';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import type { GroupBoardAdmission, GroupBoardReceipt, LocalGroupBoardView } from '../../../../shared/remote-group-board';

/**
 * #3999: a board held by a paired computer. The host previews exactly what a trim or clear would
 * remove; only a person's confirmation submits it, once; a lost reply is checked again by GET only.
 */
export interface RemoteBoardRetention {
  read: () => Promise<LocalGroupBoardView>;
  review: (view: LocalGroupBoardView, change: { action: 'clear' } | { action: 'retention'; maxPerTopic: number; maxTotal: number }) => Promise<GroupBoardAdmission>;
  submit: (admission: GroupBoardAdmission) => Promise<GroupBoardReceipt>;
  outcome: (operation: string) => Promise<GroupBoardReceipt>;
}

export interface GroupProjectMember {
  agentId: string;
  agentName: string;
  status: string;
}

export interface GroupProjectContextValue {
  isRemote: boolean;
  satelliteId: string | null;

  /** The resolved group project (may be null while loading). */
  project: GroupProject | null;

  /** Connected / sleeping members. */
  members: GroupProjectMember[];

  /** Whether underlying data has loaded at least once. */
  loaded: boolean;

  /** Trigger initial load (local only — remote data comes from snapshot). */
  loadProjects: () => Promise<void>;

  /** Update project fields. `defaultToolsOn` (local only): the default tools switched on. */
  update: (groupProjectId: string, fields: { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown>; defaultToolsOn?: string[] }) => Promise<void>;

  /** Lead and admin holders and the group project's own grants (#3360): local IPC, or the satellite that hosts it. */
  getRoles: (groupProjectId: string) => Promise<HumanGroupRolesView>;

  /** Give an agent lead or admin on the group project, where it lives. */
  setRole: (groupProjectId: string, agentId: string, role: 'lead' | 'admin', mode: 'allow' | 'ask' | 'off', revision: string) => Promise<HumanGroupRolesView>;

  /** Fetch bulletin digest. */
  fetchDigest: (groupProjectId: string, since?: DigestSince) => Promise<TopicDigest[]>;

  /** Fetch messages for a specific topic. */
  fetchTopicMessages: (groupProjectId: string, topic: string, since?: string, limit?: number) => Promise<BulletinMessage[]>;

  /** Fetch all messages across topics. */
  fetchAllMessages: (groupProjectId: string, since?: string, limit?: number) => Promise<BulletinMessage[]>;

  /** Post a bulletin message. */
  postBulletinMessage: (groupProjectId: string, topic: string, body: string) => Promise<void>;

  /** Inject a message into an agent's PTY (works both local and remote, with chunked paste). */
  injectMessage: (agentId: string, message: string) => Promise<void>;

  /** Delete a single message by ID. */
  deleteMessage: (groupProjectId: string, topic: string, messageId: string) => Promise<boolean>;

  /** Delete an entire topic. */
  deleteTopic: (groupProjectId: string, topic: string) => Promise<boolean>;

  /** Set topic protection (never expire). */
  setTopicProtection: (groupProjectId: string, topic: string, isProtected: boolean) => Promise<boolean>;

  /** Clear ALL messages from the board (preserves project config). */
  clearAllMessages: (groupProjectId: string) => Promise<{ removed: number }>;

  /** Estimate how many messages would be removed by new retention limits. */
  estimateTrim: (groupProjectId: string, maxPerTopic: number, maxTotal: number) => Promise<{ wouldRemove: number }>;

  /** On a paired computer's board: its reviewed trim and clear. Null for a board on this computer. */
  remoteBoard: RemoteBoardRetention | null;
}

/** Deduplicate members by agentId. */
function dedupeMembers(members: GroupProjectMember[]): GroupProjectMember[] {
  const seen = new Set<string>();
  return members.filter((m) => {
    if (seen.has(m.agentId)) return false;
    seen.add(m.agentId);
    return true;
  });
}

/**
 * Strip the `remote||satelliteId||` prefix from a group project ID. Canvas
 * metadata stores remote IDs in the namespaced form for resolution against the
 * controller's stores, but the satellite's REST API only knows the bare ID.
 * Always call this before sending a gpId across an annex client request.
 */
function stripRemotePrefix(gpId: string): string {
  return gpId.startsWith('remote||') ? gpId.split('||').pop()! : gpId;
}

/**
 * Provides a unified API for accessing group project data regardless of
 * whether the widget is rendering in a local or remote (satellite) context.
 */
export function useGroupProjectContext(
  groupProjectId: string | undefined,
  isRemote: boolean,
  satelliteId: string | null,
  /** The satellite proxy a remote card talks through; the group workspace is always local and passes null. */
  annex: AnnexAPI | null,
): GroupProjectContextValue {
  // --- Local store selectors ---
  const localProjects = useGroupProjectStore((s) => s.projects);
  const localLoaded = useGroupProjectStore((s) => s.loaded);
  const localLoadProjects = useGroupProjectStore((s) => s.loadProjects);
  const localUpdate = useGroupProjectStore((s) => s.update);
  const localBindings = useMcpBindingStore((s) => s.bindings);

  // --- Remote store selectors ---
  const remoteGroupProjects = useRemoteProjectStore((s) => s.remoteGroupProjects);
  const remoteMembers = useRemoteProjectStore((s) => s.remoteGroupProjectMembers);

  // --- Resolve project ---
  const project = useMemo<GroupProject | null>(() => {
    if (!groupProjectId) return null;
    if (isRemote && satelliteId) {
      const satProjects = remoteGroupProjects[satelliteId] as GroupProject[] | undefined;
      // The groupProjectId may be namespaced (remote||satId||originalId) from canvas metadata.
      // Strip the prefix to compare against the satellite's original IDs.
      const bareId = groupProjectId.startsWith('remote||')
        ? groupProjectId.split('||').pop()!
        : groupProjectId;
      return satProjects?.find((p) => p.id === bareId || p.id === groupProjectId) ?? null;
    }
    return localProjects.find((p) => p.id === groupProjectId) ?? null;
  }, [groupProjectId, isRemote, satelliteId, remoteGroupProjects, localProjects]);

  // --- Resolve members ---
  const members = useMemo<GroupProjectMember[]>(() => {
    if (!groupProjectId) return [];
    if (isRemote && satelliteId) {
      // Strip namespace prefix if present (same as project resolution above)
      const bareId = groupProjectId.startsWith('remote||')
        ? groupProjectId.split('||').pop()!
        : groupProjectId;
      const key = `${satelliteId}::${bareId}`;
      return dedupeMembers(remoteMembers[key] || []);
    }
    return dedupeMembers(
      localBindings
        .filter((b) => b.targetKind === 'group-project' && b.targetId === groupProjectId)
        .map((b) => ({ agentId: b.agentId, agentName: b.agentName || b.agentId, status: 'connected' })),
    );
  }, [groupProjectId, isRemote, satelliteId, remoteMembers, localBindings]);

  const loaded = isRemote ? true : localLoaded;

  const loadProjects = useCallback(async () => {
    if (!isRemote) await localLoadProjects();
  }, [isRemote, localLoadProjects]);

  // --- Roles (#3360): kept by the machine that holds the group project ---
  const getRoles = useCallback(async (gpId: string): Promise<HumanGroupRolesView> => (
    isRemote && satelliteId
      ? window.clubhouse.annexClient.gpGetRoles(satelliteId, stripRemotePrefix(gpId))
      : window.clubhouse.groupProject.getRoles(gpId)
  ), [isRemote, satelliteId]);
  const setRole = useCallback(async (gpId: string, agentId: string, role: 'lead' | 'admin', mode: 'allow' | 'ask' | 'off', revision: string): Promise<HumanGroupRolesView> => (
    isRemote && satelliteId
      ? window.clubhouse.annexClient.gpSetRole(satelliteId, stripRemotePrefix(gpId), agentId, role, mode, revision)
      : window.clubhouse.groupProject.setRole(gpId, agentId, role, mode, revision)
  ), [isRemote, satelliteId]);

  // --- Mutations ---
  const update = useCallback(async (gpId: string, fields: { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown>; defaultToolsOn?: string[] }) => {
    if (isRemote && satelliteId && annex) {
      const bareId = stripRemotePrefix(gpId);
      const saved = await annex.gpUpdate(satelliteId, bareId, fields) as { metadata?: Record<string, unknown> } | undefined;
      // Optimistically update local remote GP state so the UI reflects the change
      // immediately rather than waiting for the next snapshot sync.
      const satProjects = useRemoteProjectStore.getState().remoteGroupProjects[satelliteId] as GroupProject[] | undefined;
      const existing = satProjects?.find((p) => p.id === bareId || p.id === gpId);
      if (existing) {
        const merged = {
          ...existing,
          ...(fields.name !== undefined ? { name: fields.name } : {}),
          ...(fields.description !== undefined ? { description: fields.description } : {}),
          ...(fields.instructions !== undefined ? { instructions: fields.instructions } : {}),
          // What the other computer saved, when it says: it may keep off more than was sent.
          ...(fields.metadata ? { metadata: saved?.metadata ?? { ...((existing as any).metadata || {}), ...fields.metadata } } : {}),
        };
        useRemoteProjectStore.getState().updateRemoteGroupProject(satelliteId, 'updated', merged);
      }
    } else {
      await localUpdate(gpId, fields as any);
    }
  }, [isRemote, satelliteId, localUpdate, annex]);

  // --- Bulletin reads ---
  const fetchDigest = useCallback(async (gpId: string, since?: DigestSince): Promise<TopicDigest[]> => {
    if (isRemote && satelliteId && annex) {
      // Carries the per-channel map too; a satellite that predates it ignores
      // the param and answers with no cutoff rather than erroring.
      return await annex.gpBulletinDigest(satelliteId, stripRemotePrefix(gpId), since) as TopicDigest[];
    }
    return await window.clubhouse.groupProject.getBulletinDigest(gpId, since) as TopicDigest[];
  }, [isRemote, satelliteId, annex]);

  const fetchTopicMessages = useCallback(async (gpId: string, topic: string, since?: string, limit?: number): Promise<BulletinMessage[]> => {
    if (isRemote && satelliteId && annex) {
      return await annex.gpBulletinTopic(satelliteId, stripRemotePrefix(gpId), topic, since, limit) as BulletinMessage[];
    }
    return await window.clubhouse.groupProject.getTopicMessages(gpId, topic, since, limit) as BulletinMessage[];
  }, [isRemote, satelliteId, annex]);

  const fetchAllMessages = useCallback(async (gpId: string, since?: string, limit?: number): Promise<BulletinMessage[]> => {
    if (isRemote && satelliteId && annex) {
      return await annex.gpBulletinAll(satelliteId, stripRemotePrefix(gpId), since, limit) as BulletinMessage[];
    }
    return await window.clubhouse.groupProject.getAllMessages(gpId, since, limit) as BulletinMessage[];
  }, [isRemote, satelliteId, annex]);

  const postBulletinMessage = useCallback(async (gpId: string, topic: string, body: string): Promise<void> => {
    if (isRemote && satelliteId && annex) {
      await annex.gpBulletinPost(satelliteId, stripRemotePrefix(gpId), 'user', topic, body);
    } else {
      await window.clubhouse.groupProject.postBulletinMessage(gpId, topic, body);
    }
  }, [isRemote, satelliteId, annex]);

  // --- PTY injection: route through main process for proper chunked paste ---
  const injectMessage = useCallback(async (agentId: string, message: string): Promise<void> => {
    if (isRemote && satelliteId && annex) {
      await annex.gpInjectMessage(satelliteId, agentId, message);
    } else {
      await window.clubhouse.groupProject.injectMessage(agentId, message);
    }
  }, [isRemote, satelliteId, annex]);

  // --- Delete operations ---
  const deleteMessage = useCallback(async (gpId: string, topic: string, messageId: string): Promise<boolean> => {
    if (isRemote && satelliteId && annex) {
      const result = await annex.gpDeleteMessage(satelliteId, stripRemotePrefix(gpId), topic, messageId) as unknown;
      return (result as { deleted: boolean })?.deleted ?? false;
    }
    return window.clubhouse.groupProject.deleteMessage(gpId, topic, messageId);
  }, [isRemote, satelliteId, annex]);

  const deleteTopic = useCallback(async (gpId: string, topic: string): Promise<boolean> => {
    if (isRemote && satelliteId && annex) {
      const result = await annex.gpDeleteTopic(satelliteId, stripRemotePrefix(gpId), topic) as unknown;
      return (result as { deleted: boolean })?.deleted ?? false;
    }
    return window.clubhouse.groupProject.deleteTopic(gpId, topic);
  }, [isRemote, satelliteId, annex]);

  const setTopicProtection = useCallback(async (gpId: string, topic: string, isProtected: boolean): Promise<boolean> => {
    if (isRemote && satelliteId && annex) {
      await annex.gpSetTopicProtection(satelliteId, stripRemotePrefix(gpId), topic, isProtected);
      return true;
    }
    return window.clubhouse.groupProject.setTopicProtection(gpId, topic, isProtected);
  }, [isRemote, satelliteId, annex]);

  // --- Clear & trim operations ---
  const clearAllMessages = useCallback(async (gpId: string): Promise<{ removed: number }> => {
    // Remote not yet supported for clear-all — local only for now
    return window.clubhouse.groupProject.clearAllMessages(gpId);
  }, []);

  const estimateTrim = useCallback(async (gpId: string, maxPerTopic: number, maxTotal: number): Promise<{ wouldRemove: number }> => {
    return window.clubhouse.groupProject.estimateTrim(gpId, maxPerTopic, maxTotal);
  }, []);

  const remoteBoard = useMemo<RemoteBoardRetention | null>(() => {
    if (!isRemote || !satelliteId || !groupProjectId) return null;
    const host = satelliteId, target = { groupProjectId: stripRemotePrefix(groupProjectId) };
    const api = window.clubhouse.groupProject;
    return {
      read: () => api.remoteBoardRetentionRead(host, target),
      review: (view, change) => api.remoteBoardRetentionReview(host, { ...change, target, revision: view.revision, readProof: view.readProof }),
      submit: (admission) => api.remoteBoardRetentionSubmit(host, target, { operation: admission.operation, admission: admission.admission }),
      outcome: (operation) => api.remoteBoardRetentionOutcome(host, target, operation),
    };
  }, [isRemote, satelliteId, groupProjectId]);

  return {
    isRemote,
    satelliteId,
    project,
    members,
    loaded,
    loadProjects,
    update,
    getRoles,
    setRole,
    fetchDigest,
    fetchTopicMessages,
    fetchAllMessages,
    postBulletinMessage,
    injectMessage,
    deleteMessage,
    deleteTopic,
    setTopicProtection,
    clearAllMessages,
    estimateTrim,
    remoteBoard,
  };
}
