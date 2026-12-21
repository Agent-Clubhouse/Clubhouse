import { sanitizeSvg } from '../utils/sanitize-svg';
import type { LegacyPluginTab } from './pluginTabSurfaces';
import type { ReactNode } from 'react';
import { Tooltip } from '../components/Tooltip';
import { PANEL_SURFACES, type AgentPanelState, type PanelSurface } from './agentPanelStore';

export const SURFACE_LABELS: Record<PanelSurface, string> = { files: 'Files', changes: 'Changes', terminal: 'Terminal', browser: 'Browser', artifacts: 'Artifacts' };
const paths: Record<PanelSurface, ReactNode> = {
  files: <><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v5h4" /></>,
  changes: <><path d="M7 4v16M17 4v16M4 8h6M14 16h6" /><circle cx="17" cy="8" r="3" /><circle cx="7" cy="16" r="3" /></>,
  terminal: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m6 8 4 4-4 4M13 16h5" /></>,
  browser: <><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></>,
  artifacts: <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="m8 9 2 2-2 2m8-4-2 2 2 2M8 17h8" /></>,
};
export function AgentPanelRail({ state, onToggle, pluginSlot, pluginTabs = [], allowedSurfaces }: {
  state: AgentPanelState; onToggle: (surface: PanelSurface) => void; pluginSlot?: ReactNode; pluginTabs?: LegacyPluginTab[]; allowedSurfaces?: readonly PanelSurface[];
}) {
  const tabs: LegacyPluginTab[] = allowedSurfaces ? [] : pluginTabs;
  const slot = allowedSurfaces ? undefined : pluginSlot;
  return <div role="toolbar" aria-label="Agent panel surfaces" aria-orientation="vertical" data-testid="agent-panel-rail"
    className="w-[40px] flex-shrink-0 border-l border-surface-0 bg-ctp-mantle flex flex-col items-stretch"
    onKeyDown={event => {
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length;
      buttons[next].focus();
    }}>
    {PANEL_SURFACES.filter(surface => !allowedSurfaces || allowedSurfaces.includes(surface)).map(surface => <Tooltip key={surface} content={SURFACE_LABELS[surface]} shortcutAction={`panel-surface-${PANEL_SURFACES.indexOf(surface) + 1}`} side="left">
      <button type="button" aria-label={SURFACE_LABELS[surface]} aria-pressed={state.open && state.surface === surface}
        aria-controls="agent-panel" onClick={() => onToggle(surface)}
        className={`relative w-[40px] h-10 flex items-center justify-center focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue ${state.open && state.surface === surface ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext0 hover:bg-surface-0'}`}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{paths[surface]}</svg>
        {state.changed[surface] && <span className="absolute right-1 top-1 text-[12px] leading-none" aria-label="New activity">●</span>}
      </button>
    </Tooltip>)}
    {(tabs.length > 0 || slot) && <div role="separator" data-testid="agent-panel-plugin-divider" className="mx-2 my-1 border-t border-surface-1" />}
    {tabs.map(tab => <Tooltip key={tab.id} content={tab.label} side="left"><button type="button" aria-label={tab.label} aria-controls="agent-panel" aria-pressed={state.open && state.surface === `plugin:${tab.id}`} data-testid={`agent-panel-rail-plugin-${tab.id}`} onClick={() => onToggle(`plugin:${tab.id}`)} className="relative w-[40px] h-10 flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue">{tab.icon ? <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: sanitizeSvg(tab.icon) }} /> : tab.label.slice(0, 1)}{state.changed[`plugin:${tab.id}`] && <span className="absolute right-1 top-1 text-xs" aria-label="New activity">●</span>}</button></Tooltip>)}
    <div data-testid="agent-panel-plugin-slot">{slot}</div>
  </div>;
}
