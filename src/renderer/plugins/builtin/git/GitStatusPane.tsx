/**
 * The Staged / Changes / Untracked file sections of the Git canvas card
 * (#5457): how a status splits into them, how they render, and when a status
 * poll may drop the selected file.
 */
import React, { useEffect, useRef } from 'react';
import type { GitInfo, GitStatusFile } from '../../../../shared/types';
import { evaluateSelectionPersistence } from './selection';
import { statusInfo } from './status-info';

export interface PartitionedGitStatus {
  staged: GitStatusFile[];
  unstaged: GitStatusFile[];
  untracked: GitStatusFile[];
  totalChanges: number;
}

export function partitionGitStatus(status: readonly GitStatusFile[]): PartitionedGitStatus {
  const staged = status.filter((f) => f.staged);
  const unstaged = status.filter((f) => !f.staged && f.status !== '??' && f.status !== '?');
  const untracked = status.filter((f) => f.status === '??' || f.status === '?');
  return { staged, unstaged, untracked, totalChanges: staged.length + unstaged.length + untracked.length };
}

/**
 * Calls `onDrop` when the selected file has really left the status. A failed or
 * transient read never does.
 */
export function useGitSelectionPersistence(gitInfo: GitInfo | null, selectedFile: string | null, onDrop: () => void): void {
  // Consecutive polls in which the selected file was absent from a non-empty status.
  const selectionMissesRef = useRef(0);
  // Only a new status or selection counts as a poll, not a new callback.
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  useEffect(() => {
    if (!selectedFile || !gitInfo || gitInfo.statusError) return;
    const { drop, misses } = evaluateSelectionPersistence(gitInfo.status, selectedFile, selectionMissesRef.current);
    selectionMissesRef.current = misses;
    if (drop) onDropRef.current();
  }, [gitInfo, selectedFile]);
}

interface GitStatusPaneProps {
  staged: GitStatusFile[];
  unstaged: GitStatusFile[];
  untracked: GitStatusFile[];
  /** Keyed `staged`, `changes`, `untracked`; a section is closed only when true. */
  collapsedSections: Record<string, boolean>;
  selectedFile: string | null;
  onSelect: (path: string) => void;
  onToggle: (sectionKey: string) => void;
}

/** Renders no wrapper element, so the host's container holds the sections directly. */
export const GitStatusPane = React.memo(function GitStatusPane({ staged, unstaged, untracked, collapsedSections, ...rest }: GitStatusPaneProps) {
  const shared = { collapsed: collapsedSections, ...rest };
  return (
    <>
      <Section title="Staged" sectionKey="staged" files={staged} {...shared} />
      <Section title="Changes" sectionKey="changes" files={unstaged} {...shared} />
      <Section title="Untracked" sectionKey="untracked" files={untracked} {...shared} />
    </>
  );
});

function splitPath(path: string): { name: string; dir: string } {
  return {
    name: path.split('/').pop() || path,
    dir: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
  };
}

const FileRow = React.memo(function FileRow({ path, status, selected, onSelect }: {
  path: string;
  status: string;
  selected: boolean;
  onSelect: (path: string) => void;
}) {
  const info = statusInfo(status);
  const { name, dir } = splitPath(path);
  return (
    <li>
      <button
        className={`w-full h-[30px] flex items-center gap-2 px-1.5 rounded-md text-left ${
          selected ? 'bg-surface-0' : 'hover:bg-surface-0'
        }`}
        onClick={() => onSelect(path)}
        aria-current={selected || undefined}
        data-testid={`file-${path}`}
      >
        <span className={`w-3 text-center text-xs font-mono flex-shrink-0 ${info.color}`} aria-hidden="true">{info.short}</span>
        <span className="sr-only">{info.label}</span>
        <span className="text-[13px] text-ctp-text truncate min-w-0">{name}</span>
        {dir && <span className="text-xs text-ctp-overlay1 truncate min-w-0">{dir}</span>}
      </button>
    </li>
  );
});

interface SectionProps {
  title: string;
  sectionKey: string;
  files: GitStatusFile[];
  collapsed: Record<string, boolean>;
  selectedFile: string | null;
  onSelect: (path: string) => void;
  onToggle: (sectionKey: string) => void;
}

function Section({ title, sectionKey, files, collapsed, selectedFile, onSelect, onToggle }: SectionProps) {
  if (files.length === 0) return null;
  const isCollapsed = collapsed[sectionKey] === true;

  return (
    <div className="px-1.5 py-1">
      <button
        className="w-full h-[30px] flex items-center gap-1.5 px-1.5 rounded-md text-xs text-ctp-overlay1 hover:bg-surface-0"
        onClick={() => onToggle(sectionKey)}
        aria-expanded={!isCollapsed}
        data-testid={`section-${sectionKey}`}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`flex-shrink-0 transition-transform ${isCollapsed ? '' : 'rotate-90'}`}>
          <path d="M9 6l6 6-6 6" />
        </svg>
        <span>{title}</span>
        <span className="ml-auto">{files.length}</span>
      </button>
      {!isCollapsed && (
        <ul>
          {files.map(({ path, status }) => (
            <FileRow key={path} path={path} status={status} selected={selectedFile === path} onSelect={onSelect} />
          ))}
        </ul>
      )}
    </div>
  );
}
