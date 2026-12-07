import { withSettingsSurface } from '../services/settings-audit';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import type { DigestSince } from '../../shared/group-project-types';
import { parseDigestSince } from '../../shared/digest-since';
import { withHostListener, withHostSender } from './host-sender';

export {
  assertHostSender,
  getHostEntryUrl,
  HOST_SENDER_GUARDED,
  HOST_SENDER_REFUSED_ERROR,
  isHostGuardedHandler,
  isHostSender,
  setHostEntryUrl,
  withHostListener,
  withHostSender,
} from './host-sender';

type IpcEvent = IpcMainEvent | IpcMainInvokeEvent;
type IpcHandler<Args extends unknown[], Result> = (event: IpcEvent, ...args: Args) => Result;

export type ArgValidator<T> = (value: unknown, argName: string) => T;

function fail(argName: string, message: string): never {
  throw new Error(`${argName} ${message}`);
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

export function stringArg(options: { minLength?: number; maxLength?: number; optional: true }): ArgValidator<string | undefined>;
export function stringArg(options?: { minLength?: number; maxLength?: number; optional?: false }): ArgValidator<string>;
export function stringArg(options: { minLength?: number; maxLength?: number; optional?: boolean } = {}): ArgValidator<string | undefined> {
  const { minLength = 1, maxLength, optional = false } = options;

  return (value, argName) => {
    if (optional && value === undefined) return undefined;
    if (typeof value !== 'string') {
      fail(argName, `must be a string, received ${describeType(value)}`);
    }
    if (value.length < minLength) {
      fail(argName, `must be at least ${minLength} character${minLength === 1 ? '' : 's'}`);
    }
    if (maxLength !== undefined && value.length > maxLength) {
      fail(argName, `must be at most ${maxLength} characters`);
    }
    return value;
  };
}

export function booleanArg(options: { optional: true }): ArgValidator<boolean | undefined>;
export function booleanArg(options?: { optional?: false }): ArgValidator<boolean>;
export function booleanArg(options: { optional?: boolean } = {}): ArgValidator<boolean | undefined> {
  const { optional = false } = options;

  return (value, argName) => {
    if (optional && value === undefined) return undefined;
    if (typeof value !== 'boolean') {
      fail(argName, `must be a boolean, received ${describeType(value)}`);
    }
    return value;
  };
}

export function numberArg(options: { integer?: boolean; min?: number; optional: true }): ArgValidator<number | undefined>;
export function numberArg(options?: { integer?: boolean; min?: number; optional?: false }): ArgValidator<number>;
export function numberArg(options: { integer?: boolean; min?: number; optional?: boolean } = {}): ArgValidator<number | undefined> {
  const { integer = false, min, optional = false } = options;

  return (value, argName) => {
    if (optional && value === undefined) return undefined;
    if (typeof value !== 'number' || Number.isNaN(value)) {
      fail(argName, `must be a number, received ${describeType(value)}`);
    }
    if (integer && !Number.isInteger(value)) {
      fail(argName, 'must be an integer');
    }
    if (min !== undefined && value < min) {
      fail(argName, `must be greater than or equal to ${min}`);
    }
    return value;
  };
}

export function arrayArg<T>(itemValidator: ArgValidator<T>, options: { optional: true; maxLength?: number }): ArgValidator<T[] | undefined>;
export function arrayArg<T>(itemValidator: ArgValidator<T>, options?: { optional?: false; maxLength?: number }): ArgValidator<T[]>;
export function arrayArg<T>(itemValidator: ArgValidator<T>, options: { optional?: boolean; maxLength?: number } = {}): ArgValidator<T[] | undefined> {
  const { optional = false, maxLength } = options;

  return (value, argName) => {
    if (optional && value === undefined) return undefined;
    if (!Array.isArray(value)) {
      fail(argName, `must be an array, received ${describeType(value)}`);
    }
    if (maxLength !== undefined && value.length > maxLength) {
      fail(argName, `must have at most ${maxLength} items, received ${value.length}`);
    }
    return value.map((item, index) => itemValidator(item, `${argName}[${index}]`));
  };
}

export function objectArg<T extends object>(options: {
  optional: true;
  validate?: (value: T, argName: string) => void;
}): ArgValidator<T | undefined>;
export function objectArg<T extends object>(options?: {
  optional?: false;
  validate?: (value: T, argName: string) => void;
}): ArgValidator<T>;
export function objectArg<T extends object>(options: {
  optional?: boolean;
  validate?: (value: T, argName: string) => void;
} = {}): ArgValidator<T | undefined> {
  const { optional = false, validate } = options;

  return (value, argName) => {
    if (optional && value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      fail(argName, `must be an object, received ${describeType(value)}`);
    }
    const typedValue = value as T;
    validate?.(typedValue, argName);
    return typedValue;
  };
}

export function optional<T>(validator: ArgValidator<T>): ArgValidator<T | undefined> {
  return (value, argName) => (value === undefined ? undefined : validator(value, argName));
}

/**
 * A single URL path segment (e.g. a Goobers `runId`/`gaggle`/`workflow`/
 * `stage`) that will be `encodeURIComponent`'d and interpolated into an
 * upstream URL path. Rejects anything that could smuggle a path traversal
 * or an extra path segment through the encoding step: raw or encoded
 * slashes/backslashes, `.`/`..`, and absolute paths.
 */
export function pathSegmentArg(options: { optional: true }): ArgValidator<string | undefined>;
export function pathSegmentArg(options?: { optional?: false }): ArgValidator<string>;
export function pathSegmentArg(options: { optional?: boolean } = {}): ArgValidator<string | undefined> {
  const { optional: isOptional = false } = options;

  return (value, argName) => {
    if (isOptional && value === undefined) return undefined;
    if (typeof value !== 'string' || value.length === 0) {
      fail(argName, `must be a non-empty string, received ${describeType(value)}`);
    }
    if (value !== encodeURIComponent(value)) {
      fail(argName, 'must not contain path or URL-reserved characters');
    }
    if (value === '.' || value === '..') {
      fail(argName, 'must not be a relative path segment');
    }
    return value;
  };
}

function validateArgs<Args extends unknown[]>(args: unknown[], validators: { [K in keyof Args]: ArgValidator<Args[K]> }): Args {
  return validators.map((validator, index) => validator(args[index], `arg${index + 1}`)) as Args;
}

export function withValidatedArgs<Args extends unknown[], Result>(
  validators: { [K in keyof Args]: ArgValidator<Args[K]> },
  handler: IpcHandler<Args, Result>,
): IpcHandler<Args, Result> {
  return (event, ...rawArgs) => {
    const args = validateArgs(rawArgs, validators);
    // Whatever this writes, the app's own window asked (#2671).
    return withSettingsSurface('ui', undefined, () => handler(event, ...args));
  };
}

/**
 * Combines structural host-sender enforcement (`assertHostSender`) with
 * argument validation (`withValidatedArgs`) for `ipcMain.handle` handlers.
 * The sender check runs first so untrusted subframe/guest senders are refused
 * before validation or settings audit surfaces are entered.
 */
export function withHostValidatedArgs<Args extends unknown[], Result>(
  validators: { [K in keyof Args]: ArgValidator<Args[K]> },
  handler: IpcHandler<Args, Result>,
  channel?: string,
): IpcHandler<Args, Result> {
  return withHostSender(withValidatedArgs(validators, handler), channel) as IpcHandler<Args, Result>;
}

/**
 * Combines non-throwing structural host-sender enforcement (`isHostSender`)
 * with argument validation (`withValidatedArgs`) for fire-and-forget
 * `ipcMain.on` listeners. Refused senders log a `core:security` warning and
 * return without throwing.
 */
export function withHostValidatedListener<Args extends unknown[]>(
  validators: { [K in keyof Args]: ArgValidator<Args[K]> },
  handler: IpcHandler<Args, void>,
  channel?: string,
): IpcHandler<Args, void> {
  return withHostListener(withValidatedArgs(validators, handler), channel) as IpcHandler<Args, void>;
}

/**
 * `since` for a bulletin digest: a single ISO timestamp, or a per-channel
 * `channel -> ISO timestamp` map.
 *
 * Lives here rather than beside one handler because two IPC boundaries take
 * this value — the local group-project digest and the annex client's proxy to
 * a satellite — and both must enforce identical bounds and prototype-key
 * rejection. The rules themselves are in the shared parser, which the
 * satellite's HTTP handler also uses.
 */
export function digestSinceArg(): ArgValidator<DigestSince | undefined> {
  return (value, argName) => parseDigestSince(value, argName);
}
