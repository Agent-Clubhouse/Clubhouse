import { useOperationReceipt } from '../../../utils/use-operation-receipt';
/**
 * The Changes review (#2032, "Git, rethought"): an agent's branch against its
 * merge base with main, as a view beside Chat and Terminal.
 *
 * The list on the left holds uncommitted files with stage checkboxes and a
 * commit box (which can hand the message to the agent), the branch's own
 * commits, and a footer that pushes and opens the pull request. The right
 * shows every file in one scroll, each collapsible; very long and generated
 * files start collapsed. Every git result shows under the control that ran it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangedFile } from '../../../../shared/chat-checkpoints';
import type { BranchChanges, PullRequestInfo } from '../../../../shared/git-branch';
import type { GitInfo, GitLogEntry, GitOpResult, GitStatusFile } from '../../../../shared/types';
import { textRole } from '../../../components/typography';
import { Button } from '../../../components/Button';
import { DiffCard } from '../chat/DiffCard';
import { PlusMinus } from '../details/DetailsCard';
import { totals } from '../details/ChangesCard';
import { createReviewGit } from './review-git';
import { GitStatusReadError } from '../../../plugins/builtin/git/GitStatusReadError';
import { createGitTarget, refreshGitStatus, subscribeGitStatus } from '../../../plugins/builtin/git/git-status-poll';
import { readThen } from '../../../hooks/useRead';
import { holdChromeView } from '../../../chrome/telemetry';
import { BRANCH_READ_FAILED_MESSAGE, type BranchRead } from '../details/agentDetailsHelpers';

type Diff = Parameters<typeof DiffCard>[0]['diff'];

/** What the right side shows. */
export type ReviewFocus = { kind: 'branch' } | { kind: 'uncommitted' } | { kind: 'commit'; hash: string; subject: string; shortHash: string };

/** Changed lines past which a file starts collapsed. */
export const LONG_FILE_LINES = 400;
const GENERATED = [/(^|\/)package-lock\.json$/, /(^|\/)yarn\.lock$/, /(^|\/)pnpm-lock\.yaml$/, /(^|\/)Cargo\.lock$/, /\.min\.(js|css)$/, /\.snap$/, /(^|\/)(dist|build|out)\//, /\.generated\./];

/** Long or generated files start collapsed in the scroll. */
export function startsCollapsed(file: Pick<ChangedFile, 'path' | 'additions' | 'deletions' | 'binary'>): boolean {
  return file.binary || file.additions + file.deletions > LONG_FILE_LINES || GENERATED.some((r) => r.test(file.path));
}

/** git status codes as a review row's letter and status. */
function statusFile(f: GitStatusFile): ChangedFile & { staged: boolean; untracked: boolean } {
  const code = f.status;
  const untracked = code === '??';
  const status: ChangedFile['status'] = untracked || code.includes('A') ? 'added' : code.includes('D') ? 'deleted' : code.includes('R') ? 'renamed' : 'modified';
  return { path: f.path, ...(f.origPath ? { oldPath: f.origPath } : {}), status, additions: 0, deletions: 0, binary: false, staged: f.staged, untracked };
}

const STATUS_LETTER: Record<ChangedFile['status'], string> = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };
const STATUS_TONE: Record<ChangedFile['status'], string> = {
  added: 'text-ctp-success', modified: 'text-ctp-warning', deleted: 'text-ctp-error', renamed: 'text-ctp-info',
};

function Section({ title, count, right, children }: { title: string; count?: number; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="flex flex-col">
      <div className={`h-[30px] flex-shrink-0 flex items-center gap-1.5 pl-3.5 pr-3 ${textRole.help}`}>
        <span className={textRole.subheading}>{title}</span>
        {count !== undefined && <span className="text-ctp-overlay0">{count}</span>}
        {right && <span className="ml-auto flex items-center gap-2">{right}</span>}
      </div>
      {children}
    </section>
  );
}

function Result({ result }: { result: GitOpResult | null }) {
  if (!result || result.ok) return null;
  return <p className={`${textRole.error} break-words`} role="alert" data-testid="review-error">{result.message || 'That didn’t work.'}</p>;
}

/** One file in the scroll: a header that collapses it, and its diff loaded on first open. */
function FileBlock({ file, loadDiff, staged, onDiscard, version }: {
  file: ChangedFile;
  /** Changes when the file may have changed (its stats, a refresh), so an open diff reloads. */
  version: string;
  loadDiff: (path: string) => Promise<Diff | null>;
  /** Uncommitted files only: whether it's staged. */
  staged?: boolean;
  onDiscard?: () => Promise<GitOpResult>;
}) {
  const [open, setOpen] = useState(() => !startsCollapsed(file));
  const [diff, setDiff] = useState<Diff | null | 'loading' | 'failed'>(null);
  const [confirm, setConfirm] = useState(false);
  const [result, setResult] = useState<GitOpResult | null>(null);

  // Loaded once, the first time the file is opened.
  const wanted = open || diff !== null;
  useEffect(() => {
    if (!wanted) return;
    setDiff('loading');
    return readThen(() => loadDiff(file.path), (d) => setDiff(d ?? 'failed'), () => setDiff('failed'));
  }, [wanted, loadDiff, file.path, version]);

  return (
    <div className="flex-shrink-0 rounded-lg border border-surface-0 overflow-hidden" data-testid="review-file" data-path={file.path} data-open={open || undefined}>
      <div className={`min-h-8 flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-0.5 bg-ctp-mantle ${textRole.help} ${open ? 'border-b border-surface-0' : ''}`}>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex items-center gap-1.5 min-w-[min(100%,220px)] min-h-7 flex-1 text-left"
          data-testid="review-file-toggle"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-shrink-0 text-ctp-overlay0">
            <path d={open ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} />
          </svg>
          <span className={`flex-shrink-0 w-2.5 font-mono ${textRole.meta} ${textRole.emphasis} ${STATUS_TONE[file.status]}`}>{STATUS_LETTER[file.status]}</span>
          {/* The folder gives way first, so the file's name stays readable. */}
          <span className={`flex min-w-0 font-mono ${textRole.meta} text-ctp-text`} title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
            <span className="truncate">{file.path.slice(0, file.path.lastIndexOf('/') + 1)}</span>
            <span className="flex-shrink-0 max-w-full truncate">{file.path.slice(file.path.lastIndexOf('/') + 1)}</span>
          </span>
          {(file.additions > 0 || file.deletions > 0) && <PlusMinus added={file.additions} removed={file.deletions} />}
          {!open && startsCollapsed(file) && <span className="text-ctp-overlay0">{file.binary ? 'binary' : 'long or generated, collapsed'}</span>}
        </button>
        {staged !== undefined && (
          <span className={`flex-shrink-0 rounded-full border px-2 ${textRole.emphasis} text-ctp-text ${staged ? 'border-ctp-success bg-ctp-success/10' : 'border-ctp-overlay1'}`}>
            {staged ? 'Staged' : 'Not staged'}
          </span>
        )}
        {onDiscard && !confirm && (
          <Button kind="danger" className="h-6" onClick={() => setConfirm(true)} data-testid="review-discard">Discard…</Button>
        )}
      </div>
      {confirm && (
        <div className={`flex items-center gap-2 flex-wrap px-2.5 py-2 bg-ctp-mantle border-b border-surface-0 ${textRole.caption}`} data-testid="review-discard-confirm">
          <span>Discard your changes to {file.path.split('/').pop()}? This can&apos;t be undone.</span>
          <Button kind="danger-solid" onClick={() => { void onDiscard?.().then((r) => { setResult(r); setConfirm(false); }); }}>Discard</Button>
          <Button kind="ghost" onClick={() => setConfirm(false)}>Cancel</Button>
        </div>
      )}
      {result && !result.ok && <div className="px-2.5 py-1.5"><Result result={result} /></div>}
      {open && (
        <div>
          {diff === 'loading' && <p className={`px-3 py-2 ${textRole.help}`}>Loading…</p>}
          {diff === 'failed' && <p className={`px-3 py-2 ${textRole.help}`}>No diff to show for this file.</p>}
          {diff && typeof diff === 'object' && <DiffCard diff={diff} />}
        </div>
      )}
    </div>
  );
}

/** `reading` until the first answer: only then can an empty part be called empty. */
type ReadState = 'reading' | 'read' | 'failed';

/** One of the review's reads, and how to ask it again. A failed read leaves that part empty; the rest still shows. */
function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): [T | null, () => void, ReadState] {
  const [tick, setTick] = useState(0);
  const [held, setHeld] = useState<{ value: T | null; state: ReadState }>({ value: null, state: 'reading' });
  // A re-read keeps the last answer up until the new one comes.
  useEffect(() => readThen(fn, (value) => setHeld({ value: value ?? null, state: 'read' }), () => setHeld({ value: null, state: 'failed' })), [...deps, tick]);
  return [held.value, useCallback(() => setTick((t) => t + 1), []), held.state];
}

/** The shared poll preserves the file list when every row still matches. */
function sameStatus(a: GitInfo | null, b: GitInfo | null): boolean {
  return !!a && !!b && a.branch === b.branch && a.statusError === b.statusError && a.status === b.status;
}

/** Stands in when the status could never be read: shown as an error with Retry, never as clean. */
const UNREAD_STATUS: GitInfo = {
  branch: '', branches: [], status: [], statusError: 'failed', log: [], hasGit: true,
  ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false,
};

/**
 * The folder's git status, from the poll shared with the Git canvas cards on it
 * (#5457). The returned function reads again for all of them.
 */
function useSharedStatus(cwd: string, projectId: string | undefined, agentId: string | undefined, refreshKey: unknown): [GitInfo | null, () => void] {
  const target = useMemo(() => createGitTarget(cwd, projectId, agentId), [cwd, projectId, agentId]);
  const [info, setInfo] = useState<GitInfo | null>(null);
  // An unchanged poll keeps the same object, so nothing downstream reloads.
  useEffect(() => subscribeGitStatus(
    target,
    (next) => setInfo((prev) => (sameStatus(prev, next) ? prev : next)),
    undefined,
    () => setInfo((prev) => prev ?? UNREAD_STATUS),
  ), [target]);
  const refresh = useCallback(() => refreshGitStatus(target), [target]);
  // Subscribing already reads once, so only a later refreshKey asks again.
  const readKey = useRef(refreshKey);
  useEffect(() => {
    if (Object.is(readKey.current, refreshKey)) return;
    readKey.current = refreshKey;
    refresh();
  }, [refresh, refreshKey]);
  return [info, refresh];
}

export interface ChangesReviewProps {
  agentName: string;
  projectId?: string;
  agentId?: string;
  cwd: string;
  /** The branch against main, shared with Agent details. */
  branch: BranchChanges | null;
  /** Re-read the branch after a commit, stage or discard. */
  onChanged: () => void;
  /** Hand the commit to the agent (chat agents). Omitted hides the button. */
  onAskAgent?: (message: string) => void;
  /** Changes when the agent's turn or hook status moves on, so the review stays current. */
  refreshKey?: unknown;
  /**
   * The project root (#2032): no branch to compare or pull request to open.
   * `aside` takes the right side in place of the branch's files.
   */
  root?: { aside: React.ReactNode };
}

export function ChangesReview(props: ChangesReviewProps) {
  const key = JSON.stringify([props.projectId, props.agentId, props.cwd]);
  return <ScopedChangesReview key={key} {...props} />;
}

function ScopedChangesReview({ agentName, cwd, branch, onChanged, onAskAgent, refreshKey, root, projectId, agentId }: ChangesReviewProps) {
  const git = useMemo(() => createReviewGit(cwd, projectId, agentId), [cwd, projectId, agentId]);
  const [info, reloadInfo] = useSharedStatus(cwd, projectId, agentId, refreshKey);
  const [log, reloadLog, logState] = useAsync<GitLogEntry[]>(() => (root ? Promise.resolve([]) : git.branchLog(undefined)), [git, refreshKey, !!root]);
  const [pr, reloadPr, prState] = useAsync<PullRequestInfo | null>(() => (root ? Promise.resolve(null) : git.pullRequestInfo()), [git, !!root]);
  const [focus, setFocus] = useState<ReviewFocus>({ kind: 'branch' });
  /** Where the list and the files don't fit side by side, the one that shows. */
  const [pane, setPane] = useState<'list' | 'files'>('list');
  const showAside = !!root && focus.kind === 'branch';
  const [message, setMessage] = useState('');
  const receipt = useOperationReceipt(JSON.stringify([projectId, agentId, cwd]));
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, GitOpResult | null>>({});

  const uncommitted = useMemo(() => (info?.statusError ? [] : info?.status ?? []).map(statusFile), [info]);
  const stagedCount = uncommitted.filter((f) => f.staged).length;

  const [reloads, setReloads] = useState(0);
  const refresh = useCallback(() => { reloadInfo(); reloadLog(); reloadPr(); onChanged(); setReloads((n) => n + 1); }, [reloadInfo, reloadLog, reloadPr, onChanged]);

  // The review reports its own clubhouse.view while it shows.
  useEffect(() => holdChromeView('changes'), []);

  const run = async (key: string, op: (current: () => boolean) => Promise<GitOpResult>, after?: (r: GitOpResult) => void) => {
    setBusy(key);
    try {
      return await receipt.run(op, (r: GitOpResult) => {
        setResults((s) => ({ ...s, [key]: r }));
        after?.(r);
        refresh(); // Receipt reconciliation refreshes reads only.
      }) as GitOpResult | undefined;
    } finally { setBusy(null); }
  };

  const toggleStage = (f: GitStatusFile & { staged: boolean }) =>
    run('stage', () => (f.staged ? git.unstage(f.path) : git.stage(f.path)));

  const openPr = () => run('pr', async (current) => {
    let state = pr;
    if (!state?.pushed || (state.unpushed ?? 0) > 0) {
      const pushed = await git.pushBranch();
      if (!pushed.ok) return pushed;
      if (!current()) return { ok: false, message: 'Selection changed.' };
      state = await git.pullRequestInfo();
    }
    const url = state?.pr?.url ?? state?.compareUrl;
    if (!url) return { ok: false, message: 'This remote isn’t on GitHub, so open the pull request on your git host.' };
    if (!current()) return { ok: false, message: 'Selection changed.' };
    // Lookup never resumes this workflow. Main checks this repository's GitHub URL.
    return git.openPullRequest(url);
  });

  // Right side: the files in focus and how to load each one's diff.
  const [commitRead] = useAsync<{ hash: string | null; files: ChangedFile[]; unreadable: boolean }>(async () => {
    if (focus.kind !== 'commit') return { hash: null, files: [], unreadable: false };
    const hash = focus.hash;
    const detail = await git.showCommit(hash).catch((): undefined => undefined);
    if (!detail || detail.unreadable) return { hash, files: [], unreadable: true };
    const files = (detail.files ?? []).map((f: { path: string; status: string; origPath?: string }) => ({
      path: f.path,
      ...(f.origPath ? { oldPath: f.origPath } : {}),
      status: f.status.startsWith('A') ? 'added' : f.status.startsWith('D') ? 'deleted' : f.status.startsWith('R') ? 'renamed' : 'modified',
      additions: 0, deletions: 0, binary: false,
    } as ChangedFile));
    return { hash, files, unreadable: false };
  }, [git, cwd, focus.kind === 'commit' ? focus.hash : null]);
  // useAsync keeps the last value until the next read lands; show only the focused commit's.
  const commitReadNow = focus.kind === 'commit' && commitRead?.hash === focus.hash ? commitRead : null;
  const commitFiles = commitReadNow?.files ?? null;
  const commitUnreadable = !!commitReadNow?.unreadable;
  const commitReading = focus.kind === 'commit' && !commitReadNow;

  const loadBranchDiff = useCallback(async (p: string): Promise<Diff | null> => {
    const r = await git.branchFilePatch(p, undefined);
    if (r.binary || r.tooLarge) return null;
    if (r.patch) return { type: 'diff', path: p, unifiedDiff: r.patch };
    if (r.newText !== undefined) return { type: 'diff', path: p, newText: r.newText };
    return null;
  }, [git, cwd]);
  const stagedByPath = useMemo(() => new Map(uncommitted.map((f) => [f.path, f])), [uncommitted]);
  // Read through a ref: a status poll must not give open diffs a new loader,
  // which would reload them all. What changes a file's diff is in its version.
  const uncommittedByPath = useRef(stagedByPath);
  uncommittedByPath.current = stagedByPath;
  const loadUncommittedDiff = useCallback(async (p: string): Promise<Diff | null> => {
    const f = uncommittedByPath.current.get(p);
    const d = await git.diff(p, !!f?.staged && !f?.untracked);
    if (!d) return null;
    return { type: 'diff', path: p, oldText: d.original || undefined, newText: f?.status === 'deleted' ? undefined : d.modified };
  }, [git, cwd]);
  const loadCommitDiff = useCallback(async (p: string): Promise<Diff | null> => {
    if (focus.kind !== 'commit') return null;
    const d = await git.commitDiff(focus.hash, p);
    if (!d) return null;
    return { type: 'diff', path: p, oldText: d.original || undefined, newText: d.modified || undefined };
  }, [git, cwd, focus]);

  const branchUnread = !!(branch as BranchRead | null)?.readFailed;
  const shown: ChangedFile[] = focus.kind === 'commit' ? commitFiles ?? [] : focus.kind === 'uncommitted' ? uncommitted : branch?.files ?? [];
  const loader = focus.kind === 'commit' ? loadCommitDiff : focus.kind === 'uncommitted' ? loadUncommittedDiff : loadBranchDiff;
  const { added, removed } = totals(shown);
  const base = branch?.base ?? pr?.base ?? 'main';
  // While the branch is still being read, an empty log isn't a count of zero.
  const ahead = branch?.ahead ?? (log?.length || (branch && !branchUnread ? log?.length : undefined));
  const aheadLine = root ? 'Project root'
    : branchUnread && ahead === undefined ? BRANCH_READ_FAILED_MESSAGE
    : branch?.noBase ? 'No main or master branch to compare with'
      : ahead !== undefined ? `${ahead} ${ahead === 1 ? 'commit' : 'commits'} ahead of ${base}`
        : logState === 'failed' ? 'Couldn’t read this branch’s commits' : 'Reading commits…';
  // The files on the right are known once their own read is in.
  const filesReading = focus.kind === 'commit' ? commitReading : focus.kind === 'uncommitted' ? !info : !branch;
  const filesKnown = !filesReading && !(focus.kind === 'commit' && commitUnreadable) && !(focus.kind === 'uncommitted' && info?.statusError)
    && !(focus.kind === 'branch' && !branch?.available);

  const prLine = prState === 'reading' ? 'Checking the remote and pull request…'
    : !pr ? 'Couldn’t check the remote or pull request.'
    : pr.pr
    ? <>Pull request #{pr.pr.number} <span className="text-ctp-overlay0">{pr.pr.state}</span></>
    : <>No pull request yet <span className="ml-auto text-ctp-overlay0">{!pr.hasRemote ? 'no remote' : !pr.pushed ? 'not pushed' : pr.unpushed ? `${pr.unpushed} to push` : 'pushed'}</span></>;
  const prButton = pr?.pr ? 'Open pull request' : !pr?.pushed || (pr.unpushed ?? 0) > 0 ? 'Push and open PR…' : 'Open pull request…';
  // Why the footer's buttons can't do anything, said instead of just disabling them.
  const blocker = info && !info.branch ? 'Couldn’t read the current branch. Retry git status.' : !pr ? null
    : pr.available && !pr.branch ? 'HEAD is detached. Check out a branch to push it or open a pull request.'
      : !pr.hasRemote ? 'This repository has no remote to push to (or several, and none is origin).'
        : null;
  const canPush = !!info?.branch && !blocker && !(pr?.pushed && !pr.unpushed);
  const offerPr = !!info?.branch && !blocker && !!pr?.github;

  return (
    <div className="@container flex-1 min-h-0 min-w-0 flex flex-col bg-ctp-base" data-testid="changes-review" data-pane={pane}>
      {receipt.message && <div role="status" data-testid="review-operation-outcome" className={`px-3 py-2 ${textRole.compact} text-ctp-warning`}>
        {receipt.message}
        {receipt.pending && <button type="button" className="ml-2 underline" disabled={receipt.busy} onClick={() => { void receipt.check(); }}>Check outcome</button>}
      </div>}
      {/* Too narrow for both panes: one at a time, picked here. */}
      <div role="group" aria-label="Changes panes" className="@min-[660px]:hidden flex-shrink-0 flex gap-0.5 p-1 border-b border-surface-0 bg-ctp-crust" data-testid="review-panes">
        {(['list', 'files'] as const).map((k) => (
          <button key={k} type="button" aria-pressed={pane === k} onClick={() => setPane(k)} data-testid={`review-pane-${k}`}
            className={`flex-1 min-w-0 h-7 px-2 rounded-[5px] truncate ${textRole.compact} focus-ring ${pane === k ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext0 hover:text-ctp-text'}`}>
            {k === 'list' ? (root ? 'Project root' : 'Commit and push') : root ? 'Agent branches' : 'Files'}
          </button>
        ))}
      </div>
      <div className="flex-1 min-h-0 flex">
      <fieldset disabled={receipt.blocked} className="contents border-0 p-0 m-0 min-w-0">
      <div className={`${pane === 'list' ? 'flex' : 'hidden @min-[660px]:flex'} w-full @min-[660px]:w-[300px] flex-shrink-0 @min-[660px]:border-r border-surface-0 flex-col min-h-0`} data-testid="review-list-pane">
        <div className="flex-shrink-0 px-3.5 pt-3 pb-2.5 flex flex-col gap-1.5 border-b border-surface-0">
          <div className={`flex items-center gap-[7px] ${textRole.sectionTitle} min-w-0`}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-shrink-0 text-ctp-overlay1">
              <circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="7" r="2" /><path d="M6 7v10M18 9c0 5-6 4-12 8" />
            </svg>
            <span className={`truncate font-mono ${textRole.compact}`} data-testid="review-branch">{branch?.branch ?? info?.branch ?? '…'}</span>
          </div>
          <div className={textRole.help} data-testid="review-ahead">
            {aheadLine}
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto pt-1 flex flex-col">
          <Section
            title="Uncommitted"
            count={!info || info.statusError ? undefined : uncommitted.length}
            right={uncommitted.length > stagedCount ? (
              <Button className="h-6" onClick={() => { void run('stage', () => git.stageAll()); }} disabled={busy !== null || receipt.blocked}>Stage all</Button>
            ) : undefined}
          >
            {info?.statusError ? <GitStatusReadError reason={info.statusError} onRetry={reloadInfo} /> : !info ? (
              <p role="status" className={`px-3.5 pb-1.5 ${textRole.help}`}>Reading uncommitted changes…</p>
            ) : uncommitted.length === 0 ? (
              <p className={`px-3.5 pb-1.5 ${textRole.help}`}>Nothing uncommitted.</p>
            ) : (
              <ul className="flex flex-col">
                {uncommitted.map((f) => (
                  <li key={f.path} className="min-h-7 flex items-center gap-1.5 pl-2.5 pr-1.5 py-0.5 mx-1 rounded-md hover:bg-surface-0">
                    <input
                      type="checkbox"
                      checked={f.staged}
                      onChange={() => { void toggleStage({ path: f.path, status: '', staged: f.staged }); }}
                      aria-label={`${f.staged ? 'Unstage' : 'Stage'} ${f.path}`}
                      className="accent-ctp-accent"
                      data-testid="review-stage"
                    />
                    <span className={`flex-shrink-0 w-2.5 font-mono ${textRole.meta} ${textRole.emphasis} ${STATUS_TONE[f.status]}`}>{f.untracked ? 'U' : STATUS_LETTER[f.status]}</span>
                    <span className="flex flex-col min-w-0 flex-1" title={f.path}>
                      <span className={`${textRole.label} truncate`}>{f.path.split('/').pop()}</span>
                      {f.path.includes('/') && <span className={`truncate ${textRole.help}`}>{f.path.slice(0, f.path.lastIndexOf('/'))}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="px-3.5"><Result result={results.stage ?? null} /></div>
            {uncommitted.length > 0 && (
              <div className="mx-3.5 mt-2 mb-1 flex flex-col gap-1.5">
                <textarea
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder="Commit message"
                  aria-label="Commit message"
                  rows={2}
                  className={`resize-none rounded-md border border-surface-1 bg-ctp-crust px-2.5 py-1.5 ${textRole.control} placeholder:text-ctp-placeholder focus-ring-dim`}
                  data-testid="review-commit-message"
                />
                <div className="flex gap-1.5">
                  <Button
                    kind="primary"
                    className="flex-1"
                    disabled={stagedCount === 0 || !message.trim() || busy !== null || receipt.blocked}
                    onClick={() => { void run('commit', () => git.commit(message.trim()), (r) => { if (r.ok) setMessage(''); }); }}
                    data-testid="review-commit"
                  >
                    {stagedCount === 0 ? 'Stage files to commit' : `Commit ${stagedCount} ${stagedCount === 1 ? 'file' : 'files'}`}
                  </Button>
                  {onAskAgent && (
                    <Button
                      kind="ghost"
                      onClick={() => onAskAgent(message.trim()
                        ? `Commit the staged changes with this message: ${message.trim()}`
                        : 'Commit your changes on this branch with a clear message.')}
                      data-testid="review-ask-agent"
                    >
                      Ask {agentName}
                    </Button>
                  )}
                </div>
                <Result result={results.commit ?? null} />
              </div>
            )}
          </Section>

          {!root && <div className="h-px bg-surface-0 mx-3.5 my-2 flex-shrink-0" />}

          {!root && <Section title="Commits on this branch" count={log?.length || (branch && !branchUnread ? log?.length : undefined)}>
            {logState !== 'read' && !log ? (
              <p role="status" className={`px-3.5 pb-1.5 ${textRole.help}`}>{logState === 'failed' ? 'Couldn’t read this branch’s commits.' : 'Reading commits…'}</p>
            ) : (log ?? []).length === 0 ? (
              <p role="status" className={`px-3.5 pb-1.5 ${textRole.help}`}>
                {!branch ? 'Reading commits…'
                  : branchUnread || branch.ahead ? 'Couldn’t list this branch’s commits.'
                    : `No commits since it left ${base}.`}
              </p>
            ) : (
              <ul className="flex flex-col">
                {(log ?? []).map((c) => {
                  const sel = focus.kind === 'commit' && focus.hash === c.hash;
                  return (
                    <li key={c.hash}>
                      <button
                        type="button"
                        onClick={() => {
                          setFocus(sel ? { kind: 'branch' } : { kind: 'commit', hash: c.hash, subject: c.subject, shortHash: c.shortHash });
                          setPane('files');
                        }}
                        aria-pressed={sel}
                        className={`w-[calc(100%-12px)] mx-1.5 flex flex-col items-start py-[5px] pl-3.5 pr-2.5 rounded-md text-left ${sel ? 'bg-surface-0' : 'hover:bg-surface-0'}`}
                        data-testid="review-commit-row"
                      >
                        <span className={`${textRole.label} truncate w-full`}>{c.subject}</span>
                        <span className={textRole.help}><span className={`font-mono ${textRole.meta}`}>{c.shortHash}</span> · {c.date}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>}
        </div>

        {!root && <div className="flex-shrink-0 border-t border-surface-0 px-3.5 py-2.5 flex flex-col gap-2">
          <div className={`flex items-center gap-2 ${textRole.help}`} data-testid="review-pr-status">{prLine}</div>
          {blocker && <p className={textRole.help} data-testid="review-pr-blocker">{blocker}</p>}
          {!blocker && pr && !pr.github && (
            <p className={textRole.help} data-testid="review-pr-not-github">
              {pr.remote ?? 'This remote'} isn&apos;t on GitHub. Push here, then open the pull request on your git host.
            </p>
          )}
          <div className="flex gap-1.5">
            {offerPr && (
              <Button kind="primary" className="flex-1" disabled={busy !== null || receipt.blocked} onClick={() => { void openPr(); }} data-testid="review-open-pr">
                {prButton}
              </Button>
            )}
            <Button
              kind={offerPr ? 'ghost' : 'primary'}
              className={offerPr ? '' : 'flex-1'}
              disabled={busy !== null || !canPush}
              onClick={() => { void run('push', () => git.pushBranch()); }}
              data-testid="review-push"
            >
              Push
            </Button>
          </div>
          <Result result={results.pr ?? results.push ?? null} />
        </div>}
      </div>

      <div className={`${pane === 'files' ? 'flex' : 'hidden @min-[660px]:flex'} flex-1 min-w-0 flex-col min-h-0`} data-testid="review-files-pane">
        <div className={`h-8 flex-shrink-0 flex items-center gap-2.5 pl-4 pr-3 border-b border-surface-0 ${textRole.help} whitespace-nowrap`}>
          {focus.kind === 'commit' ? (
            <>
              <span className={`${textRole.emphasis} text-ctp-text truncate`}>{focus.subject}</span>
              <span className={`font-mono ${textRole.meta}`}>{focus.shortHash}</span>
              <button type="button" className="ml-auto text-ctp-accent hover:underline" onClick={() => setFocus({ kind: 'branch' })}>Everything on this branch</button>
            </>
          ) : (
            <>
              <span className="inline-flex gap-0.5 p-0.5 rounded-[7px] bg-ctp-crust" role="group" aria-label="Files to review">
                {(['branch', 'uncommitted'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={focus.kind === k}
                    onClick={() => setFocus({ kind: k })}
                    disabled={k === 'uncommitted' && uncommitted.length === 0}
                    className={`h-5 px-[9px] rounded-[5px] ${textRole.compact} disabled:opacity-40 ${focus.kind === k ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext0 hover:text-ctp-text'}`}
                  >
                    {k === 'branch' ? (root ? 'Agent branches' : `Everything vs ${base}`) : 'Uncommitted'}
                  </button>
                ))}
              </span>
              {!showAside && (added > 0 || removed > 0) && <PlusMinus added={added} removed={removed} />}
              {!showAside && (filesKnown || filesReading) && <span className="ml-auto">{filesReading ? 'Reading…' : `${shown.length} ${shown.length === 1 ? 'file' : 'files'}`}</span>}
            </>
          )}
        </div>
        {showAside ? <div className="flex-1 min-h-0 overflow-y-auto">{root?.aside}</div> : <div className="flex-1 min-h-0 overflow-y-auto px-2.5 py-2.5 flex flex-col gap-2.5" data-testid="review-files">
          {commitUnreadable && (
            <p className={textRole.error} role="alert">Couldn’t read this commit’s files.</p>
          )}
          {filesReading && <p role="status" className={textRole.help}>{commitReading ? 'Reading this commit…' : 'Reading changes…'}</p>}
          {focus.kind === 'uncommitted' && info?.statusError && <GitStatusReadError reason={info.statusError} onRetry={reloadInfo} />}
          {focus.kind === 'branch' && branchUnread && (
            <div role="alert" className={textRole.error}>
              <p>{BRANCH_READ_FAILED_MESSAGE}</p>
              <button type="button" className="mt-1 underline" onClick={refresh}>Retry</button>
            </div>
          )}
          {shown.length === 0 && !commitUnreadable && !filesReading && !(focus.kind === 'uncommitted' && info?.statusError) && !(focus.kind === 'branch' && branchUnread) && (
            <p className={textRole.help}>
              {focus.kind === 'uncommitted' ? 'Nothing uncommitted.' : branch && !branch.available ? 'Changes need the agent to work in a git repository.' : `Nothing changed on this branch since it left ${base}.`}
            </p>
          )}
          {shown.map((f) => {
            const unc = focus.kind === 'uncommitted' ? stagedByPath.get(f.path) : undefined;
            return (
              <FileBlock
                key={`${focus.kind}:${focus.kind === 'commit' ? focus.hash : ''}:${f.path}`}
                file={f}
                version={`${String(refreshKey)}:${reloads}:${branch?.mergeBase ?? ''}:${f.additions}/${f.deletions}:${unc?.staged ? 's' : ''}:${unc?.status ?? ''}`}
                loadDiff={loader}
                staged={unc ? unc.staged : undefined}
                onDiscard={unc ? async () => {
                  return await run('discard', () => git.discard(f.path, unc.untracked))
                    ?? { ok: false, message: 'Check the original operation outcome before trying again.' };
                } : undefined}
              />
            );
          })}
        </div>}
      </div>
      </fieldset>
      </div>
    </div>
  );
}
