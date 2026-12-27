/** Where a paired computer exports its telemetry to, on its Logging page. */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  extractAzureConnectionStringHost, extractOtlpEndpointHost, MAX_OTLP_HEADERS, type RemoteTelemetryEnableResult,
  type RemoteTelemetrySaveAcknowledgements, type RemoteTelemetryStatus,
} from '../../../shared/remote-telemetry-parity';
import type { TelemetryAcknowledgements, TelemetryConfirmation } from '../../../shared/telemetry/settings-types';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import type { RemoteRead } from '../../hooks/useRemoteRead';
import { settingsError, settingsInput, SettingsSection } from './SettingsLayout';
import { TelemetryConfirmDialog } from './TelemetryConfirmDialog';
import { CatalogFields, type Controller, type RemotePageProps } from './remotePageParts';

type TelemetryPanel = 'azure' | 'otlp';
type TelemetryChange = (...ack: [] | [RemoteTelemetrySaveAcknowledgements]) => Promise<RemoteTelemetryEnableResult>;

const TELEMETRY_PANELS: Record<TelemetryPanel, { label: string; saved: string }> = {
  azure: { label: 'Azure Application Insights', saved: 'Connection string saved' },
  otlp: { label: 'OpenTelemetry (OTLP)', saved: 'OTLP destination saved' },
};

/** Where the computer sends telemetry. Stored credentials are never shown, only replaced or cleared. */
export function RemoteTelemetryExport({ page, controller, telemetry }: {
  page: RemotePageProps;
  controller: Controller;
  telemetry: RemoteRead<RemoteTelemetryStatus | null>;
}) {
  const { fingerprint, hostName, connected } = page;
  const status = connected ? telemetry.value : null;
  const [failure, setFailure] = useState<{ panel: TelemetryPanel; message: string } | null>(null);
  const [confirm, setConfirm] = useState<{ needs: TelemetryConfirmation[]; host?: string; retry: (ack: RemoteTelemetrySaveAcknowledgements) => void } | null>(null);
  const [replacing, setReplacing] = useState({ azure: false, otlp: false });
  const [connectionString, setConnectionString] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [headers, setHeaders] = useState<Array<{ name: string; value: string }>>([]);
  const locked = !connected || telemetry.saving;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const stopEditing = (panel: TelemetryPanel) => {
    if (panel === 'azure') setConnectionString('');
    else { setEndpoint(''); setHeaders([]); }
    setReplacing((now) => ({ ...now, [panel]: false }));
  };
  const change = (panel: TelemetryPanel, run: TelemetryChange, host?: string, ...ack: Parameters<TelemetryChange>) => {
    const failed = `Could not update telemetry settings on ${hostName}.`;
    setFailure(null);
    void telemetry.save(async () => {
      try {
        const result = await run(...ack);
        if (result.ok) {
          stopEditing(panel);
          // Not the next connection's.
          if (live.current) controller.reload();
        } else if ('needs' in result) {
          setConfirm({ needs: result.needs, host, retry: (given) => change(panel, run, host, given) });
        } else {
          setFailure({ panel, message: ('message' in result && result.message) || failed });
        }
        if (result.status) return () => result.status;
      } catch {
        // telemetry-exempt: shown to the user, without what was typed.
        setFailure({ panel, message: failed });
      }
    }, failed);
  };
  const confirmed = (ack: TelemetryAcknowledgements) => {
    setConfirm(null);
    confirm?.retry({ ...(ack.host ? { host: ack.host } : {}), ...(ack.weakStorage === true ? { weakStorage: true } : {}) });
  };
  const saveAzure = () => change('azure',
    (...ack) => window.clubhouse.annexClient.appSaveTelemetryAzure(fingerprint, connectionString, ...ack), extractAzureConnectionStringHost(connectionString));
  const saveOtlp = () => change('otlp',
    (...ack) => window.clubhouse.annexClient.appSaveTelemetryOtlp(fingerprint, { endpoint, headers }, ...ack), extractOtlpEndpointHost(endpoint));
  const clear = (panel: TelemetryPanel) => change(panel, () => (panel === 'azure'
    ? window.clubhouse.annexClient.appClearTelemetryAzure(fingerprint)
    : window.clubhouse.annexClient.appClearTelemetryOtlp(fingerprint)));
  const setHeader = (index: number, part: Partial<{ name: string; value: string }>) => setHeaders(headers.map((h, i) => (i === index ? { ...h, ...part } : h)));

  /** One destination: its switch, and what is saved or the form to save it. */
  const destination = (panel: TelemetryPanel, form: ReactNode) => {
    const key = `telemetry.${panel}.enabled` as const;
    return (
      <>
        <CatalogFields page={page} controller={controller} keys={[key]} />
        {status && (
          <div className="mb-4 space-y-2" data-testid={`remote-telemetry-${panel}-controls`}>
            {panel === 'azure' && (
              <label className={`block ${textRole.help}`} htmlFor="remote-telemetry-azure-cs">
                Azure connection string
              </label>
            )}
            {status[panel].configured && !replacing[panel] ? (
              <div className="flex items-center gap-3">
                <span className={textRole.caption} data-testid={`remote-telemetry-${panel}-saved`}>
                  {TELEMETRY_PANELS[panel].saved}
                </span>
                <Button kind="ghost" disabled={locked} onClick={() => { setFailure(null); setReplacing({ ...replacing, [panel]: true }); }}>
                  Replace
                </Button>
                <Button kind="ghost" disabled={locked} onClick={() => clear(panel)}>
                  Clear
                </Button>
              </div>
            ) : form}
            {failure?.panel === panel && (
              <p className={settingsError} role="alert" data-testid={`remote-telemetry-${panel}-error`}>{failure.message}</p>
            )}
          </div>
        )}
      </>
    );
  };
  const cancel = (panel: TelemetryPanel) => replacing[panel] && (
    <Button kind="ghost" disabled={telemetry.saving} onClick={() => { stopEditing(panel); setFailure(null); }}>
      Cancel
    </Button>
  );
  const secret = { type: 'password', autoComplete: 'off', spellCheck: false, className: `${settingsInput} w-full`, disabled: locked };

  return (
    <>
      <SettingsSection title="Telemetry export">
        {status?.secureStorage === 'unavailable' && (
          <p className={`${textRole.compact} text-ctp-warning mb-2`} data-testid="remote-telemetry-storage-unavailable">
            Secure storage is not available on {hostName}, so a connection string or header values can&apos;t be saved.
          </p>
        )}

        {destination('azure', (
          <div className="flex gap-2">
            <input
              {...secret}
              id="remote-telemetry-azure-cs"
              aria-label="Azure connection string"
              placeholder="InstrumentationKey=…;IngestionEndpoint=https://…"
              value={connectionString}
              onChange={(e) => setConnectionString(e.target.value)}
            />
            <Button kind="ghost" disabled={locked || !connectionString.trim()} onClick={saveAzure}>
              Save
            </Button>
            {cancel('azure')}
          </div>
        ))}

        {destination('otlp', (
          <div className="space-y-2">
            <div>
              <label className={`block ${textRole.help} mb-1`} htmlFor="remote-telemetry-otlp-endpoint">
                OTLP endpoint
              </label>
              <input
                {...secret}
                id="remote-telemetry-otlp-endpoint"
                aria-label="OTLP endpoint"
                placeholder="https://…"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
              />
              <p className={`${textRole.help} mt-1`}>
                HTTPS is required, except for a collector on {hostName}. Stored endpoints and headers are never re-displayed.
              </p>
            </div>
            <div>
              <div className={`${textRole.help} mb-1`}>Headers</div>
              <div className="space-y-2">
                {headers.map((h, i) => (
                  <div key={i} className="flex gap-2">
                    <input
                      aria-label={`OTLP header ${i + 1} name`}
                      className={secret.className}
                      placeholder="x-api-key"
                      spellCheck={false}
                      value={h.name}
                      disabled={locked}
                      onChange={(e) => setHeader(i, { name: e.target.value })}
                    />
                    <input
                      {...secret}
                      aria-label={`OTLP header ${i + 1} value`}
                      placeholder="value"
                      value={h.value}
                      onChange={(e) => setHeader(i, { value: e.target.value })}
                    />
                    <Button
                      kind="ghost"
                      aria-label={`Remove OTLP header ${i + 1}`}
                      disabled={telemetry.saving}
                      onClick={() => setHeaders(headers.filter((_, j) => j !== i))}
                    >
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
              {headers.length < MAX_OTLP_HEADERS && (
                <Button kind="ghost" disabled={locked} onClick={() => setHeaders([...headers, { name: '', value: '' }])}>
                  Add header
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button kind="ghost" disabled={locked || !endpoint.trim()} onClick={saveOtlp}>
                Save OTLP
              </Button>
              {cancel('otlp')}
            </div>
          </div>
        ))}

        <CatalogFields page={page} controller={controller} keys={['telemetry.framebriar.enabled']} />
      </SettingsSection>

      <TelemetryConfirmDialog
        confirm={confirm && { ...confirm, hosts: confirm.host ? [confirm.host] : undefined }}
        computerName={hostName}
        busy={telemetry.saving}
        onCancel={() => setConfirm(null)}
        onConfirm={confirmed}
      />
    </>
  );
}
