import { useEffect, useRef, useState } from 'react';

/** A read that throws before it returns a promise fails like any other. */
const start = <T>(read: () => Promise<T>) => new Promise<T>((resolve) => resolve(read()));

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
    let alive = true;
    const show = (next: T | null | undefined) => { if (alive) setValue(next ?? empty); };
    // telemetry-exempt: a failed read shows `failed`, which each caller explains.
    start(read).then(show, () => show(failed));
    return () => { alive = false; };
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
    let alive = true;
    start(read).then(
      (value) => {
        if (!alive) return;
        setHeld({ about, value });
        answered.current?.(value);
      },
      // telemetry-exempt: a failed read shows `failed`, which each caller explains.
      () => { if (alive) setHeld({ about, value: failed }); },
    );
    return () => { alive = false; };
  }, [active, ...about, ...again]);
  return held?.about.every((part, i) => Object.is(part, about[i])) ? held.value : null;
}
