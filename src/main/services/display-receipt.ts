import type { DisplayReceipt, DisplayValue } from './display-settings';

/** What a display value says and where from, without when it was read. */
export const displayAnswer = (item: DisplayValue<unknown>) => ({ state: item.state, value: item.state === 'ok' ? item.value : undefined,
  sources: item.inputs.map(({ field, source }) => ({ field, source })) });

/** A display value as text, without when and where its parts were read. */
export const withoutInputs = (value: unknown): string => JSON.stringify(value, (key, part) => key === 'inputs' ? undefined : part);

export const isCurrent = (receipt: DisplayReceipt): boolean => {
  try { return receipt.current(); }
  catch { return false; /* telemetry-exempt: a receipt that cannot be checked withholds what was read. */ }
};

/** Reads once and leaves a receipt that is current while reading again gives the same `answer`. */
export function readWithReceipt<T>(read: () => T, answer: (value: NoInfer<T>) => unknown, receipts: DisplayReceipt[] | undefined): T {
  const value = read();
  if (receipts) {
    const admitted = JSON.stringify(answer(value));
    receipts.push({ current: () => {
      try { return JSON.stringify(answer(read())) === admitted; }
      // telemetry-exempt: what can't be read again is no longer current.
      catch { return false; }
    } });
  }
  return value;
}
