import type { ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { Button } from '../../../components/Button';
import { AgentAvatar } from '../AgentAvatar';
import { requestCloseAgentSettings } from '../agentSettingsPages';
import { MoonIcon } from '../chat/icons';

export function ReloadButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      kind="quiet"
      onClick={onClick}
      title="Reload from disk"
      aria-label="Reload from disk"
      data-testid="agent-settings-reload"
      icon={(
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 2v6h-6" />
          <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
          <path d="M3 22v-6h6" />
          <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
        </svg>
      )}
    />
  );
}

/** Says a running agent's settings are limited, with Sleep. */
export function RunningLine({ managed, onSleep }: { managed: boolean; onSleep: () => void }) {
  return (
    <div data-testid="agent-settings-running" className="h-10 mb-2 flex items-center gap-2 border-b border-surface-0 text-[13px]">
      <span className="w-2 h-2 rounded-full flex-shrink-0 bg-ctp-success" aria-hidden="true" />
      <span className="text-ctp-text">Working</span>
      <span className="text-xs text-ctp-overlay1 truncate">{managed ? 'Put the agent to sleep to change its name or CLI. Other changes apply when it restarts.' : 'Put the agent to sleep to change these settings.'}</span>
      <Button
        kind="ghost"
        onClick={onSleep}
        className="ml-auto"
        icon={<MoonIcon />}
      >
        Sleep
      </Button>
    </div>
  );
}

/** The classic shell has no breadcrumb, so it keeps a slim header to name the agent and go back. */
export function ClassicHeader({ agent, iconUrl, right }: { agent: Agent; iconUrl: string | undefined; right: ReactNode }) {
  return (
    <div className="h-10 flex items-center gap-2.5 px-4 border-b border-surface-0 flex-shrink-0">
      <button
        type="button"
        onClick={requestCloseAgentSettings}
        className="w-7 h-7 -ml-1.5 rounded-md flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
        title="Back"
        aria-label="Back"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M19 12H5" />
          <path d="M12 19l-7-7 7-7" />
        </svg>
      </button>
      <AgentAvatar agent={agent} size="2xs" iconUrl={iconUrl} />
      <span className="text-[13px] font-medium text-ctp-text truncate">{agent.name}</span>
      <span className="text-xs text-ctp-overlay1">Settings</span>
      <div className="ml-auto">{right}</div>
    </div>
  );
}
