/**
 * IPC for Settings → Logging → Telemetry export (spec §6.8). All validation
 * happens in main (here and in telemetry/control.ts); the renderer only ever
 * receives a masked TelemetryStatus, never a secret or the hash salt.
 */
import * as backfill from '../telemetry/backfill';
import { BACKFILL_DAY_CHOICES, type BackfillRange } from '../../shared/telemetry/settings-types';
import { ipcMain } from 'electron';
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
import { booleanArg, objectArg, stringArg, withHostSender, withHostValidatedArgs, type ArgValidator } from './validation';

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
      if (key === 'host') {
        if (typeof val !== 'string' || val.length > 300) invalid(`${argName}.host`, 'must be a host string');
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

const backfillRangeArg: ArgValidator<BackfillRange> = (value, argName) => {
  if (value !== 'all' && !(BACKFILL_DAY_CHOICES as readonly unknown[]).includes(value)) invalid(argName, `must be ${BACKFILL_DAY_CHOICES.join(', ')} or all`);
  return value as BackfillRange;
};

export function registerTelemetrySettingsHandlers(): void {
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.GET_STATUS, withHostSender(() => control.getStatus(), IPC.TELEMETRY_SETTINGS.GET_STATUS));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.SAVE_AZURE, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 4096 }), ackArg],
    (_e, connectionString, ack) => control.saveAzureConnectionString(connectionString, ack),
    IPC.TELEMETRY_SETTINGS.SAVE_AZURE,
  ));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.CLEAR_AZURE, withHostSender(() => control.clearAzureConnectionString(), IPC.TELEMETRY_SETTINGS.CLEAR_AZURE));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.SAVE_OTLP, withHostValidatedArgs(
    [otlpConfigArg, ackArg],
    (_e, input, ack) => control.saveOtlpConfig(input, ack),
    IPC.TELEMETRY_SETTINGS.SAVE_OTLP,
  ));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.CLEAR_OTLP, withHostSender(() => control.clearOtlpConfig(), IPC.TELEMETRY_SETTINGS.CLEAR_OTLP));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.SET_ENABLED, withHostValidatedArgs(
    [destinationArg, booleanArg(), ackArg],
    (_e, destination, enabled, ack) => control.setEnabled(destination, enabled, ack),
    IPC.TELEMETRY_SETTINGS.SET_ENABLED,
  ));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.SET_FILTER, withHostValidatedArgs(
    [destinationArg, levelArg, presetArg],
    (_e, destination, level, preset) => control.setFilter(destination, level, preset),
    IPC.TELEMETRY_SETTINGS.SET_FILTER,
  ));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.SET_ADVANCED, withHostValidatedArgs([advancedArg], (_e, input) => control.setAdvanced(input), IPC.TELEMETRY_SETTINGS.SET_ADVANCED));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.SEND_TEST, withHostValidatedArgs([destinationArg], (_e, destination) => control.sendTest(destination), IPC.TELEMETRY_SETTINGS.SEND_TEST));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.GET_PREVIEW, withHostSender(() => control.getPreview(), IPC.TELEMETRY_SETTINGS.GET_PREVIEW));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.RESET_ID, withHostSender(() => control.resetInstallId(), IPC.TELEMETRY_SETTINGS.RESET_ID));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.CLEAR_OFFLINE, withHostSender(() => control.clearOfflineQueue(), IPC.TELEMETRY_SETTINGS.CLEAR_OFFLINE));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.DELETE_LOCAL_DATA, withHostSender(() => control.deleteLocalData(), IPC.TELEMETRY_SETTINGS.DELETE_LOCAL_DATA));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.RESUME, withHostSender(() => control.resumeExport(), IPC.TELEMETRY_SETTINGS.RESUME));
  // Backfill on connect (#2920): nothing is sent until the user starts it.
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.BACKFILL_OFFER, withHostValidatedArgs([destinationArg], (_e, destination) => backfill.getBackfillOffer(destination), IPC.TELEMETRY_SETTINGS.BACKFILL_OFFER));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.BACKFILL_START, withHostValidatedArgs([destinationArg, backfillRangeArg], (_e, destination, range) => backfill.startBackfill(destination, range), IPC.TELEMETRY_SETTINGS.BACKFILL_START));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.BACKFILL_CANCEL, withHostValidatedArgs([destinationArg], (_e, destination) => backfill.cancelBackfill(destination), IPC.TELEMETRY_SETTINGS.BACKFILL_CANCEL));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.BACKFILL_STATUS, withHostValidatedArgs([destinationArg], (_e, destination) => backfill.getBackfillStatus(destination), IPC.TELEMETRY_SETTINGS.BACKFILL_STATUS));
  ipcMain.handle(IPC.TELEMETRY_SETTINGS.BACKFILL_DISMISS, withHostValidatedArgs([destinationArg], (_e, destination) => backfill.dismissBackfill(destination), IPC.TELEMETRY_SETTINGS.BACKFILL_DISMISS));
}
