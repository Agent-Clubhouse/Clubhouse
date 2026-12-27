import { textRole } from '../../../components/typography';
import { Button } from '../../../components/Button';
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
    <div data-testid="agent-settings-running" className={`h-10 mb-2 flex items-center gap-2 border-b border-surface-0 ${textRole.body}`}>
      <span className="w-2 h-2 rounded-full flex-shrink-0 bg-ctp-success" aria-hidden="true" />
      <span className="text-ctp-text">Working</span>
      <span className={`${textRole.help} truncate`}>{managed ? 'Put the agent to sleep to change its name or CLI. Other changes apply when it restarts.' : 'Put the agent to sleep to change these settings.'}</span>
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
