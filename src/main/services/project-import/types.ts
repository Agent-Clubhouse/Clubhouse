export const IMPORT_EFFECTS = [
  'Create the exact new destination directory and a shallow Git checkout of the reviewed branch and commit.',
  'Download repository objects using existing authorized Git credentials. Do not initialize submodules, run hooks, filters, setup or repository code.',
  'Register the checkout as a Clubhouse project and add Clubhouse ignore rules to .gitignore.',
  'Do not create, connect, configure or start an agent.',
] as const;

import type { ImportPhase, ImportPlan, ImportReceipt } from '../../../shared/project-import';
export type { ImportInput, RemoteIdentity, ImportPlan, ImportPhase, ImportReceipt, ImportStatus } from '../../../shared/project-import';

export interface ImportState {
  version: 1;
  plans: ImportPlan[];
  receipts: ImportReceipt[];
}

export class ImportError extends Error {
  constructor(public readonly reason: string, message: string) {
    super(message);
    this.name = 'ImportError';
  }
}

export class ImportAgentReceiptError extends ImportError {
  constructor(
    public readonly importId: string,
    public readonly projectId: string,
    public readonly config: import('../../../shared/types').DurableAgentConfig,
  ) {
    super('agent_receipt_save_failed', 'The agent was created and remains asleep, but its creation receipt could not be saved. Its durable operation association is retained. Reuse this agent id; retry only receipt reconciliation, never creation or connection restoration.');
  }
}

export const ACTIVE_PHASES: ReadonlySet<ImportPhase> = new Set([
  'reserved', 'initializing', 'fetching', 'checking_out', 'cloned', 'registering',
]);

export type BigIntDirectoryStat = { dev: bigint; ino: bigint };

export function directoryIdentity(stat: BigIntDirectoryStat): string {
  return `bigint:${stat.dev}:${stat.ino}`;
}

/**
 * Node fills Number Stats from libuv's unsigned 64-bit fields as doubles, while bigint Stats
 * hold the same bits as signed 64-bit values. Reinterpret as unsigned, then round, so an ID at
 * or above 2^63 formats exactly as older builds recorded it.
 */
function legacyStatNumber(value: bigint): number {
  return Number(BigInt.asUintN(64, value));
}

export function legacyDirectoryIdentity(stat: BigIntDirectoryStat): string {
  return `${legacyStatNumber(stat.dev)}:${legacyStatNumber(stat.ino)}`;
}

/** `recorded` in the form this build writes, or in the unmarked form of older ones. */
export function matchesDirectoryIdentity(stat: BigIntDirectoryStat, recorded: string | undefined): boolean {
  return recorded === directoryIdentity(stat) || recorded === legacyDirectoryIdentity(stat);
}

export function containsControlCharacters(value: string): boolean {
  return Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

export function validateGithubUrl(input: string): string {
  // Match the source, not a URL parser's normalized interpretation of dot segments, escapes or userinfo.
  const match = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?$/.exec(input);
  if (!match || /[\0-\x20\x7f]/.test(input) || match[1].endsWith('-') || match[1].includes('--')
    || !/[A-Za-z0-9_]/.test(match[2]) || match[2].startsWith('-') || match[2].includes('..')) {
    throw new ImportError('unsupported_url', 'Use only https://github.com/owner/repository (optionally .git), without credentials, escapes, query or fragment. SSH and other hosts are not supported.');
  }
  return `https://github.com/${match[1]}/${match[2]}.git`;
}

export function validateImportBranch(branch: string): string {
  if (branch.length > 200 || /[\0-\x20\x7f]/.test(branch) || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)
    || branch.includes('..') || branch.includes('//') || branch.includes('@{')
    || branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) {
    throw new ImportError('unsupported_branch', 'Choose an existing branch with a plain Git ref name (up to 200 characters); this importer does not accept revisions, options or special ref expressions.');
  }
  return branch;
}
