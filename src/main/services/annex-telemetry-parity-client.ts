/** Another computer's telemetry settings (#4665). Its answers hold no credentials, and nothing it adds is passed on. */
import { TELEMETRY_LEVELS } from '../../shared/telemetry/attributes';
import {
  TELEMETRY_FILTER_PRESETS,
} from '../../shared/telemetry/settings-types';
import * as wire from '../../shared/remote-telemetry-parity';
import {
  answer, bool, count, hostCalls, listOf, matching, need, num, oneOf, optional, record, text, type HostSend, type Read,
} from './annex-host-call';
import { isRecord } from '../../shared/records';

const destinationKind = matching(wire.isValidTelemetryDestinationKind);
const status: Read<wire.RemoteTelemetryStatus> = record({
  exportPaused: bool, enabled: bool, running: bool,
  destinations: listOf(record({
    id: text, kind: destinationKind, label: text, enabled: bool, level: oneOf(...TELEMETRY_LEVELS), preset: oneOf(...TELEMETRY_FILTER_PRESETS), configured: bool, active: bool,
    health: record({ state: oneOf('off', 'pending', 'ok', 'failing', 'error'), lastSuccessAt: optional(num), lastFailureAt: optional(num), message: optional(text) }),
    offlineQueue: bool, userOff: optional(bool),
  })),
  sampleRate: num,
  azure: record({ configured: bool }),
  otlp: record({ configured: bool, temporality: oneOf('cumulative', 'delta') }),
  installId: optional(text), consentAccepted: bool, secureStorage: oneOf('available', 'weak', 'unavailable'), weakStorageAccepted: bool, offlineItems: count, lastError: optional(text),
});

const done = record({ ok: oneOf(true), status });
const refused = record({ ok: oneOf(false), reason: text, message: text, status });
const unconfirmed = record({ ok: oneOf(false), reason: oneOf('needs_confirmation'), needs: listOf(oneOf('consent', 'destination', 'weak_storage')), status });
const actionResult: Read<wire.RemoteTelemetryActionResult> = value => (isRecord(value) && value.ok === true ? done(value) : refused(value));
const enableResult: Read<wire.RemoteTelemetryEnableResult> = value => (
  isRecord(value) && value.ok === false && value.reason === 'needs_confirmation' && Array.isArray(value.needs) ? unconfirmed(value) : actionResult(value)
);

const fits = (value: unknown, maxBytes: number): value is string => typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= maxBytes;
const filled = (value: unknown, maxBytes: number): value is string => fits(value, maxBytes) && value.trim().length > 0;

/** Named fields only: `ack` when the person confirmed something. */
function withAck(body: object, ack: wire.RemoteTelemetrySaveAcknowledgements | undefined): object {
  if (ack === undefined) return body;
  need(isRecord(ack) && Object.entries(ack).every(([name, value]) => (
    name === 'host' ? value !== '' && fits(value, wire.MAX_TELEMETRY_ACK_HOST_BYTES) : name === 'weakStorage' && typeof value === 'boolean'
  )), 'telemetry acknowledgements');
  return { ...body, ack: { ...ack } };
}

export function telemetryParityCalls(send: HostSend) {
  const host = hostCalls(send);
  return {
    async requestAppTelemetryStatus(machine: string): Promise<wire.RemoteTelemetryStatus> {
      return (await host.get(machine, wire.TELEMETRY_STATUS_PATH, answer('telemetry status', record({ status })))).status;
    },
    async requestAppTelemetrySaveAzure(machine: string, connectionString: string, ack?: wire.RemoteTelemetrySaveAcknowledgements): Promise<wire.RemoteTelemetryEnableResult> {
      need(filled(connectionString, wire.MAX_AZURE_CONNECTION_STRING_BYTES), 'Azure connection string');
      return host.post(machine, wire.TELEMETRY_SAVE_AZURE_PATH, withAck({ connectionString }, ack), answer('telemetry save-azure', enableResult));
    },
    async requestAppTelemetryClearAzure(machine: string): Promise<wire.RemoteTelemetryActionResult> {
      return host.post(machine, wire.TELEMETRY_CLEAR_AZURE_PATH, {}, answer('telemetry clear-azure', actionResult));
    },
    async requestAppTelemetrySaveOtlp(machine: string, input: wire.RemoteTelemetryOtlpConfigInput, ack?: wire.RemoteTelemetrySaveAcknowledgements): Promise<wire.RemoteTelemetryEnableResult> {
      need(isRecord(input) && filled(input.endpoint, wire.MAX_OTLP_ENDPOINT_BYTES) && Array.isArray(input.headers) && input.headers.length <= wire.MAX_OTLP_HEADERS, 'OTLP configuration');
      const { endpoint, headers } = input;
      need(headers.every(header => (
        isRecord(header) && Object.keys(header).every(key => key === 'name' || key === 'value')
        && fits(header.name, wire.MAX_OTLP_HEADER_NAME_BYTES) && fits(header.value, wire.MAX_OTLP_HEADER_VALUE_BYTES)
      )), 'OTLP header');
      return host.post(machine, wire.TELEMETRY_SAVE_OTLP_PATH, withAck({ endpoint, headers }, ack), answer('telemetry save-otlp', enableResult));
    },
    async requestAppTelemetryClearOtlp(machine: string): Promise<wire.RemoteTelemetryActionResult> {
      return host.post(machine, wire.TELEMETRY_CLEAR_OTLP_PATH, {}, answer('telemetry clear-otlp', actionResult));
    },
  };
}
