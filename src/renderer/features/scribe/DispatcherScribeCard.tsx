/**
 * Dispatcher Details — Scribe summary card (#4756, docs/scribe.md §8.1).
 *
 * Compact summary card placed beside `DispatcherActionsCard` showing active
 * scribe count, open findings count, and click-through to Scribe in
 * Settings > Dispatcher.
 */

import { formatScribeStatusLabel } from '../../../shared/scribe-ui';
import { Button } from '../../components/Button';
import { CardNote, CardRow, DetailsCard } from '../agents/details/DetailsCard';
import { openDispatcherScribeSettings } from '../dispatcher/dispatcherNav';
import { useScribeOverview } from './useScribeOverview';

function summarizeScribeCard(
  enabled: boolean,
  activeCount: number,
  openFindingsCount: number,
): string {
  if (!enabled) {
    return openFindingsCount > 0
      ? `turned off, ${openFindingsCount} open ${openFindingsCount === 1 ? 'finding' : 'findings'}`
      : 'turned off';
  }
  if (activeCount === 0 && openFindingsCount === 0) return 'none active';
  const activePart = `${activeCount} active`;
  const findingsPart = openFindingsCount === 0
    ? 'no open findings'
    : openFindingsCount === 1
      ? '1 open finding'
      : `${openFindingsCount} open findings`;
  return `${activePart}, ${findingsPart}`;
}

export function DispatcherScribeCard({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { overview, error, reload } = useScribeOverview();

  const summary = overview
    ? summarizeScribeCard(overview.settings.enabled, overview.activeScribesCount, overview.openFindingsCount)
    : error
      ? 'could not load'
      : undefined;

  const activeScribes = overview
    ? overview.scribes.filter((s) => s.status === 'active' || s.status === 'paused')
    : [];

  return (
    <DetailsCard id="scribe" title="Scribe" summary={summary} open={open} onToggle={onToggle}>
      {error && !overview && (
        <CardNote>
          <span role="alert">Could not load Scribe status. {error}</span>{' '}
          <Button kind="ghost" onClick={() => void reload()}>Try again</Button>
        </CardNote>
      )}
      {!overview && !error && <CardNote>Loading Scribe status.</CardNote>}
      {overview && (
        <>
          <CardRow label="Active" testId="dispatcher-scribe-active-count">
            {overview.activeScribesCount}
          </CardRow>
          <CardRow label="Findings" testId="dispatcher-scribe-open-findings-count">
            {overview.openFindingsCount === 0
              ? 'None open'
              : overview.openFindingsCount === 1
                ? '1 open'
                : `${overview.openFindingsCount} open`}
          </CardRow>
          {!overview.settings.enabled && (
            <CardNote>Scribe is turned off. New scribes are blocked and active scribes are paused.</CardNote>
          )}
          {overview.settings.enabled && activeScribes.length === 0 && (
            <CardNote>No active scribes. Start one in Settings or ask the Dispatcher to watch an agent or wave.</CardNote>
          )}
          {activeScribes.length > 0 && (
            <ul className="px-[33px] pr-3.5 py-1 space-y-1" data-testid="dispatcher-scribe-active-list">
              {activeScribes.slice(0, 4).map((item) => (
                <li key={item.id} className="text-xs text-ctp-text flex items-baseline justify-between gap-2">
                  <span className="truncate">{item.title}</span>
                  <span className="flex-shrink-0 text-ctp-overlay1">
                    {overview.settings.enabled ? formatScribeStatusLabel(item.uiStatus) : 'Paused'}
                    {item.openFindingsCount > 0 ? ` · ${item.openFindingsCount} open` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="pr-3.5 pl-[33px] pt-1.5 pb-1">
            <Button
              kind="ghost"
              onClick={openDispatcherScribeSettings}
              data-testid="dispatcher-scribe-open-settings"
            >
              Manage in Settings
            </Button>
          </div>
        </>
      )}
    </DetailsCard>
  );
}
