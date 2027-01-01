/** Takes a sign-in's tokens and client secret back out of whatever its service answers. */
import { isRecord } from '../../../shared/records';

const HIDDEN = '[hidden]';
/** Shorter values would also blank out ordinary words. */
const MIN_LENGTH = 8;
/** The latest values kept. A call that is still open may have been sent with one renewed since. */
const MAX_VALUES = 64;

/** The ways a value is written inside JSON text or an address. */
function written(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  return [
    value, json, json.replace(/\//g, '\\/'),
    // The two ways of writing an address differ for a space and ~ ! ' ( ). Half a character, which encodeURIComponent refuses, is replaced as the first one does.
    new URLSearchParams({ v: value }).toString().slice(2), encodeURIComponent(value.replace(/\p{Surrogate}/gu, '\uFFFD')),
  ];
}

/** Data with `scrub` applied to each text in it, names of fields included. */
export function scrubData(value: unknown, scrub: (text: string) => string): unknown {
  const data = (each: unknown): unknown => {
    if (typeof each === 'string') return scrub(each);
    if (typeof each === 'number') return scrub(String(each)) === String(each) ? each : HIDDEN;
    if (Array.isArray(each)) return each.map(data);
    if (isRecord(each)) return Object.fromEntries(Object.entries(each).map(([name, field]) => [scrub(name), data(field)]));
    return each;
  };
  return data(value);
}

export function createRedactor() {
  const values = new Set<string>();
  let pattern: RegExp | undefined;

  const text = (input: string): string => {
    if (!values.size) return input;
    // Longest first, so a value that starts with another one leaves nothing behind.
    pattern ??= new RegExp([...new Set([...values].flatMap(written))].sort((a, b) => b.length - a.length)
      .map((value) => value.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('|'), 'gi');
    return input.replace(pattern, HIDDEN);
  };

  return {
    add(...secrets: Array<string | undefined>): void {
      for (const secret of secrets) {
        if (!secret || secret.length < MIN_LENGTH) continue;
        // The one used last is dropped last.
        const known = values.delete(secret);
        values.add(secret);
        if (!known) pattern = undefined;
      }
      for (const oldest of values) {
        if (values.size <= MAX_VALUES) break;
        values.delete(oldest);
      }
    },
    text,
    data: (value: unknown): unknown => scrubData(value, text),
  };
}

export type Redactor = ReturnType<typeof createRedactor>;
