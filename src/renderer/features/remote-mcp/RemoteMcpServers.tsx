/** The remote servers one agent signs in to. The same section for every agent, the Dispatcher included. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { REMOTE_MCP_STATUS_LABELS, defaultRemoteMcpInput, type RemoteMcpServerInput, type RemoteMcpServerView } from '../../../shared/remote-mcp';
import { reportChromeActionFailed } from '../../chrome/telemetry';
import { Button } from '../../components/Button';
import { ConfirmDestructiveAction } from '../../components/ConfirmDestructiveAction';
import { textRole } from '../../components/typography';
import { useSaving } from '../../hooks/useSaving';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { settingsError, settingsHelp } from '../settings/SettingsLayout';
import { RemoteMcpForm } from './RemoteMcpForm';

const ACTION = 'agent_settings_save';

export function useRemoteMcpServers(agentId: string) {
  const [servers, setServers] = useState<RemoteMcpServerView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const read = ++latest.current;
    try {
      const next = await window.clubhouse.remoteMcp.list(agentId);
      if (read !== latest.current) return;
      setServers(next);
      setError(null);
    } catch (err) {
      if (read !== latest.current) return;
      reportChromeActionFailed(ACTION, err);
      setError(`Couldn’t load the servers. ${ipcErrorMessage(err)}`);
    }
  }, [agentId]);
  useEffect(() => {
    setServers(null);
    void reload();
    const off = window.clubhouse.remoteMcp.onChanged((changed) => { if (changed === agentId) void reload(); });
    return () => { latest.current++; off(); };
  }, [agentId, reload]);
  return { servers, error, reload };
}

/** What the agent has from it, in one line. */
export function toolsLine(server: RemoteMcpServerView): string {
  const tools = (count: number) => `${count} ${count === 1 ? 'tool' : 'tools'}`;
  if (server.allowedToolCount === server.toolCount) return tools(server.toolCount);
  return `${server.allowedToolCount} of ${tools(server.toolCount)}, read only`;
}

function ServerRow({ agentId, server, onEdit, onRemove, reload }: { agentId: string; server: RemoteMcpServerView; onEdit: () => void; onRemove: () => void; reload: () => Promise<void> }) {
  const { saving, error, run } = useSaving();
  const act = (failed: string, work: () => Promise<unknown>) => { void run(ACTION, failed, work).then(reload); };
  const { status, signingIn } = server;
  const signIn = () => act('Couldn’t sign in.', () => window.clubhouse.remoteMcp.signIn(agentId, server.id));
  return (
    <li className="py-3 border-t border-surface-0 first:border-t-0" data-testid={`remote-mcp-server-${server.id}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex-1 basis-48 min-w-0">
          <div className={`${textRole.label} truncate`}>{server.name}</div>
          <div className={`${settingsHelp} truncate`} title={server.url}>{server.url}</div>
          <div className={`${textRole.caption} mt-0.5`} data-testid="remote-mcp-status">
            {signingIn ? 'Finish the sign-in in your browser' : REMOTE_MCP_STATUS_LABELS[status]}
            {!signingIn && status === 'connected' && ` · ${toolsLine(server)}`}
            {!signingIn && status === 'connected' && server.wake.enabled && ' · Wakes for new activity'}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {signingIn
            ? <Button onClick={() => act('Couldn’t cancel.', () => window.clubhouse.remoteMcp.cancelSignIn(agentId, server.id))}>Cancel sign-in</Button>
            : <>
              {status === 'not_connected' && <Button kind="primary" disabled={saving} onClick={signIn}>Sign in</Button>}
              {status !== 'not_connected' && <Button kind={status === 'reconnect_needed' ? 'primary' : 'ghost'} disabled={saving} onClick={signIn}>Reconnect</Button>}
              {status !== 'not_connected' && <Button disabled={saving} onClick={() => act('Couldn’t disconnect.', () => window.clubhouse.remoteMcp.disconnect(agentId, server.id))}>Disconnect</Button>}
              <Button kind="quiet" disabled={saving} onClick={onEdit} aria-label={`Edit ${server.name}`}>Edit</Button>
              <Button kind="quiet" disabled={saving} onClick={onRemove} aria-label={`Remove ${server.name}`}>Remove</Button>
            </>}
        </div>
      </div>
      {(error ?? server.problem) && !signingIn && <p role="alert" className={`${settingsError} mt-1`}>{error ?? server.problem}</p>}
    </li>
  );
}

export function RemoteMcpServers({ agentId, agentName }: { agentId: string; agentName: string }) {
  const { servers, error, reload } = useRemoteMcpServers(agentId);
  const { saving, error: saveError, run } = useSaving();
  /** The entry open in the form: an id, or 'new'. */
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<RemoteMcpServerView | null>(null);

  const save = async (input: RemoteMcpServerInput) => {
    const id = editing === 'new' ? null : editing;
    if (await run(ACTION, 'Couldn’t save.', () => window.clubhouse.remoteMcp.save(agentId, id, input))) {
      setEditing(null);
      await reload();
    }
  };
  const remove = async (server: RemoteMcpServerView) => {
    setRemoving(null);
    await run(ACTION, 'Couldn’t remove it.', () => window.clubhouse.remoteMcp.remove(agentId, server.id));
    await reload();
  };
  const form = (initial: RemoteMcpServerInput, signedIn: boolean) => (
    <RemoteMcpForm key={editing} initial={initial} signedIn={signedIn} agentName={agentName} saving={saving} saveError={saveError}
      onSave={(input) => { void save(input); }} onCancel={() => setEditing(null)} />
  );

  return (
    <section data-testid="remote-mcp-servers" aria-label="Remote servers">
      <div className="flex items-center gap-3 mt-[22px] mb-1">
        <h3 className={`flex-1 ${textRole.sectionTitle}`}>Remote servers</h3>
        {editing === null && servers && <Button onClick={() => setEditing('new')}>Add server</Button>}
      </div>
      <p className={settingsHelp}>
        Services {agentName} signs in to over the web. Only {agentName} can use them. The sign-in is encrypted on this computer.
        If a CLI is already running, new tools may appear after its next start.
      </p>
      {error && <p role="alert" className={`${settingsError} mt-2`}>{error}</p>}
      {editing === null && saveError && <p role="alert" className={`${settingsError} mt-2`}>{saveError}</p>}
      {editing === 'new' && <div className="mt-3">{form(defaultRemoteMcpInput(), false)}</div>}
      {servers && servers.length === 0 && editing === null && <p className={`${textRole.caption} mt-3`}>No remote servers yet.</p>}
      {servers && servers.length > 0 && (
        <ul className="mt-2">
          {servers.map((server) => (server.id === editing
            ? <li key={server.id} className="py-3">{form(server, server.status !== 'not_connected')}</li>
            : <ServerRow key={server.id} agentId={agentId} server={server} reload={reload} onEdit={() => setEditing(server.id)} onRemove={() => setRemoving(server)} />))}
        </ul>
      )}
      <ConfirmDestructiveAction
        open={!!removing}
        title={`Remove ${removing?.name ?? 'server'}?`}
        description={`${agentName} loses its tools and the sign-in is deleted from this computer.`}
        onConfirm={() => { if (removing) void remove(removing); }}
        onCancel={() => setRemoving(null)}
      />
    </section>
  );
}
