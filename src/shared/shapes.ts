/**
 * Checks for records that come from disk or another computer. A description
 * names each field once, with its check; the TypeScript type follows from it:
 *
 *   export const isPoint = closedRecord({ x: whole(0), y: whole(0), label: optional(text(80)) });
 *   export type Point = Checked<typeof isPoint>;
 *
 * Fields are read once each, in the order written, and the first that doesn't
 * fit refuses the record. Rules between fields stay with the caller.
 */
import { hasAsciiControl } from './ascii-control';
import { isRecord, onlyKeys } from './records';

export type Check<T> = (value: unknown) => value is T;
type OptionalCheck<T> = Check<T> & { readonly optional: true };

type Fields = Record<string, Check<unknown>>;
type OptionalKey<F extends Fields> = { [K in keyof F]: F[K] extends { readonly optional: true } ? K : never }[keyof F];
type Flat<T> = { [K in keyof T]: T[K] };
type RecordOf<F extends Fields> = Flat<{ [K in Exclude<keyof F, OptionalKey<F>>]: Checked<F[K]> } & { [K in OptionalKey<F>]?: Checked<F[K]> }>;

/** The type a check admits. */
export type Checked<C> = C extends (value: unknown) => value is infer T ? T : never;

export const isString = (value: unknown): value is string => typeof value === 'string';
export const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
export const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

/** Text of `min` to `max` characters. */
export const text = (max: number, min = 0): Check<string> =>
  (value: unknown): value is string => isString(value) && value.length >= min && value.length <= max;

/** The same with no line breaks or other ASCII control characters, and never empty unless `min` is 0. */
export const line = (max: number, min = 1): Check<string> =>
  (value: unknown): value is string => text(max, min)(value) && !hasAsciiControl(value);

export const matching = (pattern: RegExp): Check<string> =>
  (value: unknown): value is string => isString(value) && pattern.test(value);

/** A whole number from `min` to `max`, by default the largest one JavaScript counts exactly. */
export const whole = (min: number, max = Number.MAX_SAFE_INTEGER): Check<number> =>
  (value: unknown): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

export const oneOf = <T extends string | number | boolean>(...choices: T[]): Check<T> =>
  (value: unknown): value is T => choices.includes(value as T);

/** A choice as its text. A list of just that text also passes, as it always has where this is used. */
export const oneOfText = <T extends string>(...choices: T[]): Check<T> =>
  (value: unknown): value is T => oneOf(...choices)(String(value));

/** Refuses null: the field is either left out (or undefined) or fits. */
export const optional = <T>(check: Check<T>): OptionalCheck<T> =>
  ((value: unknown): value is T => value === undefined || check(value)) as OptionalCheck<T>;

export const nullable = <T>(check: Check<T>): Check<T | null> =>
  (value: unknown): value is T | null => value === null || check(value);

export const either = <A, B>(first: Check<A>, second: Check<B>): Check<A | B> =>
  (value: unknown): value is A | B => first(value) || second(value);

export const listOf = <T>(check: Check<T>, max = Infinity): Check<T[]> =>
  (value: unknown): value is T[] => Array.isArray(value) && value.length <= max && value.every((item) => check(item));

/** A record used as a map: any names, and every value fits. */
export const mapOf = <T>(check: Check<T>): Check<Record<string, T>> =>
  (value: unknown): value is Record<string, T> => isRecord(value) && Object.values(value).every((item) => check(item));

export const allDifferent = <T>(items: readonly T[], by: (item: T) => string): boolean => new Set(items.map(by)).size === items.length;

/** A record whose named fields fit. Other fields are ignored. */
export const openRecord = <F extends Fields>(fields: F): Check<RecordOf<F>> => {
  const checks = Object.entries(fields);
  return (value: unknown): value is RecordOf<F> => isRecord(value) && checks.every(([name, check]) => check(value[name]));
};

/** A record with the named fields and no others. */
export const closedRecord = <F extends Fields>(fields: F): Check<RecordOf<F>> => {
  const names = Object.keys(fields);
  const fits = openRecord(fields);
  return (value: unknown): value is RecordOf<F> => isRecord(value) && onlyKeys(value, names) && fits(value);
};

/** A record with exactly as many fields as named, all of them required. */
export const exactRecord = <F extends Fields>(fields: F): Check<RecordOf<F>> => {
  const count = Object.keys(fields).length;
  const fits = openRecord(fields);
  return (value: unknown): value is RecordOf<F> => isRecord(value) && Object.keys(value).length === count && fits(value);
};

/** A copy of a record that fits: the described fields and nothing else, in the order written, without the undefined ones. */
export const copyFields = <T extends object>(fields: { [K in keyof T]-?: unknown }, record: T): T =>
  Object.fromEntries(Object.keys(fields).map((name) => [name, record[name as keyof T]]).filter(([, value]) => value !== undefined)) as T;
