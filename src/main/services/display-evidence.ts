/** What every display reader asks of a saved id, folder or date, and of the evidence it read. */
import * as path from 'path';
import { hasAsciiControl } from '../../shared/ascii-control';
import type { DisplayReceipt } from './display-settings';

export const isId = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 200 && !hasAsciiControl(v);
/** An id of this computer's own: no computer part and no key separator. */
export const isLocalId = (v: unknown): v is string => isId(v) && !v.includes('@') && !v.includes('||');
export const isFolder = (v: unknown): v is string => typeof v === 'string' && !!v && v.length <= 4096 && path.isAbsolute(v) && !v.includes('\0');
export const isDate = (v: unknown): v is string => typeof v === 'string' && v.length <= 128 && Number.isFinite(Date.parse(v));

export const isCurrent = (receipt: DisplayReceipt): boolean => {
  try { return receipt.current(); }
  catch { return false; } // telemetry-exempt: a receipt that cannot be checked withholds what was read.
};

/** Current while every one of them is. A function of its own, so the receipt keeps no document or file budget alive. */
export function combineReceipts(receipts: readonly DisplayReceipt[]): DisplayReceipt {
  const captured = [...new Set(receipts)];
  return { current: () => captured.every(isCurrent) };
}
