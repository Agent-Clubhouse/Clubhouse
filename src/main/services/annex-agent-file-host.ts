/** One file that belongs to one agent: its instructions, a skill, its permission rules or its MCP servers. */
import { peekProjectsChecked } from './project-store';
import { HostOperationError, type PreparedHostOperation } from './annex-host-operations';
import { reviewedSource } from './annex-reviewed-changes';

type Check = () => void;
type Outcome<Result> = Awaited<ReturnType<PreparedHostOperation<unknown, unknown, Result>['apply']>>;
interface FileDetails { provider: string; relative: string; scope: 'agent-worktree' | 'shared-project-root'; missing?: boolean; warning?: string }
interface FileSource extends FileDetails {
  projectId: string; revision: string; content: string; editable: boolean;
  current: Check; publicationCurrent: Check; close(): Promise<void>;
}
interface FileChange<Target> { target: Target; revision: string; content: string }
export type AgentFileProjects = typeof readProjects;
export const readProjects = () => peekProjectsChecked({ strict: true });

interface AgentFile<Target extends { projectId: string }, View, Result, Source extends FileSource> {
  /** Starts every error code of this file. */
  prefix: string;
  projects: AgentFileProjects;
  open(projectPath: string, target: Target, current: Check): Promise<Source>;
  isTarget(value: unknown): value is Target;
  isChange(value: unknown): value is FileChange<Target>;
  isView(value: unknown, target: Target): value is View;
  /**
   * For text bounded only by the size of the whole message: whether a message fits. Such a file also
   * passes on its own error codes. Without it the text has its own limit, and every message fits.
   */
  fits?(message: unknown): boolean;
  /** Why the text can never be right, whatever file it is for. */
  refuseText?(content: string): string | undefined;
  /** Why the file is read-only, when it is. */
  readOnly: string;
  /** Throws when this file cannot take a change now, or not this one. */
  check(source: Source, content: string): void;
  write(source: Source, content: string, fence: Check): Promise<Outcome<Result>>;
}

const details = ({ provider, relative, scope, missing, warning }: FileDetails): FileDetails =>
  ({ provider, relative, scope, ...(missing !== undefined && { missing }), ...(warning && { warning }) });

export function agentFileHost<Target extends { projectId: string; agentId: string }, View, Summary, Result, Source extends FileSource>(file: AgentFile<Target, View, Result, Source>) {
  const { prefix, fits } = file;
  const refuse = (reason: string): never => { throw new HostOperationError(`${prefix}_${reason}`); };
  const ownCode = new RegExp(`^${prefix}_[a-z_]{1,80}$`);
  const failure = (error: unknown): unknown => !fits || error instanceof HostOperationError ? error
    : new HostOperationError(error instanceof Error && ownCode.test(error.message) ? error.message : `${prefix}_unavailable`);

  /** Opens something in the one registered project the target names, and refuses it if it turns out to be another's. */
  async function inProject<T extends { projectId: string; current: Check; close(): Promise<void> }>(target: { projectId: string }, current: Check, open: (projectPath: string) => Promise<T>): Promise<T> {
    let source: T | undefined;
    try {
      const registry = await file.projects(); current();
      const projects = registry.projects.filter(project => project.id === target.projectId);
      if (!registry.readable || projects.length !== 1) return refuse('target_unavailable');
      source = await open(projects[0].path);
      current(); source.current();
      if (source.projectId !== target.projectId) return refuse('target_unavailable');
      return source;
    } catch (error) { await source?.close(); throw failure(error); }
  }
  const { read, operations } = reviewedSource<Target, FileChange<Target>, View, Summary, Result, Source, string>({
    prefix, failure,
    async capture(target, current) {
      current();
      if (!file.isTarget(target)) return refuse('invalid');
      return inProject(target, current, projectPath => file.open(projectPath, target, current));
    },
    view(source, head) {
      const data: unknown = { ...head, content: source.content, ...details(source), editable: source.editable, ...(!source.editable && { reason: file.readOnly }) };
      if (fits && !fits(data)) return refuse('too_large');
      return file.isView(data, head.target) ? data : refuse('unavailable');
    },
    parse(raw) {
      const sent = raw as Partial<FileChange<Target>> | null;
      if (fits && sent && !fits({ revision: sent.revision, content: sent.content })) return refuse('too_large');
      if (!file.isChange(raw)) return refuse('invalid');
      const reason = file.refuseText?.(raw.content);
      return reason ? refuse(reason) : structuredClone(raw);
    },
    review(source, { content }) {
      file.check(source, content);
      const summary = { ...details(source), content } as Summary;
      // Count what the admission adds around the summary, before anything is promised or written.
      if (fits && !fits({ operation: '0'.repeat(36), admission: '0'.repeat(64), summary })) return refuse('too_large');
      return { summary, kept: content };
    },
    apply: (source, content, fence) => file.write(source, content, fence),
    failedApply: { applied: false, error: `${prefix}_not_applied` },
  });
  return {
    inProject, operations,
    read: async (target: Target, owner: string, current: Check) => owner ? read(target, owner, current) : refuse('authorization_revoked'),
  };
}

/** Nothing changes an agent's files under it while it runs. */
export function requireStopped(prefix: string, source: { editable: boolean }): void {
  if (!source.editable) throw new HostOperationError(`${prefix}_agent_running`);
}

/** Replaces an existing file. From the moment it is replaced, a failure can no longer say that nothing happened. */
export async function replaceExistingFile(prefix: string, source: { editable: boolean; replace(content: string, beforeReplace: Check): Promise<boolean> }, content: string, fence: Check): Promise<Outcome<{ saved: true }>> {
  requireStopped(prefix, source);
  let started = false;
  try {
    fence();
    if (!await source.replace(content, () => { fence(); started = true; })) throw new HostOperationError(`${prefix}_stale`);
    return { applied: true, result: { saved: true } };
  } catch (error) {
    if (started) return { applied: null, error: `${prefix}_outcome_unknown` };
    throw error;
  }
}
