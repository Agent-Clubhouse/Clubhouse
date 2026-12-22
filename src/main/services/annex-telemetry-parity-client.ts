/** Another computer's telemetry settings and history upload (#4665). Its answers hold no credentials, and nothing it adds is passed on. */
import { TELEMETRY_LEVELS } from '../../shared/telemetry/attributes';
import {
  TELEMETRY_FILTER_PRESETS, type BackfillOffer, type BackfillRange, type BackfillStatus, type TelemetryDestinationKind,
} from '../../shared/telemetry/settings-types';
import * as wire from '../../shared/remote-telemetry-parity';
import { isPlainObject } from '../../shared/remote-connections-parity';
import {
  answer, bool, count, hostCalls, listOf, matching, need, nullable, num, oneOf, onlyTrue, optional, record, text, type HostSend, type Read,
} from './annex-host-call';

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
const actionResult: Read<wire.RemoteTelemetryActionResult> = value => (isPlainObject(value) && value.ok === true ? done(value) : refused(value));
const enableResult: Read<wire.RemoteTelemetryEnableResult> = value => (
  isPlainObject(value) && value.ok === false && value.reason === 'needs_confirmation' && Array.isArray(value.needs) ? unconfirmed(value) : actionResult(value)
);

const offer: Read<BackfillOffer> = record({ destinationId: destinationKind, until: num, oldest: num, days: num, bytes: num, resuming: onlyTrue });
const backfill: Read<BackfillStatus> = record({
  destinationId: destinationKind, state: oneOf('running', 'done', 'failed', 'cancelled'), spans: num, logs: num, metricPoints: num, filtered: num, runsDone: num, runsTotal: num, reason: optional(text),
});

const fits = (value: unknown, maxBytes: number): value is string => typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= maxBytes;
const filled = (value: unknown, maxBytes: number): value is string => fits(value, maxBytes) && value.trim().length > 0;

/** Named fields only: `ack` when the person confirmed something. */
function withAck(body: object, ack: wire.RemoteTelemetrySaveAcknowledgements | undefined): object {
  if (ack === undefined) return body;
  need(isPlainObject(ack) && Object.entries(ack).every(([name, value]) => (
    name === 'host' ? value !== '' && fits(value, wire.MAX_TELEMETRY_ACK_HOST_BYTES) : name === 'weakStorage' && typeof value === 'boolean'
  )), 'telemetry acknowledgements');
  return { ...body, ack: { ...ack } };
}

export function telemetryParityCalls(send: HostSend) {
  const host = hostCalls(send);
  const needDestination = (destination: TelemetryDestinationKind) => need(wire.isValidTelemetryDestinationKind(destination), 'telemetry destination');
  const settle = async (machine: string, destination: TelemetryDestinationKind, path: (destination: TelemetryDestinationKind) => string, what: string): Promise<void> => {
    needDestination(destination);
    await host.post(machine, path(destination), {}, answer(what, record({ ok: oneOf(true) })));
  };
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
      need(isPlainObject(input) && filled(input.endpoint, wire.MAX_OTLP_ENDPOINT_BYTES) && Array.isArray(input.headers) && input.headers.length <= wire.MAX_OTLP_HEADERS, 'OTLP configuration');
      const { endpoint, headers } = input;
      need(headers.every(header => (
        isPlainObject(header) && Object.keys(header).every(key => key === 'name' || key === 'value')
        && fits(header.name, wire.MAX_OTLP_HEADER_NAME_BYTES) && fits(header.value, wire.MAX_OTLP_HEADER_VALUE_BYTES)
      )), 'OTLP header');
      return host.post(machine, wire.TELEMETRY_SAVE_OTLP_PATH, withAck({ endpoint, headers }, ack), answer('telemetry save-otlp', enableResult));
    },
    async requestAppTelemetryClearOtlp(machine: string): Promise<wire.RemoteTelemetryActionResult> {
      return host.post(machine, wire.TELEMETRY_CLEAR_OTLP_PATH, {}, answer('telemetry clear-otlp', actionResult));
    },
    async requestAppTelemetryBackfillOffer(machine: string, destination: TelemetryDestinationKind): Promise<BackfillOffer | null> {
      needDestination(destination);
      return (await host.get(machine, wire.telemetryBackfillOfferPath(destination), answer('telemetry backfill-offer', record({ offer: nullable(offer) })))).offer;
    },
    async requestAppTelemetryBackfillStatus(machine: string, destination: TelemetryDestinationKind): Promise<BackfillStatus | null> {
      needDestination(destination);
      return (await host.get(machine, wire.telemetryBackfillStatusPath(destination), answer('telemetry backfill-status', record({ status: nullable(backfill) })))).status;
    },
    async requestAppTelemetryBackfillStart(machine: string, destination: TelemetryDestinationKind, range: BackfillRange): Promise<wire.RemoteBackfillStartResponse> {
      needDestination(destination);
      need(wire.isValidBackfillRange(range), 'backfill range');
      const started = await host.post(machine, wire.telemetryBackfillStartPath(destination), { range }, answer('telemetry backfill-start', record({ ok: bool, reason: optional(text) })));
      return started.ok ? { ok: true } : started;
    },
    requestAppTelemetryBackfillCancel: (machine: string, destination: TelemetryDestinationKind) => settle(machine, destination, wire.telemetryBackfillCancelPath, 'telemetry backfill-cancel'),
    requestAppTelemetryBackfillDismiss: (machine: string, destination: TelemetryDestinationKind) => settle(machine, destination, wire.telemetryBackfillDismissPath, 'telemetry backfill-dismiss'),
  };
}
