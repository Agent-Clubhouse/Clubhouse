import { useMemo, useState, type ReactNode } from 'react';
import type { ToolCallContent } from '../../../../shared/chat';
import type { ToolCallItem } from '../../../stores/chatStore';
import { ChevronDown, ChevronRight, EditIcon } from './icons';
import { diffLines, diffStats, shortName, type DiffLine } from './view-model';

const CARD_HEADER = 'flex items-center gap-2 h-[34px] px-3 text-[12.5px] text-ctp-overlay1 min-w-0';

/**
 * A card header that toggles the body when `onToggle` is given, and is static
 * otherwise. `indent` keeps a static row aligned with its collapsible neighbours.
 */
export function CardHeader({ open, onToggle, label, indent, children }: { open: boolean; onToggle?: () => void; label: string; indent?: boolean; children: ReactNode }) {
  const border = open ? 'border-b border-surface-0' : '';
  if (!onToggle) return <div className={`${CARD_HEADER} ${border}`}>{indent && <span className="w-3.5 flex-shrink-0" aria-hidden="true" />}{children}</div>;
  return (
    <button type="button" className={`${CARD_HEADER} ${border} w-full text-left hover:text-ctp-subtext0`} onClick={onToggle} aria-expanded={open} aria-label={label}>
      {open ? <ChevronDown className="text-ctp-overlay0 flex-shrink-0" /> : <ChevronRight className="text-ctp-overlay0 flex-shrink-0" />}
      {children}
    </button>
  );
}

function DiffBody({ lines }: { lines: DiffLine[] }) {
  return (
    <div className="font-mono text-[11.5px] leading-[1.65] py-1 overflow-x-auto">
      {lines.map((l, i) => (
        l.type === 'hunk'
          ? <div key={i} className="px-3 text-ctp-muted-text">{l.text}</div>
          : (
            <div
              key={i}
              className={`flex gap-2 px-3 whitespace-pre ${l.type === 'add' ? 'bg-ctp-success/10 text-ctp-success' : l.type === 'del' ? 'bg-ctp-error/10 text-ctp-error' : 'text-ctp-subtext0'}`}
              data-diff={l.type}
            >
              <span className="w-7 text-right text-ctp-emphasis flex-shrink-0 select-none">{l.type === 'del' ? l.oldNo : l.newNo}</span>
              <span className="w-2.5 flex-shrink-0 select-none">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</span>
              <span>{l.text}</span>
            </div>
          )
      ))}
    </div>
  );
}

/** Lines shown before "Show all" on a long diff. */
const DIFF_PREVIEW_LINES = 40;

/**
 * A file edit. In the transcript it collapses to its header (pass `open` and
 * `onToggle`); elsewhere (Changes, review, run insets) it is always open.
 */
export function DiffCard({ diff, line, status, awaitingApproval = false, open = true, onToggle, previewLines = DIFF_PREVIEW_LINES }: {
  diff: Extract<ToolCallContent, { type: 'diff' }>;
  line?: number;
  status?: ToolCallItem['status'];
  /** Its tool call has a permission request waiting for an answer. */
  awaitingApproval?: boolean;
  open?: boolean;
  onToggle?: () => void;
  /** Lines shown before "Show all". */
  previewLines?: number;
}) {
  const lines = useMemo(() => diffLines(diff, line), [diff, line]);
  const { added, removed } = useMemo(() => diffStats(lines), [lines]);
  const [expanded, setExpanded] = useState(false);
  const created = diff.oldText === undefined && !diff.unifiedDiff;
  const deleted = diff.newText === undefined && !diff.unifiedDiff && diff.oldText !== undefined;
  const shown = expanded ? lines : lines.slice(0, previewLines);
  return (
    <div className="border border-surface-0 rounded-lg overflow-hidden bg-ctp-mantle" data-testid="chat-diff-card" data-open={open}>
      <CardHeader open={open} onToggle={onToggle} label={`${open ? 'Collapse' : 'Expand'} edit of ${shortName(diff.path)}`}>
        <EditIcon />
        {(created || deleted) && <span className="text-ctp-subtext0">{created ? 'Created' : 'Deleted'}</span>}
        <span className="font-mono text-[11.5px] text-ctp-text truncate min-w-0" title={diff.path}>{diff.path}</span>
        <span className="font-mono text-[11.5px] text-ctp-success">+{added}</span>
        <span className="font-mono text-[11.5px] text-ctp-error">−{removed}</span>
        {awaitingApproval && <span className="ml-auto text-[11.5px] text-ctp-warning">waiting for approval</span>}
        {status === 'failed' && <span className="ml-auto text-[11.5px] text-ctp-error">failed</span>}
      </CardHeader>
      {open && <DiffBody lines={shown} />}
      {open && lines.length > previewLines && (
        <button type="button" className="w-full text-[11.5px] text-ctp-secondary-text hover:text-ctp-text py-1 border-t border-surface-0" onClick={() => setExpanded((e) => !e)}>
          {expanded ? 'Show less' : `Show all ${lines.length} lines`}
        </button>
      )}
    </div>
  );
}
