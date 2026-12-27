/** A paired computer's agent templates and the parts they are built from. */
import { useState } from 'react';
import {
  isManagedLibraryPage, MANAGED_LIBRARY_LIMITS, type ManagedLibraryKind, type ManagedLibraryPage, type ManagedLibraryQuery,
} from '../../../shared/remote-managed-library';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { answerOf, useRemoteRead } from '../../hooks/useRemoteRead';
import { useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { ManagedTemplatesField } from './RemoteManagedTemplates';
import { SettingsBlock, SettingsField, settingsHelp, SettingsPage, SettingsSection } from './SettingsLayout';
import { remoteChannelReason } from './remoteCapabilityReasons';
import { lastAnswer, type RemotePageProps, Status } from './remotePageParts';

export function RemoteTemplatesSettingsView({ fingerprint, hostName, connected, generation }: RemotePageProps) {
  const lifetime = useRemoteHumanLifetime(fingerprint);
  return (
    <SettingsPage
      title="Templates"
      description={`Create, edit, copy and push managed agent templates on ${hostName}.`}
      testId="remote-templates-settings"
    >
      <SettingsBlock className="mt-[22px]">
        {connected ? (
          <ManagedTemplatesField key={`${fingerprint}:${generation}:${lifetime}`} host={fingerprint} name={hostName} />
        ) : (
          <Status>Reconnect to {hostName} to manage its templates.</Status>
        )}
      </SettingsBlock>
      <SettingsSection title="Deleting templates">
        <SettingsField
          label="Delete template"
          help={remoteChannelReason('managed:delete-template', hostName)}
          disabled
        />
      </SettingsSection>
    </SettingsPage>
  );
}

const PART_TITLES: Record<Exclude<ManagedLibraryKind, 'template'>, { title: string; description: string }> = {
  block: { title: 'Instruction blocks', description: 'Recorded instruction block metadata from this computer.' },
  skill: { title: 'Skills', description: 'Recorded skill metadata from this computer.' },
  mcp: { title: 'MCP servers', description: 'Recorded MCP server metadata from this computer.' },
};

export function RemoteManagedPartLibraryView({ kind, ...page }: RemotePageProps & { kind: Exclude<ManagedLibraryKind, 'template'> }) {
  const { fingerprint, hostName, connected } = page;
  const [query, setQuery] = useState<ManagedLibraryQuery>({ kind });
  const library = useRemoteRead(page, () => answerOf(
    window.clubhouse.annexClient.getManagedLibrary(fingerprint, query),
    (value): value is ManagedLibraryPage => isManagedLibraryPage(value)
      && (value.state === 'unavailable'
        || (value.kind === query.kind && value.offset === (query.offset ?? 0)
          && (query.selection === undefined || value.selection === query.selection))),
  ), `Could not read the library on ${hostName}. It may be offline or need a newer Clubhouse.`, JSON.stringify(query));
  const shown = lastAnswer(library);
  const refresh = () => {
    if (query.offset === undefined) void library.reload();
    else setQuery({ kind });
  };

  return (
    <SettingsPage
      {...PART_TITLES[kind]}
      actions={<Button kind="ghost" disabled={!connected} onClick={refresh}>Refresh</Button>}
      testId={`remote-managed-${kind}-settings`}
    >
      <SettingsSection title="Recorded library entries">
        <SettingsBlock>
          {!connected && <Status>Reconnect to {hostName} to read its library.</Status>}
          {connected && !shown && !library.error && <Status>Reading library from {hostName}…</Status>}
          {library.error && <Status>{library.error}</Status>}
          {shown?.state === 'unavailable' && (
            <Status>Library metadata on {hostName} is unavailable ({shown.reason}). Reload to try again.</Status>
          )}
          {shown?.state === 'recorded' && (
            <div className="space-y-3">
              <p className={settingsHelp}>
                {shown.total === 0
                  ? 'No recorded entries in this category.'
                  : `Showing entries ${shown.offset + 1} to ${shown.offset + shown.rows.length} of ${shown.total}.`}
              </p>
              <ul className="divide-y divide-surface-0">
                {shown.rows.map((row) => (
                  <li key={row.id} className={`py-2 ${textRole.compact} break-words`}>
                    <div className={textRole.label}>{row.name}</div>
                    <div className={settingsHelp}>
                      {row.id}, {row.revision === null ? 'no recorded revision' : `revision ${row.revision}`}, {row.builtin ? 'built-in' : row.source}
                    </div>
                    {row.description !== null && <p className={`mt-1 ${textRole.caption} whitespace-pre-wrap`}>{row.description}</p>}
                  </li>
                ))}
              </ul>
              {(shown.offset > 0 || shown.next !== null) && (
                <div className="flex items-center gap-2">
                  <Button
                    kind="ghost"
                    disabled={shown.offset === 0}
                    onClick={() => setQuery({ kind, offset: shown.offset - MANAGED_LIBRARY_LIMITS.pageSize, selection: shown.selection })}
                  >
                    Previous page
                  </Button>
                  <Button
                    kind="ghost"
                    disabled={shown.next === null}
                    onClick={() => { if (shown.next !== null) setQuery({ kind, offset: shown.next, selection: shown.selection }); }}
                  >
                    Next page
                  </Button>
                </div>
              )}
            </div>
          )}
        </SettingsBlock>
      </SettingsSection>

      <SettingsSection title="Editing library parts">
        <SettingsField label="Create or edit" help={remoteChannelReason('managed:update-part', hostName)} disabled />
        <SettingsField label="Delete part" help={remoteChannelReason('managed:delete-part', hostName)} disabled />
      </SettingsSection>
    </SettingsPage>
  );
}
