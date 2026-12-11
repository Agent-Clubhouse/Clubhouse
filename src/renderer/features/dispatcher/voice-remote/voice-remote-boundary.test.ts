/**
 * The remote call's renderer code can't answer an approval. The call screen
 * shows the host's approvals only through the slot RemoteDispatcherCall fills
 * (outside this folder), so no file here names an answer path.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = __dirname;
const FORBIDDEN = [
  'respondPermission', 'answerQuestion', 'useChatActions', 'resolveGrant', 'answerGrantRequest', 'answerRemoteGrantRequest', 'answerRemoteApproval',
  'PermissionCard', 'QuestionCard', 'PendingApprovals', 'RemoteApprovals', 'VoiceCallApprovals', 'RemoteVoiceCallApprovals',
  'ApprovalDock', 'grantRequestStore', 'useGrantRequestStore', 'InlineApproval',
];

const files = fs.readdirSync(DIR).filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.(ts|tsx)$/.test(f)).map((f) => path.join(DIR, f));

describe('the remote voice boundary', () => {
  it('covers the remote call files', () => {
    expect(files.map((f) => path.basename(f))).toEqual(expect.arrayContaining(['remote-voice-call.ts', 'useRemoteVoiceCall.ts', 'RemoteVoiceCallControls.tsx']));
  });

  it.each(FORBIDDEN)('no remote voice file names %s', (name) => {
    expect(files.filter((f) => new RegExp(`\\b${name}\\b`).test(fs.readFileSync(f, 'utf8'))).map((f) => path.basename(f))).toEqual([]);
  });
});
