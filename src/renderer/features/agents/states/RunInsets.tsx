import { useEffect, useState } from 'react';
import { readThen } from '../../../hooks/useRead';
import { DiffCard } from '../chat/ToolBlocks';
import { TranscriptViewer } from '../TranscriptViewer';
import { textRole } from '../../../components/typography';
import { Button } from '../../../components/Button';
import { createRunGit } from './run-git';
import type { RunTarget } from './useDiffStats';

/**
 * Inline diff of one changed file, shown above the activity: the run's base
 * sha (or HEAD without one) against the working tree, the same span the diff
 * sizes count, so commits the run made show up.
 */
export function FileDiffInset({ cwd, path, base, target, onClose }: { cwd: string; path: string; base?: string; target?: RunTarget; onClose: () => void }) {
  const projectId = target?.projectId;
  const agentId = target?.agentId;
  const [diff, setDiff] = useState<{ original: string; modified: string } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setDiff(null);
    setFailed(false);
    // A thrown target (a malformed remote ID) fails like an unreadable file.
    return readThen<{ original: string; modified: string }>(() => createRunGit(cwd, projectId, agentId).diff(path, false, base), setDiff, () => setFailed(true));
  }, [cwd, path, base, projectId, agentId]);

  return (
    <section aria-label={`Changes in ${path}`} data-testid="run-file-diff">
      <div className={`h-7 flex items-center gap-2 ${textRole.compact}`}>
        <span className={`${textRole.subheading} text-ctp-overlay1`}>Changes</span>
        <Button kind="quiet" className="ml-auto" onClick={onClose}>Close</Button>
      </div>
      {failed ? (
        <p className={`py-1 ${textRole.help}`}>Couldn&apos;t read the changes for {path}.</p>
      ) : diff ? (
        <DiffCard diff={{ type: 'diff', path, oldText: diff.original || undefined, newText: diff.modified || undefined }} />
      ) : (
        <p className={`py-1 ${textRole.help}`}>Loading…</p>
      )}
    </section>
  );
}

/** The raw transcript, for the Transcript toolbar button. */
export function TranscriptInset({ agentId, onClose }: { agentId: string; onClose: () => void }) {
  return (
    <section aria-label="Transcript" data-testid="run-transcript">
      <div className={`h-7 flex items-center gap-2 ${textRole.compact}`}>
        <span className={`${textRole.subheading} text-ctp-overlay1`}>Transcript</span>
        <Button kind="quiet" className="ml-auto" onClick={onClose}>Close</Button>
      </div>
      <div className="h-[420px] border border-surface-0 rounded-lg overflow-hidden bg-ctp-mantle">
        <TranscriptViewer agentId={agentId} />
      </div>
    </section>
  );
}

export function TerminalIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9l3 3-3 3M12 15h5" />
    </svg>
  );
}

export function DiffIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v8M8 7h8M8 17h8" /><rect x="3" y="3" width="18" height="18" rx="2" />
    </svg>
  );
}

export function StopIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
  );
}

/** What is open beside a run, its transcript or one changed file: the button for it, and what RunMonitor needs to show it. */
export function useRunInset({ agentId, cwd, base, target }: {
  agentId: string; cwd: string | undefined; base: string | undefined; target: RunTarget;
}) {
  const [inset, setInset] = useState<{ kind: 'transcript' } | { kind: 'file'; path: string } | null>(null);
  const transcript = inset?.kind === 'transcript';
  const file = inset?.kind === 'file' ? inset.path : null;
  const openFile = (path: string) => setInset({ kind: 'file', path });
  const close = () => setInset(null);
  return {
    openFile,
    transcriptButton: (
      <Button kind="quiet" icon={<TerminalIcon />} aria-pressed={transcript} onClick={() => setInset(transcript ? null : { kind: 'transcript' })} data-testid="run-transcript-button">
        Transcript
      </Button>
    ),
    monitor: {
      selectedFile: file,
      onSelectFile: cwd ? (path: string) => (file === path ? close() : openFile(path)) : undefined,
      inset: transcript
        ? <TranscriptInset agentId={agentId} onClose={close} />
        : file !== null && cwd
          ? <FileDiffInset cwd={cwd} path={file} base={base} target={target} onClose={close} />
          : undefined,
    },
  };
}
