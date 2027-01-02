/**
 * Unified MCP servers list for Agent Settings (managed & plain) and Dispatcher Settings.
 *
 * Shows Local/shared MCP servers and per-agent Remote OAuth MCP servers side-by-side
 * in one filterable list with clear badges while preserving strict per-agent OAuth
 * keychain isolation (Remote OAuth servers are never added to shared managed parts).
 */
import { useState } from 'react';
import {
  CLUBHOUSE_MCP_PART_ID,
  CLUBHOUSE_PART_NOTE,
  type ManagedPartSummary,
} from '../../../shared/managed-agents-types';
import {
  defaultRemoteMcpInput,
  type RemoteMcpServerInput,
  type RemoteMcpServerView,
  type RemoteMcpStatus,
} from '../../../shared/remote-mcp';
import { reportChromeActionFailed } from '../../chrome/telemetry';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { Toggle } from '../../components/Toggle';
import { textRole } from '../../components/typography';
import { useSaving } from '../../hooks/useSaving';
import { inputClass } from '../agents/agentSettingsUi';
import type { BuilderAgent } from '../managed/BlockList';
import { useBuilderSetup, type BuilderTarget, type SaveFailure } from '../managed/ManagedBuilder';
import { PartDialog } from '../managed/PartDialog';
import { ProjectPartsSection } from '../managed/ProjectParts';
import { errorText, isRefusal, managed, unwrap, useManagedParts } from '../managed/managedApi';
import { DroppedEnvNote, PartCatalogStatus } from '../managed/parts-ui';
import { RemoteMcpForm } from '../remote-mcp/RemoteMcpForm';
import { toolsLine, useRemoteMcpServers } from '../remote-mcp/RemoteMcpServers';
import { settingsError, settingsHelp, settingsMeasure } from '../settings/SettingsLayout';

const REMOTE_ACTION = 'agent_settings_save';

export type McpFilter = 'all' | 'local' | 'remote';

export interface UnifiedMcpServersProps {
  agentId: string;
  agentName: string;
  /** 'agent' renders inside Agent Settings (which already has a PageTitle); 'dispatcher' adds a section heading. */
  mode?: 'agent' | 'dispatcher';
  /** Managed builder target when the agent is Clubhouse-managed; omitted for plain agents and the Dispatcher. */
  managedTarget?: BuilderTarget | null;
}

type BadgeTone = 'neutral' | 'muted' | 'success' | 'warning' | 'accent';

const BADGE_TONE: Record<BadgeTone, string> = {
  neutral: 'border-surface-1 bg-ctp-mantle text-ctp-subtext1',
  muted: 'border-surface-1 bg-ctp-mantle text-ctp-subtext1',
  success: 'border-ctp-success/40 bg-ctp-success/10 text-ctp-success',
  warning: 'border-ctp-warning/40 bg-ctp-warning/10 text-ctp-warning',
  accent: 'border-ctp-accent/40 bg-ctp-accent/10 text-ctp-accent',
};

const DOT_TONE: Record<'success' | 'warning' | 'accent' | 'hollow', string> = {
  success: 'bg-ctp-success',
  warning: 'bg-ctp-warning',
  accent: 'bg-ctp-accent',
  hollow: 'border border-ctp-subtext1',
};

function McpBadge({
  children,
  tone = 'neutral',
  dot,
  testId,
}: {
  children: string;
  tone?: BadgeTone;
  dot?: 'success' | 'warning' | 'accent' | 'hollow';
  testId?: string;
}) {
  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4 whitespace-nowrap ${BADGE_TONE[tone]}`}
    >
      {dot && <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${DOT_TONE[dot]}`} aria-hidden="true" />}
      {children}
    </span>
  );
}

function remoteStatusBadge(status: RemoteMcpStatus, signingIn: boolean): {
  label: string;
  tone: BadgeTone;
  dot: 'success' | 'warning' | 'accent' | 'hollow';
} {
  if (signingIn) return { label: 'Signing in…', tone: 'accent', dot: 'accent' };
  if (status === 'connected') return { label: 'Signed in', tone: 'success', dot: 'success' };
  if (status === 'reconnect_needed') return { label: 'Reconnect needed', tone: 'warning', dot: 'warning' };
  return { label: 'Not signed in', tone: 'muted', dot: 'hollow' };
}

function localSourceCaption(
  part: Pick<ManagedPartSummary, 'id' | 'builtin' | 'usedBy' | 'project'>,
  agentId?: string,
): string {
  if (part.id === CLUBHOUSE_MCP_PART_ID) return 'Built-in';
  if (part.project) {
    const base = `Project · ${part.project.projectName ?? 'a removed project'}`;
    return part.usedBy.length > 0 ? `${base} · ${part.usedBy.length} ${part.usedBy.length === 1 ? 'agent' : 'agents'}` : base;
  }
  if (part.builtin) {
    return part.usedBy.length > 0 ? `Built-in · ${part.usedBy.length} ${part.usedBy.length === 1 ? 'agent' : 'agents'}` : 'Built-in';
  }
  const others = part.usedBy.filter((u) => u.agentId !== agentId).length;
  if (agentId && part.usedBy.some((u) => u.agentId === agentId) && others === 0) return 'This agent';
  const n = part.usedBy.length;
  return n === 0 ? 'Shared' : `Shared · ${n} ${n === 1 ? 'agent' : 'agents'}`;
}

function matchesQuery(fields: ReadonlyArray<string | undefined>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return fields.some((field) => field?.toLowerCase().includes(q));
}

function BuiltinClubhouseRow({ mode }: { mode: 'agent' | 'dispatcher' }) {
  const note = mode === 'dispatcher'
    ? 'Always on. Connects the Dispatcher to your projects, agents, memory and Clubhouse tools.'
    : CLUBHOUSE_PART_NOTE;
  return (
    <li
      data-testid="unified-mcp-row-clubhouse"
      data-mcp-kind="local"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3 border-b border-surface-0"
    >
      <div className="flex-1 basis-56 min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`${textRole.label} ${textRole.emphasis} truncate`}>Clubhouse</span>
          <McpBadge tone="neutral">Local</McpBadge>
          <McpBadge tone="muted">Built-in</McpBadge>
          <McpBadge tone="success" dot="success">Always on</McpBadge>
        </div>
        <div className={`${settingsHelp} mt-0.5`} data-testid="unified-clubhouse-note">{note}</div>
      </div>
    </li>
  );
}

function ManagedLocalMcpRow({
  part,
  agentId,
  selected,
  onToggle,
  onEdit,
  onFork,
}: {
  part: ManagedPartSummary;
  agentId?: string;
  selected: boolean;
  onToggle: (id: string, on: boolean) => void;
  onEdit: (id: string) => void;
  onFork: (id: string) => void;
}) {
  const always = part.id === CLUBHOUSE_MCP_PART_ID;
  const on = always || selected;
  const source = localSourceCaption(part, agentId);
  return (
    <li
      data-testid="managed-part-row"
      data-part-id={part.id}
      data-mcp-kind="local"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3 border-b border-surface-0"
    >
      <div className="flex-1 basis-56 min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`${textRole.label} ${textRole.emphasis} truncate`}>{part.name}</span>
          <McpBadge tone="neutral">Local</McpBadge>
          {always ? (
            <>
              <McpBadge tone="muted" testId="managed-part-source">{source}</McpBadge>
              <McpBadge tone="success" dot="success">Always on</McpBadge>
            </>
          ) : (
            <span className={textRole.help} data-testid="managed-part-source">{source}</span>
          )}
        </div>
        {always ? (
          <div className={`${settingsHelp} mt-0.5`} data-testid="managed-clubhouse-part-note">{CLUBHOUSE_PART_NOTE}</div>
        ) : (
          <div className={`${settingsHelp} mt-0.5 truncate`}>{part.description || part.preview}</div>
        )}
        <DroppedEnvNote names={part.droppedEnvValues} testId={`managed-part-dropped-env-${part.id}`} className="mt-0.5" />
      </div>
      <div className="flex flex-wrap items-center gap-1.5 flex-shrink-0">
        {!part.builtin && (
          <Button kind="quiet" aria-label={`Edit ${part.name}`} onClick={() => onEdit(part.id)}>Edit</Button>
        )}
        {!always && (
          <Button
            kind="quiet"
            aria-label={part.builtin ? `Make your copy of ${part.name}` : `Fork ${part.name}`}
            onClick={() => onFork(part.id)}
          >
            {part.builtin ? 'Make your copy' : 'Fork'}
          </Button>
        )}
        <Toggle
          checked={on}
          onChange={(v) => onToggle(part.id, v)}
          disabled={always}
          aria-label={part.name}
          data-testid={`managed-part-toggle-${part.id}`}
        />
      </div>
    </li>
  );
}

function RemoteOAuthMcpRow({
  agentId,
  server,
  onEdit,
  onRemove,
  reload,
}: {
  agentId: string;
  server: RemoteMcpServerView;
  onEdit: () => void;
  onRemove: () => void;
  reload: () => Promise<void>;
}) {
  const { saving, error, run } = useSaving();
  const act = (failed: string, work: () => Promise<unknown>) => { void run(REMOTE_ACTION, failed, work).then(reload); };
  const { status, signingIn } = server;
  const badge = remoteStatusBadge(status, signingIn);
  const signIn = () => act('Couldn’t sign in.', () => window.clubhouse.remoteMcp.signIn(agentId, server.id));

  return (
    <li
      className="py-3 border-b border-surface-0"
      data-testid={`remote-mcp-server-${server.id}`}
      data-mcp-kind="remote"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex-1 basis-56 min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`${textRole.label} ${textRole.emphasis} truncate`}>{server.name}</span>
            <McpBadge tone="neutral">Remote OAuth</McpBadge>
            <McpBadge tone={badge.tone} dot={badge.dot} testId="remote-mcp-status">{badge.label}</McpBadge>
            {server.toolAccess === 'read' && <McpBadge tone="muted">Read-only</McpBadge>}
            {server.wake.enabled && <McpBadge tone="accent">Wake polling</McpBadge>}
          </div>
          <div className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5 ${settingsHelp}`}>
            <span className="truncate max-w-full" title={server.url}>{server.url}</span>
            {signingIn && <span>· Finish the sign-in in your browser</span>}
            {!signingIn && status === 'connected' && <span data-testid="remote-mcp-tools-summary">· {toolsLine(server)}</span>}
            {!signingIn && status === 'connected' && server.wake.enabled && <span>· Wakes for new activity</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 flex-shrink-0">
          {signingIn ? (
            <Button onClick={() => act('Couldn’t cancel.', () => window.clubhouse.remoteMcp.cancelSignIn(agentId, server.id))}>
              Cancel sign-in
            </Button>
          ) : (
            <>
              {status === 'not_connected' && (
                <Button kind="primary" disabled={saving} onClick={signIn}>Sign in</Button>
              )}
              {status !== 'not_connected' && (
                <Button kind={status === 'reconnect_needed' ? 'primary' : 'ghost'} disabled={saving} onClick={signIn}>
                  Reconnect
                </Button>
              )}
              {status !== 'not_connected' && (
                <Button disabled={saving} onClick={() => act('Couldn’t disconnect.', () => window.clubhouse.remoteMcp.disconnect(agentId, server.id))}>
                  Disconnect
                </Button>
              )}
              <Button kind="quiet" disabled={saving} onClick={onEdit} aria-label={`Edit ${server.name}`}>Edit</Button>
              <Button kind="quiet" disabled={saving} onClick={onRemove} aria-label={`Remove ${server.name}`}>Remove</Button>
            </>
          )}
        </div>
      </div>
      {(error ?? server.problem) && !signingIn && (
        <p role="alert" className={`${settingsError} mt-1`}>{error ?? server.problem}</p>
      )}
    </li>
  );
}

interface ManagedLocalProps {
  agent?: BuilderAgent;
  projectPath?: string;
  parts: ManagedPartSummary[] | null;
  partsError: string | null;
  onRetryParts: () => void;
  selectedIds: string[];
  setupError: string | null;
  saveFailure: SaveFailure | null;
  dismissSaveFailure: () => void;
  actionError: string | null;
  onToggle: (id: string, on: boolean) => void;
  onFork: (id: string) => void;
  onEdit: (id: string) => void;
  onAddLocal: () => void;
  onUseProjectPart: (id: string) => void;
  dialog: React.ReactNode;
}

function UnifiedMcpServersView({
  agentId,
  agentName,
  mode,
  managedLocal,
}: {
  agentId: string;
  agentName: string;
  mode: 'agent' | 'dispatcher';
  managedLocal?: ManagedLocalProps;
}) {
  const { servers: remoteServers, error: remoteError, reload: reloadRemote } = useRemoteMcpServers(agentId);
  const { saving: savingRemote, error: remoteSaveError, run: runRemote } = useSaving();
  const [filter, setFilter] = useState<McpFilter>('all');
  const [query, setQuery] = useState('');
  /** Remote server id being edited, or 'new' when adding one. */
  const [editingRemote, setEditingRemote] = useState<string | null>(null);
  const [removingRemote, setRemovingRemote] = useState<RemoteMcpServerView | null>(null);

  const saveRemote = async (input: RemoteMcpServerInput) => {
    const id = editingRemote === 'new' ? null : editingRemote;
    if (await runRemote(REMOTE_ACTION, 'Couldn’t save.', () => window.clubhouse.remoteMcp.save(agentId, id, input))) {
      setEditingRemote(null);
      await reloadRemote();
    }
  };
  const removeRemote = async (server: RemoteMcpServerView) => {
    setRemovingRemote(null);
    await runRemote(REMOTE_ACTION, 'Couldn’t remove it.', () => window.clubhouse.remoteMcp.remove(agentId, server.id));
    await reloadRemote();
  };

  const renderRemoteForm = (initial: RemoteMcpServerInput, signedIn: boolean) => (
    <RemoteMcpForm
      key={editingRemote}
      initial={initial}
      signedIn={signedIn}
      agentName={agentName}
      saving={savingRemote}
      saveError={remoteSaveError}
      onSave={(input) => { void saveRemote(input); }}
      onCancel={() => setEditingRemote(null)}
    />
  );

  // Local rows: managed parts (sorted with built-in Clubhouse first), or built-in Clubhouse row for plain/dispatcher.
  const orderedManagedParts = managedLocal?.parts
    ? [...managedLocal.parts].sort((a, b) => {
        if (a.id === CLUBHOUSE_MCP_PART_ID) return -1;
        if (b.id === CLUBHOUSE_MCP_PART_ID) return 1;
        return 0;
      })
    : null;

  const showLocal = filter === 'all' || filter === 'local';
  const showRemote = filter === 'all' || filter === 'remote';

  const visibleManagedParts = showLocal && orderedManagedParts
    ? orderedManagedParts.filter((p) =>
        matchesQuery([
          p.name,
          p.description,
          p.preview,
          'local',
          localSourceCaption(p, managedLocal?.agent?.agentId),
          p.id === CLUBHOUSE_MCP_PART_ID ? 'always on' : undefined,
        ], query),
      )
    : [];

  const showPlainClubhouse = !managedLocal && showLocal && matchesQuery([
    'Clubhouse',
    'local',
    'built-in',
    'always on',
    CLUBHOUSE_PART_NOTE,
  ], query);

  // Always keep an actively edited remote server mounted so switching filter or search never drops draft edits.
  const visibleRemoteServers = remoteServers
    ? remoteServers.filter((s) =>
        s.id === editingRemote
        || (showRemote && matchesQuery([
          s.name,
          s.url,
          'remote',
          'oauth',
          remoteStatusBadge(s.status, s.signingIn).label,
          s.toolAccess === 'read' ? 'read-only' : undefined,
          s.wake.enabled ? 'wake polling' : undefined,
        ], query)),
      )
    : [];

  const visibleLocalCount = managedLocal ? visibleManagedParts.length : (showPlainClubhouse ? 1 : 0);
  const visibleCount = visibleLocalCount + visibleRemoteServers.length;
  const remoteLoading = showRemote && remoteServers === null && !remoteError;
  const localLoading = Boolean(managedLocal && showLocal && managedLocal.parts === null && !managedLocal.partsError);
  const hasUnresolvedRemote = showRemote && (remoteServers === null || Boolean(remoteError));
  const hasUnresolvedLocal = Boolean(managedLocal && showLocal && (managedLocal.parts === null || Boolean(managedLocal.partsError)));

  const openAddRemote = () => {
    if (filter === 'local') setFilter('all');
    setEditingRemote('new');
  };
  const openAddLocal = () => {
    if (filter === 'remote') setFilter('all');
    managedLocal?.onAddLocal();
  };

  const securityCopy = mode === 'dispatcher'
    ? `Clubhouse’s built-in bridge is always on. Remote OAuth servers belong only to ${agentName}. Sign-in tokens are encrypted on this computer and never shared with other agents or stored in shared parts. If a CLI is already running, new tools may appear after its next start.`
    : managedLocal
      ? `Shared and local servers use your environment and store no Clubhouse-managed secrets. Remote OAuth servers belong only to ${agentName}. Sign-in tokens are encrypted on this computer and never shared with other agents or stored in shared parts. If a CLI is already running, new tools may appear after its next start.`
      : `Built-in Clubhouse is always on; edit other local MCP files in ${agentName}’s folder or switch to managed. Remote OAuth servers belong only to ${agentName}. Sign-in tokens are encrypted on this computer and never shared with other agents. If a CLI is already running, new tools may appear after its next start.`;

  const filterOptions: Array<{ id: McpFilter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'local', label: 'Local' },
    { id: 'remote', label: 'Remote' },
  ];

  return (
    <section
      data-testid="unified-mcp-servers"
      aria-label="MCP servers"
      className={mode === 'dispatcher' ? 'mt-[22px] flex flex-col gap-3' : 'flex flex-col gap-3'}
    >
      <div>
        {mode === 'dispatcher' && (
          <div className="flex items-baseline gap-2.5 mb-1">
            <h3 className={textRole.sectionTitle}>MCP servers</h3>
          </div>
        )}
        <p className={`${settingsHelp} ${settingsMeasure}`} data-testid="unified-mcp-security-note">
          {securityCopy}
        </p>
      </div>

      {managedLocal && (
        <>
          {managedLocal.saveFailure && (
            <p role="alert" className={settingsError} data-testid="managed-save-failure">
              {managedLocal.saveFailure.showing === 'saved'
                ? `Couldn't save. Showing the setup that's saved now. ${managedLocal.saveFailure.reason}`
                : `Couldn't save. ${managedLocal.saveFailure.reason}`}
              {managedLocal.saveFailure.showing === 'saved' && (
                <>
                  {' '}
                  <button
                    type="button"
                    onClick={managedLocal.dismissSaveFailure}
                    className="text-ctp-link hover:underline cursor-pointer focus-ring"
                  >
                    Dismiss
                  </button>
                </>
              )}
            </p>
          )}
          {(managedLocal.setupError || managedLocal.actionError) && (
            <p role="alert" className={settingsError}>{managedLocal.setupError ?? managedLocal.actionError}</p>
          )}
          {managedLocal.saveFailure?.showing === 'edit' && managedLocal.setupError && (
            <p className="text-xs text-ctp-warning">These values may not be saved.</p>
          )}
          <ProjectPartsSection
            projectPath={managedLocal.projectPath}
            kind="mcp"
            selected={managedLocal.selectedIds}
            agentName={agentName}
            onUse={({ id }) => managedLocal.onUseProjectPart(id)}
          />
        </>
      )}

      <div className="flex flex-wrap items-center gap-2" data-testid="unified-mcp-toolbar">
        <input
          className={`${inputClass} flex-1 basis-44 min-w-[160px] max-w-[300px]`}
          placeholder="Search MCP servers"
          aria-label="Search MCP servers"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          data-testid="unified-mcp-search"
        />
        <div
          role="group"
          aria-label="Filter MCP servers"
          className="inline-flex items-center rounded-md border border-surface-1 bg-ctp-crust p-0.5 flex-shrink-0"
          data-testid="unified-mcp-filter"
        >
          {filterOptions.map((opt) => {
            const active = filter === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                data-testid={`unified-mcp-filter-${opt.id}`}
                onClick={() => setFilter(opt.id)}
                className={`h-6 px-2.5 rounded text-xs font-medium transition-colors cursor-pointer focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ctp-accent ${
                  active
                    ? 'bg-surface-0 text-ctp-text'
                    : 'bg-transparent text-ctp-subtext1 hover:text-ctp-text'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 ml-auto">
          {managedLocal && (
            <Button onClick={openAddLocal} disabled={managedLocal.parts === null} data-testid="unified-mcp-add-local">
              Add local server
            </Button>
          )}
          {editingRemote === null && remoteServers !== null && (
            <Button kind="primary" onClick={openAddRemote} data-testid="unified-mcp-add-remote">
              Add remote server
            </Button>
          )}
        </div>
      </div>

      {remoteError && <p role="alert" className={settingsError}>{remoteError}</p>}
      {editingRemote === null && remoteSaveError && <p role="alert" className={settingsError}>{remoteSaveError}</p>}
      {editingRemote === 'new' && (
        <div>{renderRemoteForm(defaultRemoteMcpInput(), false)}</div>
      )}

      {managedLocal && showLocal && (managedLocal.parts === null || managedLocal.partsError) && (
        <PartCatalogStatus error={managedLocal.partsError} onRetry={managedLocal.onRetryParts} />
      )}
      {remoteLoading && !localLoading && visibleCount === 0 && (
        <p role="status" className="text-xs text-ctp-overlay1 py-3" data-testid="unified-mcp-remote-loading">
          Loading remote servers…
        </p>
      )}

      <ul
        aria-label="MCP servers"
        data-testid="unified-mcp-list"
        className="border-t border-surface-0"
      >
        {showPlainClubhouse && <BuiltinClubhouseRow mode={mode} />}
        {visibleManagedParts.map((part) => (
          <ManagedLocalMcpRow
            key={part.id}
            part={part}
            agentId={managedLocal?.agent?.agentId}
            selected={managedLocal?.selectedIds.includes(part.id) ?? false}
            onToggle={(id, on) => managedLocal?.onToggle(id, on)}
            onEdit={(id) => managedLocal?.onEdit(id)}
            onFork={(id) => managedLocal?.onFork(id)}
          />
        ))}
        {visibleRemoteServers.map((server) => (
          server.id === editingRemote ? (
            <li key={server.id} className="py-3 border-b border-surface-0">
              {renderRemoteForm(server, server.status !== 'not_connected')}
            </li>
          ) : (
            <RemoteOAuthMcpRow
              key={server.id}
              agentId={agentId}
              server={server}
              reload={reloadRemote}
              onEdit={() => setEditingRemote(server.id)}
              onRemove={() => setRemovingRemote(server)}
            />
          )
        ))}
        {visibleCount === 0 && editingRemote === null && !hasUnresolvedRemote && !hasUnresolvedLocal && (
          <li className="py-3 text-xs text-ctp-overlay1 border-b border-surface-0" data-testid="unified-mcp-empty">
            {query.trim()
              ? 'No MCP servers match your search.'
              : filter === 'remote'
                ? 'No remote OAuth servers yet.'
                : 'No MCP servers yet.'}
          </li>
        )}
      </ul>

      {managedLocal?.dialog}

      <ConfirmDestructiveAction
        open={!!removingRemote}
        title={`Remove ${removingRemote?.name ?? 'server'}?`}
        description={`${agentName} loses its tools and the sign-in is deleted from this computer.`}
        onConfirm={() => { if (removingRemote) void removeRemote(removingRemote); }}
        onCancel={() => setRemovingRemote(null)}
      />
    </section>
  );
}

function ManagedUnifiedMcpServers({
  agentId,
  agentName,
  mode,
  target,
}: {
  agentId: string;
  agentName: string;
  mode: 'agent' | 'dispatcher';
  target: BuilderTarget;
}) {
  const { setup, save, error, saveFailure, dismissSaveFailure, reload: reloadSetup } = useBuilderSetup(target);
  const mcps = useManagedParts('mcp');
  const [dialog, setDialog] = useState<{ editId?: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const agent = target.kind === 'agent' ? target.agent : undefined;
  const projectPath = agent?.projectPath ?? (target.kind === 'draft' ? target.preview?.projectPath : undefined);

  const selectedIds = setup?.mcps ?? [];

  const updateMcps = (ids: string[]) => {
    if (!setup) return;
    void save({ ...setup, mcps: ids });
  };

  const toggle = (id: string, on: boolean) => {
    if (id === CLUBHOUSE_MCP_PART_ID && !on) return;
    if (!setup) return;
    const next = on
      ? (setup.mcps.includes(id) ? setup.mcps : [...setup.mcps, id])
      : setup.mcps.filter((x) => x !== id);
    updateMcps(next);
  };

  const fork = async (id: string) => {
    setActionError(null);
    try {
      if (agent) {
        await unwrap(managed().forkPart(id, { projectPath: agent.projectPath, agentId: agent.agentId }));
        return;
      }
      const copy = await unwrap(managed().forkPart(id));
      if (!setup) return;
      updateMcps(setup.mcps.includes(id) ? setup.mcps.map((x) => (x === id ? copy.id : x)) : [...setup.mcps, copy.id]);
    } catch (err) {
      if (!isRefusal(err)) reportChromeActionFailed('managed_part_fork', err);
      setActionError(errorText(err));
    }
  };

  const onCreated = (part: ManagedPartSummary) => {
    if (!setup) return;
    if (!setup.mcps.includes(part.id)) updateMcps([...setup.mcps, part.id]);
  };

  return (
    <UnifiedMcpServersView
      agentId={agentId}
      agentName={agentName}
      mode={mode}
      managedLocal={{
        agent,
        projectPath,
        parts: setup ? mcps.value : null,
        partsError: setup ? mcps.error : error,
        onRetryParts: () => {
          reloadSetup();
          mcps.reload();
        },
        selectedIds,
        setupError: setup ? error : null,
        saveFailure,
        dismissSaveFailure,
        actionError,
        onToggle: toggle,
        onFork: (id) => { void fork(id); },
        onEdit: (id) => setDialog({ editId: id }),
        onAddLocal: () => setDialog({}),
        onUseProjectPart: (id) => toggle(id, true),
        dialog: dialog && (
          <PartDialog
            open
            kind="mcp"
            editId={dialog.editId}
            agentName={agentName}
            onClose={() => setDialog(null)}
            onCreated={dialog.editId ? undefined : onCreated}
          />
        ),
      }}
    />
  );
}

export function UnifiedMcpServers({
  agentId,
  agentName,
  mode = 'agent',
  managedTarget,
}: UnifiedMcpServersProps) {
  if (managedTarget) {
    return (
      <ManagedUnifiedMcpServers
        agentId={agentId}
        agentName={agentName}
        mode={mode}
        target={managedTarget}
      />
    );
  }
  return <UnifiedMcpServersView agentId={agentId} agentName={agentName} mode={mode} />;
}
