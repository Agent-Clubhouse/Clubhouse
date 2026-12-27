import { textRole } from '../../../components/typography';
import { Button } from '../../../components/Button';
import { joinNames } from '../../../../shared/join-names';
import type { SaveBarState } from './useSaveBar';

export function SaveBar({ bar, isRunning }: {
  bar: Pick<SaveBarState, 'names' | 'saving' | 'saveAll' | 'discard'>;
  /** A running agent's edits wait until it sleeps. */
  isRunning: boolean;
}) {
  if (bar.names.length === 0) return null;
  return (
    <div
      data-testid="agent-settings-save-bar"
      className={`h-12 flex-shrink-0 flex items-center gap-2 pl-10 pr-6 border-t border-surface-0 bg-ctp-mantle ${textRole.body}`}
    >
      <span className="w-2 h-2 rounded-full flex-shrink-0 bg-ctp-warning" aria-hidden="true" />
      <span className="text-ctp-text truncate">Unsaved changes to {joinNames(bar.names)}</span>
      <div className="ml-auto flex items-center gap-1.5">
        <Button kind="quiet" onClick={bar.discard} disabled={bar.saving}>
          Discard
        </Button>
        <Button kind="primary" onClick={bar.saveAll} disabled={bar.saving || isRunning} title={isRunning ? 'Put the agent to sleep to change this' : undefined}>
          {bar.saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </div>
  );
}
