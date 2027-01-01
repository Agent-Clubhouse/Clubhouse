/**
 * The helper header (#2232, decided 18 October): a helper's view is a normal
 * agent view, in chat or terminal, with this one line under the toolbar
 * naming its orchestrator, with a link to it. A disposable helper gets a
 * quiet note that its orchestrator may dispose of it. An orchestrator in
 * another project (#2514) is named with its project, and the link switches to
 * it. Renders nothing for an agent without a parent.
 */

import { useState } from 'react';
import { textRole } from '../../../components/typography';
import type { Agent } from '../../../../shared/types';
import { describeRouting, type HelperRouting } from '../../../../shared/helper-routing';
import { useAgentStore } from '../../../stores/agentStore';
import { useProjectPath } from '../details/agentDetailsHelpers';
import { AgentAvatar } from '../AgentAvatar';
import { openAgent, useHelperLink } from './orchestration-hooks';
import { useParentProjectName } from './cross-project';

export function HelperHeader({ agent }: { agent: Agent }) {
  const projectPath = useProjectPath(agent.projectId);
  const link = useHelperLink(agent, projectPath);
  const parent = useAgentStore((s) => (link ? s.agents[link.parentAgentId] : undefined));
  const iconUrl = useAgentStore((s) => (parent ? s.agentIcons[parent.id] : undefined));
  const parentProject = useParentProjectName({ parentProjectPath: link?.parentProjectPath, parentProjectId: agent.parentProjectId });
  if (!link) return null;
  return (
    <div
      className={`h-7 flex-shrink-0 flex items-center gap-1.5 pl-3.5 pr-3 border-b border-surface-0 bg-ctp-base ${textRole.help} min-w-0`}
      data-testid="helper-header"
    >
      <span className="flex-shrink-0">Helper of</span>
      {parent ? (
        <button
          type="button"
          onClick={() => openAgent(parent.projectId, parent.id)}
          className="flex items-center gap-1.5 min-w-0 text-ctp-accent hover:underline cursor-pointer"
          data-testid="helper-header-parent"
        >
          <AgentAvatar agent={parent} size="2xs" iconUrl={iconUrl} />
          <span className="truncate">{parent.name}</span>
        </button>
      ) : (
        <span className="text-ctp-subtext1" data-testid="helper-header-parent-missing">an agent that’s no longer here</span>
      )}
      {parentProject && (
        <span className="min-w-0 truncate" data-testid="helper-header-parent-project">in {parentProject}</span>
      )}
      {link.disposable && parent && (
        <span className="min-w-0 truncate" data-testid="helper-header-disposable">
          · {parent.name} may delete it when the work is done
        </span>
      )}
      {link.routing && <RoutingLine routing={link.routing} />}
    </div>
  );
}

/** What the helper runs on and why. Auto's plan-limit margin and any rule sit behind a button. */
function RoutingLine({ routing }: { routing: HelperRouting }) {
  const [open, setOpen] = useState(false);
  const { autoBudget, appliedRule } = routing;
  const reserve = autoBudget?.retainedPercent;
  const line = describeRouting({ ...routing, autoBudget: undefined, appliedRule: undefined });
  return (
    <>
      <span className="min-w-0 truncate" title={line} data-testid="helper-header-routing">
        · {line}{routing.warning && ` ${routing.warning.message}`}
      </span>
      {(reserve !== undefined || appliedRule) && (
        <span className="relative flex-shrink-0">
          <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
            onKeyDown={(e) => { if (e.key === 'Escape' && open) { e.preventDefault(); setOpen(false); } }}
            className="underline cursor-pointer rounded focus-ring hover:text-ctp-text">
            Limits
          </button>
          {open && (
            <span role="note" className="absolute right-0 top-full z-dropdown mt-1 flex w-72 flex-col gap-1 rounded-md border border-surface-1 bg-ctp-crust p-2 text-ctp-subtext1 shadow-xl whitespace-normal">
              {reserve !== undefined && <span>Auto keeps {reserve}% of the plan limit free when it picks. Running or outside work can still use more. Burn pace wasn’t measured.</span>}
              {appliedRule && <span>Rule {appliedRule.id} preferred {appliedRule.provider} until {new Date(appliedRule.endMs).toLocaleString()}.</span>}
              {appliedRule && (
                <details><summary className="cursor-pointer">Details</summary><span className="font-mono break-all">{new Date(appliedRule.endMs).toISOString()}</span></details>
              )}
            </span>
          )}
        </span>
      )}
    </>
  );
}
