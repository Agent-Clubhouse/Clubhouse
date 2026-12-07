import { useState } from 'react';
import type { McpCatalogArg, McpCatalogEntryWithState } from '../../../../shared/types';
import { Button } from '../../../components/Button';
import { inputClass, SectionHeading } from '../agentSettingsUi';
import { SaveErrorLine } from './SaveErrorLine';
import type { LaunchWrapperSettings } from './useLaunchWrapper';

/** Catalog diff states as plain colored words (#2015). */
const MCP_STATE_WORD: Partial<Record<McpCatalogEntryWithState['state'], { word: string; className: string }>> = {
  new: { word: 'new', className: 'text-ctp-success' },
  changed: { word: 'changed', className: 'text-ctp-warning' },
  removed: { word: 'removed', className: 'text-ctp-error' },
};

function McpConfigRow({
  entry,
  checked,
  configs,
  disabled,
  onToggle,
  onConfigChange,
}: {
  entry: McpCatalogEntryWithState;
  checked: boolean;
  configs: Record<string, string>;
  disabled?: boolean;
  onToggle: () => void;
  onConfigChange: (flag: string, value: string) => void;
}) {
  const hasArgs = entry.args && entry.args.length > 0;
  const [expanded, setExpanded] = useState(false);
  const isRemoved = entry.state === 'removed';
  const stateWord = MCP_STATE_WORD[entry.state];

  // Detect boolean flags by description heuristic: render them as toggles, not text inputs.
  const isBooleanFlag = (a: McpCatalogArg) =>
    !a.description || /^(enable|disable|force|use)\b/i.test(a.description);
  const booleanArgs = (entry.args || []).filter(isBooleanFlag);
  const textArgs = (entry.args || []).filter((a) => !isBooleanFlag(a));

  return (
    <div className="border-t border-surface-0">
      <div className={`h-[30px] flex items-center gap-2 ${isRemoved ? 'opacity-70' : ''}`}>
        <label className="flex items-center gap-2 flex-1 cursor-pointer min-w-0" title={entry.description}>
          <input
            type="checkbox"
            checked={checked}
            onChange={onToggle}
            disabled={disabled}
            className="w-3.5 h-3.5 rounded accent-ctp-accent shrink-0"
          />
          <span className="text-[13px] text-ctp-text truncate">{entry.name}</span>
          {stateWord && <span className={`text-xs ${stateWord.className}`}>{stateWord.word}</span>}
        </label>
        {hasArgs && (
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            aria-label={`Parameters for ${entry.name}`}
            className="w-7 h-7 rounded-md flex items-center justify-center text-ctp-overlay1 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
              className={`transition-transform ${expanded ? 'rotate-180' : ''}`}>
              <path d="M6 9l6 6 6-6" />
            </svg>
          </button>
        )}
      </div>
      {expanded && hasArgs && (
        <div className="ml-6 mb-2 space-y-1.5">
          {textArgs.map((arg) => (
            <div key={arg.name} className="flex items-center gap-2">
              <span className="text-xs text-ctp-overlay1 font-mono w-28 text-right shrink-0 flex items-center justify-end gap-1">
                {arg.required && <span className="w-1 h-1 rounded-full bg-ctp-warning inline-block" role="img" aria-label="Required" />}
                {arg.name.replace(/^--/, '')}
              </span>
              <input
                type="text"
                value={configs[arg.name] || ''}
                onChange={(e) => onConfigChange(arg.name, e.target.value)}
                placeholder={arg.description || ''}
                disabled={disabled}
                className={`flex-1 ${inputClass}`}
              />
            </div>
          ))}
          {booleanArgs.length > 0 && (
            <div className="flex flex-col">
              {booleanArgs.map((arg) => (
                <label key={arg.name} className="h-7 flex items-center gap-2 text-xs text-ctp-subtext1 cursor-pointer" title={arg.description || undefined}>
                  <input
                    type="checkbox"
                    checked={configs[arg.name] === 'true'}
                    onChange={(e) => onConfigChange(arg.name, e.target.checked ? 'true' : '')}
                    disabled={disabled}
                    className="w-3.5 h-3.5 rounded accent-ctp-accent shrink-0"
                  />
                  <span className="font-mono">{arg.name.replace(/^--/, '')}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The launch wrapper's servers for this agent; nothing without a catalog, unless it couldn't be read. */
export function LaunchWrapperSection({ wrapper, disabled }: { wrapper: LaunchWrapperSettings; disabled: boolean }) {
  if (!wrapper.loaded || (wrapper.catalog.length === 0 && !wrapper.readError)) return null;
  return (
    <div data-testid="agent-settings-launch-wrapper">
      <SectionHeading title="Launch wrapper" />
      <p className="text-xs text-ctp-overlay1 mb-2">
        Servers the launch wrapper adds when this agent starts. Expand one to set its parameters.
      </p>
      {wrapper.readError && (
        <p role="alert" className="text-xs text-ctp-error mb-2 flex items-center gap-2">
          Couldn&apos;t read launch wrapper settings.
          <Button kind="quiet" onClick={wrapper.reload}>Read again</Button>
        </p>
      )}
      {wrapper.catalog.map((entry) => (
        <McpConfigRow
          key={entry.id}
          entry={{ ...entry, state: 'stable' as const }}
          checked={wrapper.ids.includes(entry.id)}
          configs={wrapper.configs[entry.id] || {}}
          disabled={disabled || !wrapper.writable}
          onToggle={() => wrapper.toggle(entry.id)}
          onConfigChange={(flag, value) => wrapper.setParameter(entry.id, flag, value)}
        />
      ))}
      <SaveErrorLine status={wrapper.idsStatus} />
      <SaveErrorLine status={wrapper.configsStatus} />
    </div>
  );
}
