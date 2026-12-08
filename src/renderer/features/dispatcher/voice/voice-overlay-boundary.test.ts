/**
 * The renderer's voice code can't answer an approval. The call screen shows
 * approval cards only through the slot the Dispatcher view fills
 * (VoiceCallApprovals, outside this folder), so no file here names an answer
 * path or imports one, and the approval slot imports nothing from voice: the
 * voice session has no way to reach a card.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const VOICE_DIR = __dirname;
const APPROVALS = path.join(__dirname, '..', 'VoiceCallApprovals.tsx');

/** Names that answer, or render something that answers, a request a person must answer. */
const FORBIDDEN = [
  'respondPermission', 'answerQuestion', 'useChatActions', 'resolveGrant', 'answerGrantRequest', 'answerRemoteGrantRequest',
  'PermissionCard', 'QuestionCard', 'PendingApprovals', 'RemoteApprovals', 'VoiceCallApprovals',
  'ApprovalDock', 'grantRequestStore', 'useGrantRequestStore', 'InlineApproval',
];

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(full);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.(ts|tsx)$/.test(e.name) ? [full] : [];
  });
}

describe('the renderer voice boundary', () => {
  const files = sources(VOICE_DIR);

  it('covers the call screen files', () => {
    const names = files.map((f) => path.basename(f));
    expect(names).toEqual(expect.arrayContaining(['VoiceCallOverlay.tsx', 'VoiceControls.tsx', 'voice-call.ts', 'useAudioLevel.ts', 'voice-transcript.ts']));
  });

  it.each(FORBIDDEN)('no voice file names %s', (name) => {
    const hits = files.filter((f) => new RegExp(`\\b${name}\\b`).test(fs.readFileSync(f, 'utf8')));
    expect(hits.map((f) => path.relative(VOICE_DIR, f))).toEqual([]);
  });

  it('the approval slot imports nothing from voice', () => {
    const imports = [...fs.readFileSync(APPROVALS, 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((s) => /voice/i.test(s))).toEqual([]);
  });
});
