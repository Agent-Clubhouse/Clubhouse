import { PluginTabIcon } from './PluginTabIcon';
import type { LegacyPluginTab } from './pluginTabSurfaces';
import type { ReactNode } from 'react';
import { moveListFocus } from '../components/layers';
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
export function AgentPanelRail({ state, onToggle, pluginTabs = [], allowedSurfaces, preview }: {
  state: AgentPanelState; onToggle: (surface: PanelSurface) => void; pluginTabs?: LegacyPluginTab[]; allowedSurfaces?: readonly PanelSurface[];
  /** The open file preview, if any: its item hides and shows it without closing it. */
  preview?: { shown: boolean; onToggle: () => void };
}) {
  const core = PANEL_SURFACES.filter(surface => !allowedSurfaces || allowedSurfaces.includes(surface));
  const tabs = allowedSurfaces ? [] : pluginTabs;
  const button = (surface: PanelSurface, label: string, icon: ReactNode, pluginId?: string) => {
    const pressed = state.open && state.surface === surface;
    return (
      <Tooltip key={surface} content={label} side="left"
        shortcutAction={pluginId ? undefined : `panel-surface-${PANEL_SURFACES.findIndex(item => item === surface) + 1}`}>
        <button type="button" aria-label={label} aria-pressed={pressed} aria-controls="agent-panel"
          data-plugin-surface={pluginId} data-testid={pluginId ? `agent-panel-rail-plugin-${pluginId}` : undefined}
          onClick={() => onToggle(surface)}
          className={`focus-ring-inset relative w-full h-10 flex-shrink-0 flex items-center justify-center [&_svg]:w-[18px] [&_svg]:h-[18px] ${pressed ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext0 hover:bg-surface-0'}`}>
          {icon}
          {state.changed[surface] && <span className="absolute right-1 top-1 text-xs leading-none" aria-label="New activity">●</span>}
        </button>
      </Tooltip>
    );
  };
  return <div id="agent-panel-rail" role="toolbar" aria-label="Agent panel surfaces" aria-orientation="vertical" data-testid="agent-panel-rail"
    className="w-[40px] flex-shrink-0 border-l border-surface-0 bg-ctp-mantle flex flex-col items-stretch overflow-y-auto"
    onKeyDown={event => {
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
      if (buttons.length) moveListFocus(event, buttons);
    }}>
    {core.map(surface => button(surface, SURFACE_LABELS[surface],
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{paths[surface]}</svg>))}
    {preview && <Tooltip content="File preview" side="left">
      <button type="button" aria-label="File preview" aria-pressed={preview.shown} aria-controls="file-preview-panel" data-file-preview-toggle=""
        onClick={preview.onToggle}
        className={`focus-ring-inset relative w-full h-10 flex-shrink-0 flex items-center justify-center ${preview.shown ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext0 hover:bg-surface-0'}`}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>
      </button>
    </Tooltip>}
    {core.length > 0 && tabs.length > 0 && <div role="separator" data-testid="agent-panel-plugin-divider" className="mx-2 my-1 border-t border-surface-1" />}
    {tabs.map(tab => button(`plugin:${tab.id}`, tab.label, <PluginTabIcon icon={tab.icon} size={18} />, tab.id))}
  </div>;
}
