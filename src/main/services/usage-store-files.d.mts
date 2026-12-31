// Typings for usage-store-files.mjs.
import type { Stats } from 'fs';
import type { UsageRetentionDays } from '../../shared/usage-ledger';

export declare const USAGE_STORE_RETENTION_DAYS: null;
export declare const USAGE_PREFERENCES_FILE: string;
export declare const USAGE_BACKFILL_STATE_FILE: string;
export declare function readUsageFilePolicy(dir: string): { retentionDays: UsageRetentionDays; clearedAt?: number };
export declare const USAGE_DAY_FILE_MAX_BYTES: number;
export declare function usageFileDay(name: string): string | undefined;
export declare function oldestKeptUsageDay(now: number, retentionDays?: UsageRetentionDays): string | undefined;
export declare function requirePlainDir(dir: string): Stats;
export declare function openPlainFile(file: string, options?: { flags?: number; mode?: number; maxBytes?: number }): number;
export declare function removePlainFile(file: string): void;
export declare function keptUsageFiles(dir: string, since?: string, now?: number, retentionDays?: UsageRetentionDays): string[];
