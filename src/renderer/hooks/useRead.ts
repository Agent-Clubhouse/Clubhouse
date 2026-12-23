import { useEffect, useRef, useState } from 'react';

/** A read that throws before it returns a promise fails like any other. */
const start = <T>(read: () => Promise<T>) => new Promise<T>((resolve) => resolve(read()));

/**
 * Asks `read`, then hands its answer to `show` or why it failed to `fail`. What it
 * returns drops an answer still to come, so an effect can return it as its clean-up.
 */
export function readThen<T>(read: () => Promise<T>, show: (value: T) => void, fail: (err: unknown) => void = () => {}): () => void {
  let wanted = true;
  start(read).then(
    (value) => { if (wanted) show(value); },
    // telemetry-exempt: each caller explains what a failed read shows.
    (err: unknown) => { if (wanted) fail(err); },
  );
  return () => { wanted = false; };
}

/**
 * Shows a value main broadcasts: `read` once, then each one `follow` hears. A
 * broadcast that lands before the read is newer, so it is kept. Returns the clean-up.
 */
export function readAndFollow<T>(
  follow: (heard: (value: T) => void) => () => void, read: () => Promise<T>, show: (value: T) => void, fail?: (err: unknown) => void,
): () => void {
  let dropRead = () => {};
  const unfollow = follow((value) => { dropRead(); show(value); });
  dropRead = readThen(read, show, fail);
  return () => { dropRead(); unfollow(); };
}

/**
 * What `read` answers, asked while `active` and again whenever `deps` change.
 * `empty` shows until the first answer, while inactive and, unless `failed` says
 * otherwise, after a failure; a re-read keeps the last answer up until the new
 * one comes. An answer to an older read is dropped. The second item shows a
 * value the caller got another way.
 */
export function useRead<T>(
  active: boolean, read: () => Promise<T | null | undefined>, empty: T, deps: readonly unknown[], failed = empty,
): [T, (value: T) => void] {
  const [value, setValue] = useState(empty);
  useEffect(() => {
    if (!active) { setValue(empty); return undefined; }
    const show = (next: T | null | undefined) => setValue(next ?? empty);
    return readThen(read, show, () => show(failed));
  }, [active, ...deps]);
  return [value, setValue];
}

/**
 * What `read` answered about exactly `about`, or null until it has: nothing
 * read for another subject is ever shown. A failure answers `failed`. `again`
 * asks once more about the same subject, keeping its answer up meanwhile.
 */
export function useReadFor<T>(
  active: boolean,
  about: readonly unknown[],
  read: () => Promise<T>,
  failed: T,
  { again = [], onAnswer }: { again?: readonly unknown[]; onAnswer?: (value: T) => void } = {},
): T | null {
  const [held, setHeld] = useState<{ about: readonly unknown[]; value: T } | null>(null);
  const answered = useRef(onAnswer);
  answered.current = onAnswer;
  useEffect(() => {
    if (!active) return undefined;
    return readThen(read, (value) => {
      setHeld({ about, value });
      answered.current?.(value);
    }, () => setHeld({ about, value: failed }));
  }, [active, ...about, ...again]);
  return held?.about.every((part, i) => Object.is(part, about[i])) ? held.value : null;
}
