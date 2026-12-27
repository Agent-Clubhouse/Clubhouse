import type { TelemetryAcknowledgements, TelemetryConfirmation } from '../../../shared/telemetry/settings-types';
import { NEVER_SENT } from '../../../shared/telemetry/consent-copy';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';

export interface TelemetryConfirmationDetails {
  needs: TelemetryConfirmation[];
  host?: string;
  hosts?: string[];
  followHost?: string;
}

/** Acknowledge only what the shared human consent body actually asks about. */
export function buildTelemetryAcknowledgements(confirm: TelemetryConfirmationDetails): TelemetryAcknowledgements {
  const ack: TelemetryAcknowledgements = {};
  if (confirm.needs.includes('consent')) ack.consent = true;
  if (confirm.needs.includes('weak_storage')) ack.weakStorage = true;
  if (confirm.needs.includes('destination') || confirm.needs.includes('consent')) ack.host = confirm.host;
  if (confirm.followHost) ack.followHost = confirm.followHost;
  return ack;
}

const isLoopbackHost = (host?: string) => !!host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

/** Local and selected-computer choices use exactly the same body and acknowledgement builder. */
export function TelemetryConfirmDialog({ confirm, computerName, busy = false, onCancel, onConfirm }: {
  confirm: TelemetryConfirmationDetails | null;
  computerName?: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (ack: TelemetryAcknowledgements) => void;
}) {
  if (!confirm) return null;
  const host = confirm.host;
  const loopback = isLoopbackHost(host);
  return (
    <Modal open busy={busy} onClose={onCancel} title={computerName ? `Before telemetry starts on ${computerName}` : 'Before telemetry starts'} width="w-[480px]" testId="telemetry-confirm" footer={
      <>
        <Button kind="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button kind="primary" disabled={busy} onClick={() => onConfirm(buildTelemetryAcknowledgements(confirm))}>Continue</Button>
      </>
    }>
      <div className={`space-y-4 ${textRole.body} text-ctp-subtext1`}>
        {computerName && <p>This telemetry choice applies to {computerName}. In the descriptions below, “this computer” means {computerName}.</p>}
        {confirm.needs.includes('destination') && !confirm.needs.includes('consent') && (
          loopback
            ? <p>Telemetry will be sent to a collector on this computer ({host}).</p>
            : <p>Telemetry will be sent to {host}. Clubhouse can't see or control what this service does with it.</p>
        )}
        {confirm.needs.includes('weak_storage') && (
          <p>
            This system has no keyring, so the secret will be stored with weak protection. Other programs running as your user could read it.
          </p>
        )}
        {confirm.needs.includes('consent') && (
          <div>
            <p className="mb-1">Telemetry will be sent to:</p>
            <ul className="list-disc pl-5 space-y-0.5 mb-3" data-testid="telemetry-confirm-hosts">
              {(confirm.hosts?.length ? confirm.hosts : host ? [host] : []).map((h) => (
                <li key={h} className="font-mono">{isLoopbackHost(h) ? `${h} (a collector on this computer)` : h}</li>
              ))}
            </ul>
            <p className="mb-2">Clubhouse can't see or control what these services do with it. It sends anonymized telemetry and never sends:</p>
            <ul className="list-disc pl-5 space-y-0.5">{NEVER_SENT.map((s) => <li key={s}>{s}</li>)}</ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
