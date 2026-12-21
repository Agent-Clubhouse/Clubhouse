import { describe, expect, it } from 'vitest';
import { removedProfilesMessage } from '../shared/notice-messages';

describe('removed provider profiles notice (#2749)', () => {

  it('names each removed profile with the variable names it set', () => {
    expect(removedProfilesMessage({ profiles: [
      { name: 'Work', variables: { 'claude-code': ['CLAUDE_CONFIG_DIR'], 'codex-cli': ['CODEX_HOME', 'OPENAI_API_KEY'] } },
      { name: 'Personal', variables: { 'claude-code': ['CLAUDE_CONFIG_DIR'] } },
      { name: 'Empty', variables: {} },
    ] })).toBe(
      'Provider profiles were removed, so agents now use each CLI\'s normal signed-in environment. '
      + 'The removed profiles were Work (CLAUDE_CONFIG_DIR, CODEX_HOME, OPENAI_API_KEY), Personal (CLAUDE_CONFIG_DIR) and Empty.',
    );
    expect(removedProfilesMessage({ profiles: [{ name: 'Work', variables: { 'codex-cli': ['CODEX_HOME'] } }] }))
      .toContain('The removed profile was Work (CODEX_HOME).');
  });

});
