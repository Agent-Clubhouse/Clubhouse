/**
 * IPC for Settings → Logging → Telemetry export (spec §6.8). All validation
 * happens in main (here and in telemetry/control.ts); the renderer only ever
 * receives a masked TelemetryStatus, never a secret or the hash salt.
 */
import { IPC } from '../../shared/ipc-channels';
import { TELEMETRY_LEVELS, type TelemetryLevel } from '../../shared/telemetry/attributes';
import {
  TELEMETRY_DESTINATION_KINDS,
  TELEMETRY_FILTER_PRESETS,
  type OtlpHeaderInput,
  type TelemetryAcknowledgements,
  type TelemetryFilterPreset,
} from '../../shared/telemetry/settings-types';
import * as control from '../telemetry/control';
import { booleanArg, objectArg, stringArg, type ArgValidator } from './validation';
import { handle, handleNoArgs } from './handle';

function invalid(argName: string, message: string): never {
  throw new Error(`Invalid argument ${argName}: ${message}`);
}

/** Destination ids are the kinds today (one destination per kind). */
const destinationArg: ArgValidator<string> = (value, argName) => {
  if (typeof value !== 'string' || !(TELEMETRY_DESTINATION_KINDS as readonly string[]).includes(value)) {
    invalid(argName, `must be one of ${TELEMETRY_DESTINATION_KINDS.join(', ')}`);
  }
  return value as string;
};

const presetArg: ArgValidator<TelemetryFilterPreset> = (value, argName) => {
  if (!TELEMETRY_FILTER_PRESETS.includes(value as TelemetryFilterPreset)) invalid(argName, `must be one of ${TELEMETRY_FILTER_PRESETS.join(', ')}`);
  return value as TelemetryFilterPreset;
};

const levelArg: ArgValidator<TelemetryLevel> = (value, argName) => {
  if (!TELEMETRY_LEVELS.includes(value as TelemetryLevel)) invalid(argName, 'must be errors, standard or detailed');
  return value as TelemetryLevel;
};

const ackArg = objectArg<TelemetryAcknowledgements>({
  optional: true,
  validate: (v, argName) => {
    for (const [key, val] of Object.entries(v)) {
      if (key === 'host' || key === 'followHost') {
        if (typeof val !== 'string' || val.length > 300) invalid(`${argName}.${key}`, 'must be a host string');
      } else if (key === 'consent' || key === 'weakStorage') {
        if (typeof val !== 'boolean') invalid(`${argName}.${key}`, 'must be a boolean');
      } else {
        invalid(`${argName}.${key}`, 'is not a recognized field');
      }
    }
  },
});

const otlpConfigArg = objectArg<control.OtlpConfigInput>({
  validate: (v, argName) => {
    if (typeof v.endpoint !== 'string' || v.endpoint.length > 2048) invalid(`${argName}.endpoint`, 'must be a string');
    if (!Array.isArray(v.headers) || v.headers.length > 20) invalid(`${argName}.headers`, 'must be an array of at most 20 headers');
    v.headers.forEach((h: OtlpHeaderInput, i) => {
      if (!h || typeof h.name !== 'string' || h.name.length > 128) invalid(`${argName}.headers[${i}].name`, 'must be a string');
      if (h.value !== undefined && (typeof h.value !== 'string' || h.value.length > 8192)) {
        invalid(`${argName}.headers[${i}].value`, 'must be a string');
      }
    });
  },
});

const advancedArg = objectArg<control.AdvancedInput>({
  validate: (v, argName) => {
    if (v.sampleRate !== undefined && typeof v.sampleRate !== 'number') invalid(`${argName}.sampleRate`, 'must be a number');
    if (v.otlpTemporality !== undefined && v.otlpTemporality !== 'cumulative' && v.otlpTemporality !== 'delta') {
      invalid(`${argName}.otlpTemporality`, 'must be cumulative or delta');
    }
  },
});

export function registerTelemetrySettingsHandlers(): void {
  handleNoArgs(IPC.TELEMETRY_SETTINGS.GET_STATUS, () => control.getStatus());
  handle(IPC.TELEMETRY_SETTINGS.SAVE_AZURE, [stringArg({ minLength: 1, maxLength: 4096 }), ackArg], control.saveAzureConnectionString);
  handleNoArgs(IPC.TELEMETRY_SETTINGS.CLEAR_AZURE, () => control.clearAzureConnectionString());
  handle(IPC.TELEMETRY_SETTINGS.SAVE_OTLP, [otlpConfigArg, ackArg], control.saveOtlpConfig);
  handleNoArgs(IPC.TELEMETRY_SETTINGS.CLEAR_OTLP, () => control.clearOtlpConfig());
  handle(IPC.TELEMETRY_SETTINGS.SET_ENABLED, [destinationArg, booleanArg(), ackArg], control.setEnabled);
  handle(IPC.TELEMETRY_SETTINGS.SET_FILTER, [destinationArg, levelArg, presetArg], control.setFilter);
  handle(IPC.TELEMETRY_SETTINGS.SET_ADVANCED, [advancedArg], control.setAdvanced);
  handle(IPC.TELEMETRY_SETTINGS.SEND_TEST, [destinationArg], control.sendTest);
  handleNoArgs(IPC.TELEMETRY_SETTINGS.GET_PREVIEW, () => control.getPreview());
  handleNoArgs(IPC.TELEMETRY_SETTINGS.RESET_ID, () => control.resetInstallId());
  handleNoArgs(IPC.TELEMETRY_SETTINGS.CLEAR_OFFLINE, () => control.clearOfflineQueue());
  handleNoArgs(IPC.TELEMETRY_SETTINGS.DELETE_LOCAL_DATA, () => control.deleteLocalData());
  handleNoArgs(IPC.TELEMETRY_SETTINGS.RESUME, () => control.resumeExport());
}
