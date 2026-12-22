/**
 * Plain requests to another computer: what must be right before one is sent, and how its answer is read.
 *
 * An answer is read by a small description of its shape. `record` keeps only the fields it names, so
 * nothing else the host sent goes further; `checked` looks at the named fields and passes the whole
 * value on. Either way, one wrong field refuses the answer.
 */
import { isPlainObject } from '../../shared/remote-connections-parity';

export type HostMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export type HostSend = (machine: string, method: HostMethod, path: string, body?: Record<string, unknown>) => Promise<unknown>;

/** Gives the value back with its type, or throws. */
export type Read<T> = (value: unknown) => T;
/** `what` completes "Invalid <what> response". */
export interface Answer<T> { what: string; read: Read<T> }
export const answer = <T>(what: string, read: Read<T>): Answer<T> => ({ what, read });

/** Refuses before anything is sent. */
export function need(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Error(`Invalid ${what}`);
}

export function needPage(page: { offset?: number; limit?: number } | undefined, maxLimit: number): void {
  const { offset, limit } = page ?? {};
  need(offset === undefined || (Number.isSafeInteger(offset) && offset >= 0), 'offset');
  need(limit === undefined || (Number.isSafeInteger(limit) && limit >= 1 && limit <= maxLimit), 'limit');
}

/** Without an `answer`, what the host sent is passed on unread, as the type the caller names. */
export function hostCalls(send: HostSend) {
  const call = async <T>(machine: string, method: HostMethod, path: string, body?: object, expected?: Answer<T>): Promise<T> => {
    const value = await send(machine, method, path, body as Record<string, unknown> | undefined);
    if (!expected) return value as T;
    // telemetry-exempt: the caller is told; the answer itself is never repeated.
    try { return expected.read(value); } catch { throw new Error(`Invalid ${expected.what} response`); }
  };
  return {
    get: <T>(machine: string, path: string, expected?: Answer<T>) => call(machine, 'GET', path, undefined, expected),
    post: <T>(machine: string, path: string, body: object, expected?: Answer<T>) => call(machine, 'POST', path, body, expected),
    patch: <T>(machine: string, path: string, body: object, expected?: Answer<T>) => call(machine, 'PATCH', path, body, expected),
  };
}

const refuse = (): never => { throw new Error('Unexpected value'); };

export const matching = <T>(is: (value: unknown) => value is T): Read<T> => value => (is(value) ? value : refuse());
export const text = matching((value): value is string => typeof value === 'string');
export const bool = matching((value): value is boolean => typeof value === 'boolean');
export const num = matching((value): value is number => Number.isFinite(value));
export const count = matching((value): value is number => Number.isSafeInteger(value) && (value as number) >= 0);
export const anyRecord = matching(isPlainObject);
export const anyList = matching((value): value is unknown[] => Array.isArray(value));
/** A field that must not be there. */
export const absent: Read<undefined> = value => (value === undefined ? undefined : refuse());

export const oneOf = <const T extends string | boolean>(...allowed: readonly T[]): Read<T> => matching((value): value is T => (allowed as readonly unknown[]).includes(value));
export const optional = <T>(read: Read<T>): Read<T | undefined> => value => (value === undefined ? undefined : read(value));
export const nullable = <T>(read: Read<T>): Read<T | null> => value => (value === null ? null : read(value));
/** An optional yes or no of which only a yes is passed on. */
export const onlyTrue: Read<true | undefined> = value => optional(bool)(value) || undefined;
export const listOf = <T>(read: Read<T>): Read<T[]> => value => anyList(value).map(entry => read(entry));
export const either = <A, B>(first: Read<A>, second: Read<B>): Read<A | B> => value => {
  // telemetry-exempt: the second description decides.
  try { return first(value); } catch { return second(value); }
};

/** Only the named fields, without those the host left out. */
export const record = <Fields extends Record<string, Read<unknown>>>(fields: Fields): Read<{ [Name in keyof Fields]: ReturnType<Fields[Name]> }> => value => {
  const from = anyRecord(value);
  const read = Object.entries(fields).map(([name, field]) => [name, field(from[name])]);
  return Object.fromEntries(read.filter(([, kept]) => kept !== undefined));
};

/** The value as sent, once its named fields are right. */
export const checked = <T>(fields: { [Name in keyof T]?: Read<unknown> }): Read<T> => value => {
  const from = anyRecord(value);
  for (const [name, field] of Object.entries(fields) as Array<[string, Read<unknown>]>) field(from[name]);
  return value as T;
};
/** The value as sent, once every entry is right. */
export const dictionaryOf = <T>(read: Read<T>): Read<Record<string, T>> => value => {
  for (const entry of Object.values(anyRecord(value))) read(entry);
  return value as Record<string, T>;
};
