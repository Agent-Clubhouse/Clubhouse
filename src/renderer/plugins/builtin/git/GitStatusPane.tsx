/**
 * The Staged / Changes / Untracked file sections shared by the Git tab and the
 * Git canvas card (#5457): how a status splits into them, how they render in
 * each host, and when a status poll may drop the selected file.
 *
 * The two hosts keep their own markup: the tab has row and bulk actions, the
 * card has accessible file buttons and test ids.
 */
import React, { useEffect, useRef } from 'react';
import type { GitInfo, GitStatusFile } from '../../../../shared/types';
import { evaluateSelectionPersistence } from './selection';
import { statusInfo, TAB_STATUS_COLORS } from './status-info';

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

interface CommonProps {
  staged: GitStatusFile[];
  unstaged: GitStatusFile[];
  untracked: GitStatusFile[];
  selectedFile: string | null;
  onSelect: (path: string) => void;
  /** Called with the host's own section key. */
  onToggle: (sectionKey: string) => void;
}

interface TabProps extends CommonProps {
  host: 'tab';
  /** Keyed `staged`, `unstaged`, `untracked`; a section is open unless false. */
  expandedSections: Record<string, boolean>;
  onStage: (path: string) => void;
  onUnstage: (path: string) => void;
  onStageAll: () => void;
  onUnstageAll: () => void;
}

interface CardProps extends CommonProps {
  host: 'card';
  /** Keyed `staged`, `changes`, `untracked`; a section is closed only when true. */
  collapsedSections: Record<string, boolean>;
}

export type GitStatusPaneProps = TabProps | CardProps;

/** Renders no wrapper element, so each host's container holds the sections directly. */
export function GitStatusPane(props: GitStatusPaneProps) {
  const { staged, unstaged, untracked, selectedFile, onSelect, onToggle } = props;

  if (props.host === 'card') {
    const card = { collapsed: props.collapsedSections, selectedFile, onSelect, onToggle };
    return (
      <>
        <CardSection title="Staged" sectionKey="staged" files={staged} {...card} />
        <CardSection title="Changes" sectionKey="changes" files={unstaged} {...card} />
        <CardSection title="Untracked" sectionKey="untracked" files={untracked} {...card} />
      </>
    );
  }

  const tab = { expandedSections: props.expandedSections, selectedFile, onSelect, onToggle };
  const stageable = unstaged.length > 0 || untracked.length > 0;
  const bulkButton = 'text-xs px-2 py-0.5 rounded bg-surface-0 text-ctp-subtext0 hover:text-ctp-text transition-colors';
  return (
    <>
      <TabSection title="Staged" sectionKey="staged" files={staged} actionLabel="Unstage" actionGlyph="−" onAction={props.onUnstage} {...tab} />
      <TabSection title="Changes" sectionKey="unstaged" files={unstaged} actionLabel="Stage" actionGlyph="+" onAction={props.onStage} {...tab} />
      <TabSection title="Untracked" sectionKey="untracked" files={untracked} actionLabel="Stage" actionGlyph="+" onAction={props.onStage} {...tab} />
      {(staged.length > 0 || stageable) && (
        <div className="px-3 py-1 flex gap-1 border-b border-surface-0">
          {stageable && <button className={bulkButton} onClick={props.onStageAll}>Stage All</button>}
          {staged.length > 0 && <button className={bulkButton} onClick={props.onUnstageAll}>Unstage All</button>}
        </div>
      )}
    </>
  );
}

function splitPath(path: string): { name: string; dir: string } {
  return {
    name: path.split('/').pop() || path,
    dir: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
  };
}

interface SectionProps {
  title: string;
  sectionKey: string;
  files: GitStatusFile[];
  selectedFile: string | null;
  onSelect: (path: string) => void;
  onToggle: (sectionKey: string) => void;
}

interface TabSectionProps extends SectionProps {
  expandedSections: Record<string, boolean>;
  actionLabel: 'Stage' | 'Unstage';
  actionGlyph: string;
  onAction: (path: string) => void;
}

function TabSection({ title, sectionKey, files, expandedSections, selectedFile, onSelect, onToggle, actionLabel, actionGlyph, onAction }: TabSectionProps) {
  if (files.length === 0) return null;
  const expanded = expandedSections[sectionKey] !== false;
  return (
    <>
      <button
        className="w-full flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-ctp-subtext0 uppercase tracking-wider border-b border-surface-0 hover:bg-surface-0"
        onClick={() => onToggle(sectionKey)}
      >
        <span className={`transition-transform ${expanded ? 'rotate-90' : ''}`}>▸</span>
        {`${title} (${files.length})`}
      </button>
      {expanded && (
        <div className="border-b border-surface-0">
          {files.map((file) => {
            const info = statusInfo(file.status, TAB_STATUS_COLORS);
            const { name, dir } = splitPath(file.path);
            return (
              <div
                key={file.path}
                className={`flex items-center gap-1 px-3 py-1 cursor-pointer transition-colors ${
                  selectedFile === file.path ? 'bg-surface-1' : 'hover:bg-surface-0'
                }`}
                onClick={() => onSelect(file.path)}
              >
                <span className={`w-3 text-center text-[9px] font-bold flex-shrink-0 ${info.color}`}>{info.short}</span>
                <div className="flex-1 min-w-0">
                  <div className="text-[11px] text-ctp-text truncate">{name}</div>
                  {dir && <div className="text-[8px] text-ctp-overlay0 truncate">{dir}</div>}
                </div>
                <button
                  className="text-[9px] text-ctp-subtext0 hover:text-ctp-text px-1 flex-shrink-0"
                  onClick={(e) => { e.stopPropagation(); onAction(file.path); }}
                  title={actionLabel}
                >
                  {actionGlyph}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

interface CardSectionProps extends SectionProps {
  collapsed: Record<string, boolean>;
}

function CardSection({ title, sectionKey, files, collapsed, selectedFile, onSelect, onToggle }: CardSectionProps) {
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
          {files.map((file) => {
            const info = statusInfo(file.status);
            const { name, dir } = splitPath(file.path);
            return (
              <li key={file.path}>
                <button
                  className={`w-full h-[30px] flex items-center gap-2 px-1.5 rounded-md text-left ${
                    selectedFile === file.path ? 'bg-surface-0' : 'hover:bg-surface-0'
                  }`}
                  onClick={() => onSelect(file.path)}
                  aria-current={selectedFile === file.path || undefined}
                  data-testid={`file-${file.path}`}
                >
                  <span className={`w-3 text-center text-xs font-mono flex-shrink-0 ${info.color}`} aria-hidden="true">{info.short}</span>
                  <span className="sr-only">{info.label}</span>
                  <span className="text-[13px] text-ctp-text truncate min-w-0">{name}</span>
                  {dir && <span className="text-xs text-ctp-overlay1 truncate min-w-0">{dir}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
