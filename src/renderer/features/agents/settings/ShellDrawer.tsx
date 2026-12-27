import { useEffect, useLayoutEffect, useState } from 'react';
import { textRole } from '../../../components/typography';
import { useAgentSettingsPages } from '../agentSettingsPages';
import { UtilityTerminal } from '../UtilityTerminal';

/**
 * Shell in worktree: the sidebar row opens it. It starts closed for each agent, and once opened for one
 * its terminal stays mounted while collapsed.
 */
export function ShellDrawer({ agentId, worktreePath, label }: {
  agentId: string;
  worktreePath: string;
  /** The folder as the row names it. */
  label: string;
}) {
  const open = useAgentSettingsPages((s) => s.shellOpen);
  const setOpen = useAgentSettingsPages((s) => s.setShellOpen);
  /** The agent whose shell was opened here: only its terminal is mounted, as mounting starts a shell. */
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  // The open flag outlives the view, so it may still be another agent's. It's cleared
  // in a layout effect, before the effect below can act on it.
  useLayoutEffect(() => {
    setOpen(false);
    setOpenedFor(null);
  }, [agentId, setOpen]);
  useEffect(() => {
    // Read from the store: `open` here can be from before it was cleared.
    if (open && useAgentSettingsPages.getState().shellOpen) setOpenedFor(agentId);
  }, [open, agentId]);
  // The sidebar row opens it, so its own row only shows while open.
  return (
    <div
      data-testid="agent-settings-shell"
      className={`flex flex-col border-t border-surface-0 ${open ? 'flex-[1] min-h-0' : 'hidden'}`}
    >
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className={`h-[30px] flex-shrink-0 w-full px-4 flex items-center gap-2 ${textRole.caption} hover:bg-surface-0 cursor-pointer`}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="text-ctp-overlay1 flex-shrink-0">
          <path d="M4 17l6-6-6-6" /><path d="M12 19h8" />
        </svg>
        <span className="flex-shrink-0">Shell in worktree</span>
        <span className="font-mono text-ctp-overlay1 truncate">{label}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
          className={`ml-auto flex-shrink-0 transition-transform ${open ? '' : 'rotate-180'}`}>
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      <div className={open ? 'flex-1 min-h-0' : 'h-0 overflow-hidden'}>
        {openedFor === agentId && <UtilityTerminal agentId={agentId} worktreePath={worktreePath} />}
      </div>
    </div>
  );
}
