import { readdirSync } from 'node:fs';
import * as path from 'path';
import { expect, vi } from 'vitest';

export const E2E_DIR = path.resolve(__dirname, '..', 'e2e');

/** Enumerate files relative to e2e with platform-independent separators. */
export function e2eFiles(suffix: string, dir = E2E_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'fixtures' ? [] : e2eFiles(suffix, full);
    return entry.name.endsWith(suffix) ? [path.relative(E2E_DIR, full).split(path.sep).join('/')] : [];
  });
}

export async function loadConfig(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v as string);
  try {
    return (await import('../playwright.config')).default as { testIgnore?: string[]; testMatch?: string[] };
  } finally {
    vi.unstubAllEnvs();
  }
}

export function shardWrapperCases(
  match: (shard: string, lists: Record<string, string[]>) => string[],
  unknown: string, empty: string, unknownError: RegExp, emptyError: RegExp,
) {
  expect(match('1', { 1: ['a.spec.ts'] })).toEqual(['**/a.spec.ts']);
  expect(() => match(unknown, { 1: ['a.spec.ts'] })).toThrow(unknownError);
  expect(() => match(empty, empty === '1' ? { 1: [] } : { 1: ['a.spec.ts'], 2: [] })).toThrow(emptyError);
}
