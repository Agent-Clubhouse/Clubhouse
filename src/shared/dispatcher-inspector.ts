/**
 * The Dispatcher inspector (#3912): a read-only look, in Dispatcher debug, at
 * what the Dispatcher works from: its instruction files, its skills and its
 * memory. Main reads everything (dispatcher-inspector.ts); the renderer only
 * shows it. Local only, and never sent to telemetry, logs or feedback.
 */
import type { DispatcherRole } from './dispatcher-behavior';

/** Why a file couldn't be shown. Codes only: safe to log. */
export type InspectorFileError =
  /** A link in its path: links are never followed. */
  | 'link'
  /** Not a plain file (a folder, a device). */
  | 'not_file'
  /** Bigger than the inspector reads at all. */
  | 'too_large'
  /** It changed while being read (another file was put in its place). */
  | 'changed'
  /** It has more than one hard link, so its content may be a file outside the folder. */
  | 'hard_link'
  /** The path a CLI names for it is outside the Dispatcher's folder, so it isn't read. */
  | 'outside'
  /** Anything else the file system refused. */
  | 'unreadable';

/** One file as the inspector found it. Content is cut at its cap, never read past it. */
export interface InspectorFile {
  /** Absolute path. */
  path: string;
  exists: boolean;
  size?: number;
  mtimeMs?: number;
  content?: string;
  /** The content was cut at the cap; `size` is the whole file's. */
  truncated?: boolean;
  error?: InspectorFileError;
}

/**
 * Which CLI a role uses (#3912). `saved` is what its record names, so what the
 * next start writes; `running` is what its live session started on. They
 * differ while a CLI switch waits for the next start.
 */
export interface InspectorRoleSession {
  /** Null before that agent exists. */
  saved: string | null;
  /** Null while it isn't running. */
  running: string | null;
  /**
   * When the running conversation started in this app run (ms): the later of
   * the agent's spawn and its last clear (Clear chat, Start fresh, /clear).
   * Null while it isn't running. Memory read or written at or after it was
   * "loaded this session". A respawn that resumes an earlier conversation
   * counts from the respawn, so pages that conversation read before the
   * respawn show as not loaded this session, though they may still be in its
   * context.
   */
  startedAt: number | null;
}

export type InspectorSessions = Record<DispatcherRole, InspectorRoleSession>;

/** One CLI's instructions file for one role. */
export interface InspectorInstructionFile extends InspectorFile {
  role: DispatcherRole;
  /** The CLI's provider id. */
  provider: string;
  /** The running session's CLI, or the saved one while the role isn't running: the file it works from. */
  active: boolean;
  /** The CLI the role's record names: the next start writes this file. */
  saved: boolean;
  /** The CLI the live session started on. */
  running: boolean;
}

export interface InspectorInstructions {
  sessions: InspectorSessions;
  files: InspectorInstructionFile[];
}

/** An installed skill, listed without its content. */
export interface InspectorSkill {
  role: DispatcherRole;
  /** The skill's folder name. */
  name: string;
  /** Absolute path of its SKILL.md. */
  path: string;
  size?: number;
  mtimeMs?: number;
  /** Clubhouse's manifest in that folder names it, so Clubhouse wrote it. */
  managed: boolean;
  error?: InspectorFileError;
}

export interface InspectorSkills {
  skills: InspectorSkill[];
  /** More folders than the list holds. */
  truncated?: boolean;
  /** A role whose skills folder couldn't be listed; the other role is still listed. */
  errors?: Partial<Record<DispatcherRole, InspectorFileError>>;
}

/** A memory page in the listing. */
export interface InspectorMemoryPageEntry {
  /** Relative to the memory folder, with forward slashes. */
  page: string;
  size?: number;
  mtimeMs?: number;
}

export interface InspectorMemoryIndex {
  /** False when the memory folder isn't there yet. */
  exists: boolean;
  /** False when there is no index.md; `text` is then empty. */
  indexExists: boolean;
  /** index.md, cut to the memory reader's caps (the 8 KB index cap, then 64,000 chars). */
  text: string;
  truncated?: boolean;
  pages: InspectorMemoryPageEntry[];
  pagesTruncated?: boolean;
}

export interface InspectorMemoryPage {
  page: string;
  text: string;
  truncated?: boolean;
  size?: number;
  mtimeMs?: number;
  /** A topic page's Created and Updated headers (#3218), as written. */
  created?: string;
  updated?: string;
}

/** One page in the access record (#3219). */
export interface InspectorMemoryAccessEntry {
  page: string;
  lastRead?: number;
  lastWrite?: number;
  lastWriter?: string;
  reads: number;
  writes: number;
}

export interface InspectorMemoryAccess {
  /** Each role's CLI and session start, to tell what was loaded this session. Both roles share one record. */
  sessions: InspectorSessions;
  /** Most recent first, by last read or write. */
  entries: InspectorMemoryAccessEntry[];
  /** Pages in the record in all. */
  total: number;
  truncated?: boolean;
  error?: InspectorFileError | 'invalid';
}

export type InspectorHelperStatus = 'running' | 'sleeping' | 'disposed';

/** One generic controller helper run by the Dispatcher controller (#4757). */
export interface InspectorControllerHelper {
  agentId: string;
  name: string;
  status: InspectorHelperStatus;
  provider: string | null;
  model: string | null;
  effort: string | null;
  /** Target repository path when this controller helper was created for a project. */
  targetProjectPath?: string;
  createdAt: string;
  disposedAt?: string;
  startedAt: number | null;
}

export type InspectorScribeStatus = 'active' | 'paused' | 'stopped' | 'expired';

/** Direct spend accounting for a scribe; absent provider figures stay null, never 0. */
export interface InspectorScribeSpend {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  turns: number;
}

/** One scribe pass helper record under the controller-helper store. */
export interface InspectorScribePassHelper {
  agentId: string;
  name: string;
  pass: number | null;
  status: InspectorHelperStatus;
  createdAt: string;
  disposedAt?: string;
  startedAt: number | null;
}

/** Read-only summary of one scribe run by the Dispatcher controller (#4757). */
export interface InspectorScribeSummary {
  scribeId: string;
  title: string;
  status: InspectorScribeStatus;
  /** True when a pass helper is currently running. */
  running: boolean;
  /** Running pass helper agent id, if a pass is active right now. */
  activeHelperAgentId: string | null;
  /** Running or most recent pass helper agent id, for read-only transcript inspection. */
  latestHelperAgentId: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  expiresAt: string | null;
  createdAt: number;
  updatedAt: number;
  lastPass: number;
  lastPassAt: number | null;
  cursor: number;
  brief: string | null;
  goals: string[];
  workingNotes: string | null;
  /** Populated on demand by `inspectScribeDetail`; omitted from polled `inspectHelpers` listings. */
  rawEventCount?: number;
  /** Populated on demand by `inspectScribeDetail`; omitted from polled `inspectHelpers` listings. */
  episodeCount?: number;
  openFindingsCount: number;
  spend: InspectorScribeSpend;
}

/** Read-only episode summary shown inside the scribe debug view (#4757). */
export interface InspectorScribeEpisode {
  id: string;
  pass: number;
  ts: number;
  cursorFrom: number;
  cursorTo: number;
  summary: string;
  observedCounts: Record<string, number>;
  openThreads: string[];
  findingIds: string[];
  spend: InspectorScribeSpend;
}

/** Full read-only debug detail for one scribe (#4757). */
export interface InspectorScribeDetail {
  scribe: InspectorScribeSummary;
  recentEpisodes: InspectorScribeEpisode[];
  passHelpers: InspectorScribePassHelper[];
  /** True when more pass helpers exist than the inspector cap. */
  passHelpersTruncated?: boolean;
}

/** Read-only listing of controller generic helpers and scribes (#4757). */
export interface InspectorHelpersAndScribes {
  helpers: InspectorControllerHelper[];
  scribes: InspectorScribeSummary[];
  helpersTruncated?: boolean;
  scribesTruncated?: boolean;
}
