/**
 * A Git operation someone started in a worktree and has not finished. Git keeps its state in its record of the
 * worktree, not in the folder. That can include uncommitted changes it set aside, which `git status` doesn't show.
 */
import { lstatSync } from 'node:fs';
import * as path from 'node:path';
import type { GitOperation } from '../../shared/types';
import { claimedGitDir } from './agent-folder-review';

/** What Git leaves in the record until the operation ends. The first match names it. */
const MARKS: ReadonlyArray<readonly [string, GitOperation]> = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply/applying', 'git am'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['MERGE_AUTOSTASH', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['sequencer', 'cherry-pick'],
  ['BISECT_LOG', 'bisect'],
];

/** Throws when the record can't be read, so a caller doesn't take that for "none". */
export function unfinishedInRecord(record: string): GitOperation | undefined {
  return MARKS.find(([name]) => lstatSync(path.join(record, name), { throwIfNoEntry: false }))?.[1];
}

/** The unfinished operation in the worktree at `folder`, from the record its `.git` file names. */
export function unfinishedGitOperation(folder: string): GitOperation | undefined {
  const record = claimedGitDir(folder);
  return record ? unfinishedInRecord(record) : undefined;
}
