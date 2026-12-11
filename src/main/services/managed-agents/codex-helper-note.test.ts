import { describe, expect, it } from 'vitest';
import { CODEX_HELPER_TOOLS_NOTE, getsCodexHelperNote, withCodexHelperNote } from './codex-helper-note';
import { ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';

const helper = { parentAgentId: 'orchestrator-1' };
const durable = {};

describe('Codex helpers\' tool-access note (#3781)', () => {
  it('names the exec-nested shell and Clubhouse tools, and the Codex collaboration tools to avoid', () => {
    for (const s of ['tools.exec_command', 'tools.mcp__clubhouse__*', 'message_parent', '`exec`', 'send_message', '/root', 'spawn_agent', 'followup_task', 'wait_agent', 'list_agents', 'interrupt_agent']) {
      expect(CODEX_HELPER_TOOLS_NOTE, s).toContain(s);
    }
    // Delivered as written: no wildcard is left for a render to fill.
    expect(CODEX_HELPER_TOOLS_NOTE).not.toContain('@@');
  });

  it('goes to a helper that starts on Codex', () => {
    expect(getsCodexHelperNote(helper, 'codex-cli')).toBe(true);
    expect(withCodexHelperNote('Blocks.\n', helper, 'codex-cli')).toBe(`Blocks.\n\n${CODEX_HELPER_TOOLS_NOTE}\n`);
  });

  it('does not go to a Codex agent that is not a helper', () => {
    expect(getsCodexHelperNote(durable, 'codex-cli')).toBe(false);
    expect(withCodexHelperNote('Blocks.\n', { orchestrator: 'codex-cli' }, 'codex-cli')).toBe('Blocks.\n');
  });

  it('does not go to a helper on another CLI', () => {
    for (const id of ['claude-code', 'copilot-cli', ANTIGRAVITY_PROVIDER_ID]) {
      expect(getsCodexHelperNote(helper, id), id).toBe(false);
      expect(withCodexHelperNote('Blocks.', helper, id), id).toBe('Blocks.');
    }
  });

  it('the CLI it starts on decides over its saved one', () => {
    expect(getsCodexHelperNote({ ...helper, orchestrator: 'claude-code' }, 'codex-cli')).toBe(true);
    expect(getsCodexHelperNote({ ...helper, orchestrator: 'codex-cli' }, 'claude-code')).toBe(false);
  });

  it('falls back to its saved CLI when the start\'s CLI is unknown', () => {
    expect(getsCodexHelperNote({ ...helper, orchestrator: 'codex-cli' })).toBe(true);
    expect(getsCodexHelperNote({ ...helper, orchestrator: 'claude-code' })).toBe(false);
    expect(getsCodexHelperNote(helper)).toBe(false);
  });

  it('keeps the text\'s own ending and adds no blank lines of its own', () => {
    expect(withCodexHelperNote('Blocks.', helper, 'codex-cli')).toBe(`Blocks.\n\n${CODEX_HELPER_TOOLS_NOTE}`);
    expect(withCodexHelperNote('Blocks.\n\n\n', helper, 'codex-cli')).toBe(`Blocks.\n\n${CODEX_HELPER_TOOLS_NOTE}\n`);
    expect(withCodexHelperNote('', helper, 'codex-cli')).toBe(CODEX_HELPER_TOOLS_NOTE);
  });
});
