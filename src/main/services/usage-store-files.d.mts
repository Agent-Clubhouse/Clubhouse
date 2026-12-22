// Typings for usage-store-files.mjs.
import type { Stats } from 'fs';

export declare const USAGE_STORE_RETENTION_DAYS: number;
export declare const USAGE_DAY_FILE_MAX_BYTES: number;
export declare function usageFileDay(name: string): string | undefined;
export declare function oldestKeptUsageDay(now: number): string;
export declare function requirePlainDir(dir: string): Stats;
export declare function openPlainFile(file: string, options?: { flags?: number; mode?: number; maxBytes?: number }): number;
export declare function removePlainFile(file: string): void;
export declare function keptUsageFiles(dir: string, since?: string, now?: number): string[];
