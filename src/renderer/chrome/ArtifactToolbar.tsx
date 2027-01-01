import { useEffect, useRef, type ReactNode } from 'react';
import { sortArtifactsByRecent, sortVersionsNewestFirst } from '../../shared/agent-artifact-ordering';
import { artifactPanelTitle } from '../../shared/agent-panel-mcp';
import { AGENT_ARTIFACT_REMOTE_DISCLOSURE, type AgentArtifactMetadata, type AgentArtifactPin } from '../../shared/agent-artifact-types';
import { Toggle } from '../components/Toggle';
import type { AgentPanelState } from './agentPanelStore';

export type ArtifactMenu = 'switcher' | 'versions' | 'pins' | 'drafts' | 'security' | 'more';
export interface ArtifactDraftRow { key: string; version: number; reply: boolean; text: string; status: string; available: boolean }
interface Props {
  artifacts: AgentArtifactMetadata[];
  selected?: AgentArtifactMetadata;
  version?: number;
  choose(id: string, version: number): void;
  panel: AgentPanelState;
  patch(change: Partial<AgentPanelState>): void;
  canSplit: boolean;
  overlay: boolean;
  menu: ArtifactMenu | null;
  setMenu(menu: ArtifactMenu | null): void;
  ready: boolean;
  busy: boolean;
  pins: AgentArtifactPin[];
  openPin(id: string): void;
  /** Unsent comments of the selected artifact, on every version. */
  drafts?: readonly ArtifactDraftRow[];
  openDraft?(key: string): void;
  commentMode: boolean;
  toggleComment(): void;
  hasRemoteUrls: boolean;
  blocked: number;
  consent: boolean;
  pending: 'enable' | 'revoke' | null;
  changeConsent(enabled: boolean): void;
}

const icons = {
  down: 'm6 9 6 6 6-6',
  back: 'm15 6-6 6 6 6',
  next: 'm9 6 6 6-6 6',
  comment: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2ZM8 11h8m-4-4v8',
  drafts: 'M3 21l4-1 13-13-3-3L4 17l-1 4Zm12-15 3 3',
  pins: 'm14 3 7 7-3 1-4 5v3l-9-9h3l5-4 1-3Zm-5 12-6 6',
  security: 'M12 2 3.5 5.5v6q0 6 8.5 10.5 8.5-4.5 8.5-10.5v-6L12 2ZM12 7v5m0 4v.1',
  expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  restore: 'M9 4v5H4m16 0h-5V4m0 16v-5h5M4 15h5v5',
  more: 'M5 12h.2m6.7 0h.2m6.7 0h.2',
  close: 'M5 5l14 14M19 5 5 19',
};
function Icon({ name }: { name: keyof typeof icons }) {
  return <svg width="16" height="16" className="shrink-0" viewBox="0 0 24 24" strokeWidth={name === 'more' ? 4 : 1.8}
    stroke="currentColor" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}
// The bar is 44px high. Keep its icon targets inside it at large text sizes.
const control = 'inline-flex items-center justify-center shrink-0 h-[clamp(28px,1.75rem,36px)] rounded-md text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0 aria-expanded:bg-surface-0 aria-pressed:bg-surface-0 aria-pressed:text-ctp-accent disabled:opacity-40 focus-ring';
const rowStyle = 'flex w-full items-center justify-between gap-2 text-left rounded-md px-2 py-1.5 hover:bg-surface-0 aria-current:bg-surface-0 focus-ring';

function versionDetails(item: AgentArtifactMetadata, version: number): string {
  const detail = item.versionDetails?.find(d => d.version === version);
  if (!detail) return '';
  const timestamp = new Date(detail.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return `${timestamp} · ${Math.ceil(detail.bytes / 1024)} KB`;
}

/** Who published an artifact that isn't the panel's own. */
function ownerLabel(item?: AgentArtifactMetadata): string {
  return item?.shared && item.ownerName ? `From ${item.ownerName}${item.projectName ? ` · ${item.projectName}` : ''}` : '';
}

export function ArtifactToolbar(props: Props) {
  const { selected, version, menu, setMenu, panel, patch, busy, ready, pending, consent, pins, drafts = [] } = props;
  const artifacts = sortArtifactsByRecent(props.artifacts);
  const header = useRef<HTMLElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const title = selected ? artifactPanelTitle(selected.title) : 'Artifacts';
  const owner = ownerLabel(selected);
  const tooltip = owner ? `${title}\n${owner}` : title;
  const versions = sortVersionsNewestFirst(selected?.versions ?? []);
  const showSecurity = props.hasRemoteUrls || props.blocked > 0 || consent || !!pending;
  useEffect(() => {
    if ((menu === 'security' && !showSecurity) || (menu === 'switcher' && artifacts.length < 2) || (menu === 'drafts' && !drafts.length)) setMenu(null);
  }, [menu, showSecurity, artifacts.length, drafts.length, setMenu]);
  // Newest first: the older neighbour follows, the newer one precedes.
  const index = versions.indexOf(version ?? 0);
  const older = index < 0 ? undefined : versions[index + 1];
  const newer = index < 0 ? undefined : versions[index - 1];
  const expandLabel = panel.expanded ? 'Restore chat and panel' : 'Expand panel';
  const expand = () => { setMenu(null); patch({ expanded: !panel.expanded }); };
  const toggle = (value: ArtifactMenu) => setMenu(menu === value ? null : value);
  const choose = (id: string, v: number) => { setMenu(null); props.choose(id, v); };

  useEffect(() => {
    if (!menu) return;
    const trigger = header.current?.querySelector<HTMLElement>('[aria-expanded="true"]');
    const outside = (event: Event) => { if (!header.current?.contains(event.target as Node)) setMenu(null); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenu(null); trigger?.focus();
    };
    popup.current?.focus({ preventScroll: true });
    document.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [menu, setMenu]);

  const menuButton = (id: ArtifactMenu, name: keyof typeof icons, label: string, badge?: ReactNode) =>
    <button type="button" className={control + ' relative w-[28px]'} title={label} aria-label={label} aria-expanded={menu === id}
      onClick={() => toggle(id)}><Icon name={name} />{badge}</button>;
  return <header ref={header} className="@container relative z-raised flex h-[44px] shrink-0 items-center gap-[4px] px-[8px] border-b border-surface-0 bg-ctp-mantle text-xs">
    <div className="mr-auto min-w-0 flex items-center gap-[4px]">
      {artifacts.length > 1
        ? <button type="button" className="flex h-[28px] items-center gap-[4px] min-w-[24px] pl-[4px] pr-[2px] rounded-md hover:bg-surface-0 aria-expanded:bg-surface-0 focus-ring"
          title={tooltip} aria-label={`Switch artifact, ${title}${owner && `, ${owner}`}`} aria-expanded={menu === 'switcher'} onClick={() => toggle('switcher')}>
          <span className="truncate text-[13px] font-medium">{title}</span><Icon name="down" /></button>
        : <span className="pl-1 truncate text-[13px] font-medium" title={tooltip}>{title}</span>}
      {owner && <span className="min-w-0 truncate text-xs text-ctp-subtext0" title={owner}>From {selected?.ownerName}</span>}
      {selected && <button type="button" className={control + ' px-[5px] gap-[2px] tabular-nums'} aria-label={`Version ${version}`} title="Versions"
        aria-expanded={menu === 'versions'} onClick={() => toggle('versions')}>v{version}<Icon name="down" />
        {selected.latestVersion !== version && <span className="w-1.5 h-1.5 rounded-full bg-ctp-accent" aria-label="Newer version available" />}</button>}
    </div>
    <div className="flex shrink-0 gap-[2px] items-center">
      {selected && <>
        <button type="button" title="Comment" aria-label="Comment" aria-pressed={props.commentMode} disabled={!ready || busy || !!pending}
          className={control + ' w-[28px]'} onClick={() => { setMenu(null); props.toggleComment(); }}><Icon name="comment" /></button>
        {menuButton('pins', 'pins', 'Pins / Comments', pins.length > 0 && <span className="absolute -top-[3px] -right-[3px] rounded-full px-[3px] text-[11px] leading-[15px] bg-surface-1 text-ctp-text">{pins.length}</span>)}
        {drafts.length > 0 && <button type="button" className={control + ' px-[5px] tabular-nums'} aria-expanded={menu === 'drafts'}
          aria-label={`Drafts (${drafts.length})`} title={`Drafts (${drafts.length})`} onClick={() => toggle('drafts')}>
          <span className="@max-[18rem]:hidden">Drafts ({drafts.length})</span>
          <span className="hidden @max-[18rem]:inline-flex items-center gap-[2px]"><Icon name="drafts" />{drafts.length}</span>
        </button>}
        {showSecurity && menuButton('security', 'security', 'Remote content',
          (consent || pending === 'enable') && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-ctp-warning" aria-label="Remote content allowed" />)}
      </>}
      {menuButton('more', 'more', 'More artifact options')}
      <button type="button" className={control + ' w-[28px] @max-[340px]:hidden'} title={expandLabel}
        aria-label={expandLabel} aria-pressed={panel.expanded} onClick={expand}><Icon name={panel.expanded ? 'restore' : 'expand'} /></button>
      <button type="button" className={control + ' w-[28px]'} title="Close panel" aria-label="Close panel" onClick={() => patch({ open: false })}><Icon name="close" /></button>
    </div>
    {menu && <div ref={popup} tabIndex={-1} className={`absolute top-[38px] ${menu === 'switcher' || menu === 'versions' ? 'left-2' : 'right-2'} ${menu === 'more' ? 'w-52' : 'w-80'} max-w-[calc(100%-16px)] max-h-[min(60vh,24rem)] overflow-auto p-1.5 rounded-lg border border-surface-0 bg-ctp-base shadow-lg outline-none`}>
      {menu === 'switcher' && artifacts.map(item => <button key={item.artifactId} type="button" aria-current={item === selected}
        className={rowStyle} onClick={() => choose(item.artifactId, item.latestVersion)}>
        <span className="break-words min-w-0">{artifactPanelTitle(item.title)}
          {ownerLabel(item) && <span className="block text-ctp-subtext0">{ownerLabel(item)}</span>}
          <span className="block text-ctp-subtext0">{versionDetails(item, item.latestVersion)}</span>
        </span>
        <span className="text-ctp-subtext0 shrink-0">v{item.latestVersion}</span></button>)}
      {menu === 'versions' && selected && <>
        <div className="flex items-center pl-2 pb-1 mb-1 border-b border-surface-0">
          <span className="font-medium mr-auto">Versions</span>
          <button type="button" className={control + ' w-[28px]'} aria-label="Previous version" title="Previous version" disabled={older === undefined || busy} onClick={() => choose(selected.artifactId, older!)}><Icon name="back" /></button>
          <button type="button" className={control + ' w-[28px]'} aria-label="Next version" title="Next version" disabled={newer === undefined || busy} onClick={() => choose(selected.artifactId, newer!)}><Icon name="next" /></button>
        </div>
        {versions.map(v => {
          const detail = versionDetails(selected, v);
          return <button key={v} type="button" className={rowStyle} aria-current={version === v} disabled={busy} onClick={() => choose(selected.artifactId, v)}>
            <span className="font-medium tabular-nums">v{v}</span>
            {detail && <span className="text-ctp-subtext0">{detail}</span>}
          </button>;
        })}
      </>}
      {menu === 'more' && <>
        <button type="button" className={rowStyle + ' @min-[340px]:hidden'} onClick={expand}>{expandLabel}</button>
        <label className={rowStyle}>Follow<Toggle aria-label="Follow" checked={panel.follow} onChange={follow => patch({ follow })} /></label>
        <button type="button" className={rowStyle + ' disabled:opacity-50'} aria-label="Pin panel beside chat" aria-pressed={!props.overlay}
          disabled={!props.canSplit} title={props.canSplit ? undefined : 'Widen the chat area to fit a panel beside chat'}
          onClick={() => { setMenu(null); patch({ sheet: !props.overlay, expanded: false }); }}>Pin beside chat{!props.overlay && <span aria-hidden="true">✓</span>}</button>
      </>}
      {menu === 'security' && <div className="p-2 space-y-2">
        <p className="font-medium">Remote content</p>
        {props.blocked > 0 && <p>{props.blocked} remote {props.blocked === 1 ? 'request' : 'requests'} blocked</p>}
        <p className="text-ctp-subtext0">{AGENT_ARTIFACT_REMOTE_DISCLOSURE}</p>
        <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={consent || pending === 'enable'} disabled={!ready || pending === 'revoke' || (busy && !consent && pending !== 'enable')} onChange={event => props.changeConsent(event.target.checked)} /> Allow remote content for this version</label>
        {pending && <p role="status">{pending === 'enable' ? 'Enabling remote content… Uncheck to revoke immediately.' : 'Revoking remote content…'}</p>}
      </div>}
      {menu === 'drafts' && <ul aria-label="Unsent drafts">{drafts.map(row => <li key={row.key}>
        <button type="button" className={rowStyle + ' disabled:opacity-50'} disabled={!ready || busy || !!pending || !row.available}
          onClick={() => { setMenu(null); props.openDraft?.(row.key); }}>
          <span className="min-w-0 break-words">
            <span className="block text-ctp-subtext0">v{row.version} · {row.reply ? 'Reply' : 'Comment'} · {row.status}{row.available ? '' : ' · Version unavailable'}</span>
            <span className="line-clamp-3 whitespace-pre-wrap">{row.text || 'Empty draft'}</span>
          </span>
        </button>
      </li>)}</ul>}
      {menu === 'pins' && <aside aria-label="Artifact pins">
        {!pins.length && <p className="p-2">No comments yet.</p>}
        <ul>{pins.map(pin => {
          const replies = pin.replies?.length ?? 0;
          return <li key={pin.id}><button type="button" className={rowStyle + ' disabled:opacity-50'} disabled={!ready || busy || !!pending}
            onClick={() => { setMenu(null); props.openPin(pin.id); }}>
            <span className="min-w-0 break-words">
              <span className="block text-ctp-subtext0">{pin.detached ? 'Detached' : 'Pinned'} · v{pin.version}</span>
              <span className="line-clamp-3 whitespace-pre-wrap">{pin.comment}</span>
            </span>
            {replies > 0 && <span className="shrink-0 text-ctp-subtext0">{replies} {replies === 1 ? 'reply' : 'replies'}</span>}
          </button></li>;
        })}</ul>
      </aside>}
    </div>}
  </header>;
}
