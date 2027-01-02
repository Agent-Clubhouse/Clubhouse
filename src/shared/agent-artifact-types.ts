/** Agent Artifacts v1. Deliberately independent of handoff/File Offers. */
export const AGENT_ARTIFACT_CAPS = Object.freeze({
  snapshotBytes: 32 * 1024 * 1024, files: 500, depth: 16, pathBytes: 240,
  retainedBytes: 256 * 1024 * 1024, chunkBytes: 192 * 1024,
  storeBytes: 5 * 1024 * 1024, keys: 1024, keyBytes: 256, valueBytes: 256 * 1024,
  envelopeBytes: 512 * 1024, jsonDepth: 32, subscribers: 16, deltaKeys: 64,
});
export type ArtifactJson = null | boolean | number | string | ArtifactJson[] | { [key: string]: ArtifactJson };
export interface AgentArtifactIdentity { hostId: string; pairingIncarnation: string; projectId: string; agentId: string; artifactId: string }
export interface AgentArtifactManifestEntry { name: string; bytes: number; digest: string; blob: string }
export interface AgentArtifactVersion extends AgentArtifactIdentity {
  version: number; title: string; createdAt: number; digest: string; bytes: number;
  entries: readonly AgentArtifactManifestEntry[];
}
export interface AgentArtifactStatus { dirty: boolean; hasRemoteUrls: boolean; blockedRemoteRequests: number; documentGeneration: string }
export interface AgentArtifactMetadata extends AgentArtifactIdentity { versionDetails?: readonly Pick<AgentArtifactVersion, 'version' | 'createdAt' | 'bytes'>[]; title: string; versions: readonly number[]; latestVersion: number;
  /** Only in the Dispatcher's list: published by a connected agent, to view and never to change. */
  shared?: true; ownerName?: string; projectName?: string }
export interface AgentArtifactFence extends AgentArtifactIdentity {
  ownerWindow: number; version: number; documentGeneration: string; clearGeneration: number;
  connectionGeneration: string; agentGeneration: string;
}
export type AgentArtifactDataOperation = { op: 'get' | 'delete'; key: string } | { op: 'set'; key: string; value: ArtifactJson } |
  { op: 'list'; prefix: string; cursor?: string; limit?: number };
export interface AgentArtifactKeyRevision { key: string; revision: number; deleted: boolean }
export interface AgentArtifactDataValue { value: ArtifactJson | null; exists: boolean; revision: number; dataRevision: number; clearGeneration: number }
export interface AgentArtifactDataPage { keys: AgentArtifactKeyRevision[]; cursor: string | null; dataRevision: number; clearGeneration: number }
export interface AgentArtifactDelta { fromRevision: number; dataRevision: number; clearGeneration: number; reset: boolean; keys: AgentArtifactKeyRevision[] }
export interface AgentArtifactDiff { dataRevision: number; clearGeneration: number; cleared: boolean; changes: Array<AgentArtifactKeyRevision & { value?: ArtifactJson }> }
export interface AgentArtifactRect { x: number; y: number; width: number; height: number }
export interface AgentArtifactAnchor { selector: string; textQuote: string; offset: number; rect: AgentArtifactRect }
export interface AgentArtifactObservation { token: string; anchor: AgentArtifactAnchor; documentGeneration: string }
export const AGENT_ARTIFACT_COMMENT_CAPS = Object.freeze({
  pins: 256,
  repliesPerThread: 64,
  bodyBytes: 8192,
  mentionsPerMessage: 16,
  fileBytes: 2 * 1024 * 1024,
});
export interface AgentArtifactCommentReply {
  id: string;
  authorKind: 'user' | 'agent';
  authorId?: string;
  authorName: string;
  body: string;
  createdAt: number;
  mentions?: readonly string[];
}
export interface AgentArtifactMentionTarget {
  agentId: string;
  name: string;
  kind: 'agent' | 'dispatcher';
  projectId?: string;
  projectName?: string;
  running: boolean;
  remote?: boolean;
}
export interface AgentArtifactCommentOptions {
  mentions?: readonly string[];
  assignToDispatcher?: boolean;
  authorName?: string;
}
export interface AgentArtifactPin {
  id: string;
  version: number;
  anchor: AgentArtifactAnchor;
  detached: boolean;
  comment: string;
  createdAt?: number;
  authorName?: string;
  mentions?: readonly string[];
  replies?: readonly AgentArtifactCommentReply[];
}
/** Nothing was sent: the agent waits for an answer in its terminal. An error's message is all that reaches the renderer. */
export const AGENT_ARTIFACT_AGENT_WAITING = 'agent-artifact:agent-waiting';
/** Minimum interval after a native capture finishes, enforced independently by main. */
export const AGENT_ARTIFACT_CAPTURE_INTERVAL_MS = 200;
export const AGENT_ARTIFACT_REMOTE_DISCLOSURE = 'External scripts can read and change this artifact’s saved clubhouse.data, including data shared across versions. Consent applies only to this artifact and version on this viewing desktop.';
export interface AgentArtifactFrame { image: string; width: number; height: number; dirty: boolean; dataRevision: number; clearGeneration: number; documentGeneration: string }
export type AgentArtifactInput = { type: 'click'; x: number; y: number } | { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number } | { type: 'keyDown' | 'keyUp' | 'char'; keyCode: string; modifiers: Array<'shift' | 'control' | 'alt' | 'meta'> };
/** The message went out and the agent has not confirmed it yet. */
export const AGENT_ARTIFACT_AWAITING_RECEIPT = 'awaiting_receipt';
export type AgentArtifactDeliveryStatus =
  | 'delivered'
  | 'woken_and_delivered'
  | 'unconfirmed'
  | 'waiting'
  | 'refused'
  | 'unavailable'
  | 'ambiguous';
export interface AgentArtifactDeliveryOutcome {
  agentId: string;
  name: string;
  status: AgentArtifactDeliveryStatus;
  reason?: string;
}
export interface AgentArtifactConfirmResult {
  threadId?: string;
  replyId?: string;
  deliveries?: readonly AgentArtifactDeliveryOutcome[];
}
/** Host-authored display metadata for a confirmed desktop comment. */
export interface SentArtifactComment {
  title: string;
  version: number;
  details: string;
  imageOmission?: string;
}

/** Private to the trusted desktop. The host resolves the anchor and recipients, never the artifact. */
export interface AgentArtifactDraftPick { agentId: string; name: string; start: number }
export interface AgentArtifactDraftBody {
  text: string;
  picks: readonly AgentArtifactDraftPick[];
  assignToDispatcher: boolean;
}
export interface AgentArtifactDraft extends AgentArtifactDraftBody {
  id: string;
  revision: string;
  version: number;
  anchor: AgentArtifactAnchor;
  threadId?: string;
  updatedAt: number;
  /** An earlier send may have arrived. */
  deliveryUncertain?: true;
  /** The last send reached nobody new. */
  notSent?: true;
  /**
   * The comment or reply this draft was already sent as, so sending again never adds another; the digest of
   * the words each agent last confirmed; the digest of the words that may have arrived (`body`); and who
   * certainly didn't get those.
   */
  sent?: { threadId: string; replyId?: string; confirmed?: Readonly<Record<string, string>>; body?: string; missed?: readonly string[] };
  /** Sent in this run of the app, with the answer still to come. Never saved: after a restart it reads as uncertain. */
  awaiting?: true;
  /** Worked out, never saved: someone has, or may have, an earlier version, and these are not known to have gone out since. */
  edited?: true;
  /** Worked out, never saved: some recipients confirmed exactly these words. */
  partly?: true;
}
export type AgentArtifactDraftWrite = AgentArtifactDraftBody & (
  { observationToken: string } | { threadId: string } | { id: string; revision: string }
);

export interface AgentArtifactConfirmation { draftRecipients?: readonly string[]; image?: string; imageOmission?: string; token: string; kind: 'comment' | 'send-changes'; payload: string; expiresAt: number }
export interface AgentArtifactConsent { enabled: boolean; version: number; disclosure: string }
export interface AgentArtifactStorageRow extends AgentArtifactIdentity { snapshotBytes: number; dataBytes: number; commentBytes: number; draftBytes?: number; versions: number[]; clearGeneration: number }
export interface AgentArtifactsCapability { version: 1; snapshot: boolean; data: boolean; subscribe: boolean; caps: typeof AGENT_ARTIFACT_CAPS }
export interface AgentArtifactChunk { version: 1; transfer: string; entry: number; offset: number; bytes: string; done: boolean }

export const AGENT_ARTIFACT_PRESENTED_EVENT = 'agent-artifact:presented';

/** An active agent-issued artifact presentation shown to paired clients. */
export interface AgentArtifactPresentation {
  agentId: string;
  projectId: string;
  presentationId: string;
  artifactId: string;
  ownerAgentId: string;
  ownerProjectId: string;
  version: number | null;
  title: string;
  presentedAt: number; // epoch ms
}

export type AgentArtifactPresentationEvent =
  | ({ action: 'presented' } & AgentArtifactPresentation)
  | { action: 'closed' | 'dismissed'; agentId: string; projectId: string; presentationId: string };
export interface AgentArtifactApi {
  /** With 'dispatcher', only what the Dispatcher's chat may open: its own and connected agents' artifacts. */
  list(audience?: 'dispatcher'): Promise<AgentArtifactMetadata[]>;
  /** The opaque draft scope changes on Clear or recreation, even with the same artifact ID. */
  open(artifactId: string, version: number): Promise<{ view: string; documentGeneration: string; draftScope?: string }>;
  close(view: string): Promise<void>;
  setBounds(view: string, bounds: AgentArtifactRect | null): Promise<void>;
  status(view: string): Promise<AgentArtifactStatus>;
  frame(view: string, width: number, height: number): Promise<AgentArtifactFrame>;
  input(view: string, input: AgentArtifactInput): Promise<void>;
  consent(view: string, enabled: boolean): Promise<AgentArtifactConsent>;
  observe(view: string, x: number, y: number): Promise<AgentArtifactObservation | null>;
  drafts(view: string): Promise<AgentArtifactDraft[]>;
  saveDraft(view: string, input: AgentArtifactDraftWrite): Promise<AgentArtifactDraft>;
  removeDraft(view: string, id: string, revision: string): Promise<void>;
  previewDraft(view: string, id: string, revision: string): Promise<AgentArtifactConfirmation>;
  previewComment(view: string, observationToken: string, comment: string, options?: AgentArtifactCommentOptions): Promise<AgentArtifactConfirmation>;
  previewReply(view: string, threadId: string, comment: string, options?: AgentArtifactCommentOptions): Promise<AgentArtifactConfirmation>;
  previewChanges(view: string): Promise<AgentArtifactConfirmation>;
  mentionTargets(): Promise<AgentArtifactMentionTarget[]>;
  pins(view: string): Promise<AgentArtifactPin[]>;
  confirm(token: string): Promise<AgentArtifactConfirmResult | void>;
  storage(): Promise<AgentArtifactStorageRow[]>;
  clear(artifactId: string): Promise<void>;
  deleteSnapshots(artifactId: string): Promise<void>;
}
