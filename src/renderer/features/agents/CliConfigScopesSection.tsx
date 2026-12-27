import { useEffect, useState } from 'react';
import { readThen } from '../../hooks/useRead';
import type { CliConfigScopes } from '../../../shared/cli-config-scopes';
import { reportChromeActionFailed, reportChromeFeature } from '../../chrome/telemetry';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';

export function CliConfigScopesSection({ projectPath, agentId, refreshKey }: { projectPath?: string; agentId: string; refreshKey: number }) {
  const identity = JSON.stringify([projectPath, agentId, refreshKey]);
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{ identity: string; attempt: number; value: CliConfigScopes }>();
  useEffect(() => {
    if (!projectPath) return;
    reportChromeFeature('agent_cli_config_scopes');
    return readThen(() => window.clubhouse.agentSettings.readCliConfigScopes(projectPath, agentId), value => {
      setRead({ identity, attempt, value });
      if (value.status === 'unavailable' || value.scopes.some(scope => !['ok', 'missing'].includes(scope.state))) reportChromeActionFailed('agent_cli_config_read', new Error('CLI configuration snapshot unavailable'));
    }, () => {
      reportChromeActionFailed('agent_cli_config_read', new Error('CLI configuration snapshot unavailable'));
      setRead({ identity, attempt, value: { status: 'unavailable', scopes: [] } });
    });
  }, [identity, attempt]);
  const current = read?.identity === identity && read.attempt === attempt ? read.value : undefined;
  return <section aria-label="Managed and global CLI configuration" className={`mt-6 ${textRole.compact}`}>
    <h3 className={textRole.sectionTitle}>Managed and global CLI configuration</h3>
    <p>Read-only file snapshots alongside the project and agent settings. Values shown here do not confirm what a running CLI uses. MDM, registry, cloud policy, profiles and launch overrides are not inspected.</p>
    <p>Only selected preferences are shown. Environment, authentication, MCP, hooks and unknown blocks are omitted; secret-looking values are redacted.</p>
    {!projectPath || current?.status === 'unavailable' ? <p role="alert">Configuration scopes are unavailable.</p>
      : current?.status === 'unsupported' ? <p>This CLI has no supported configuration file snapshot.</p>
        : !current ? <p role="status">Reading configuration scopes…</p> : current.scopes.map(scope => <article key={scope.file} className="mt-3 rounded border border-surface-1 p-3">
          <h4 className={textRole.subheading}>{scope.scope === 'managed' ? 'Managed / admin' : 'Global / user'} — {scope.label}</h4>
          <p>{scope.owner === 'admin' ? 'Admin-owned scope' : 'User-owned scope'} · Read-only</p>
          <p className="font-mono break-all">Source: {scope.file}</p>
          {scope.state !== 'ok' ? <p role={scope.state === 'missing' ? undefined : 'alert'}>{scope.state === 'missing' ? 'No file at this source. Other policy sources may still apply.' : `File snapshot unavailable (${scope.state}).`}</p>
            : scope.values.length ? <dl>{scope.values.map(value => <div key={value.key} className="mt-1"><dt className="font-mono">{value.key}</dt><dd className="font-mono whitespace-pre-wrap break-all">{value.value}</dd></div>)}</dl> : <p>No displayable preferences in this file. Other content is omitted.</p>}
        </article>)}
    <Button kind="quiet" disabled={!projectPath} onClick={() => setAttempt(old => old + 1)}>Read configuration scopes again</Button>
  </section>;
}
