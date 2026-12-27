import { request } from './request';
import { IPC } from '../shared/ipc-channels';
import type { TelemetryLevel } from '../shared/telemetry/attributes';
import type {
  OtlpHeaderInput,
  OtlpTemporality,
  TelemetryAcknowledgements,
  TelemetryActionResult,
  TelemetryEnableResult,
  TelemetryFilterPreset,
  TelemetryPreviewItem,
  TelemetryStatus,
  TelemetryTestReport,
} from '../shared/telemetry/settings-types';


export const telemetrySettings = {
  telemetrySettings: {
    getStatus: request<[], TelemetryStatus>(IPC.TELEMETRY_SETTINGS.GET_STATUS, 0),
    saveAzure: request<[connectionString: string, ack?: TelemetryAcknowledgements], TelemetryEnableResult>(IPC.TELEMETRY_SETTINGS.SAVE_AZURE, 2),
    clearAzure: request<[], TelemetryActionResult>(IPC.TELEMETRY_SETTINGS.CLEAR_AZURE, 0),
    saveOtlp: request<[input: { endpoint: string; headers: OtlpHeaderInput[] }, ack?: TelemetryAcknowledgements], TelemetryEnableResult>(
      IPC.TELEMETRY_SETTINGS.SAVE_OTLP, 2),
    clearOtlp: request<[], TelemetryActionResult>(IPC.TELEMETRY_SETTINGS.CLEAR_OTLP, 0),
    setEnabled: request<[destinationId: string, enabled: boolean, ack?: TelemetryAcknowledgements], TelemetryEnableResult>(
      IPC.TELEMETRY_SETTINGS.SET_ENABLED, 3),
    setFilter: request<[destinationId: string, level: TelemetryLevel, preset: TelemetryFilterPreset], TelemetryActionResult>(
      IPC.TELEMETRY_SETTINGS.SET_FILTER, 3),
    setAdvanced: request<[input: { sampleRate?: number; otlpTemporality?: OtlpTemporality }], TelemetryActionResult>(
      IPC.TELEMETRY_SETTINGS.SET_ADVANCED, 1),
    sendTest: request<[destinationId: string], TelemetryTestReport>(IPC.TELEMETRY_SETTINGS.SEND_TEST, 1),
    getPreview: request<[], TelemetryPreviewItem[]>(IPC.TELEMETRY_SETTINGS.GET_PREVIEW, 0),
    resetId: request<[], TelemetryActionResult>(IPC.TELEMETRY_SETTINGS.RESET_ID, 0),
    clearOffline: request<[], TelemetryActionResult>(IPC.TELEMETRY_SETTINGS.CLEAR_OFFLINE, 0),
    deleteLocalData: request<[], TelemetryActionResult>(IPC.TELEMETRY_SETTINGS.DELETE_LOCAL_DATA, 0),
    resume: request<[], TelemetryActionResult>(IPC.TELEMETRY_SETTINGS.RESUME, 0),
  },
};
