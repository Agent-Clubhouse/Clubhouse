/** The shell's own pieces, from plain props (#4352). */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { conventionLabels } from './conventionLabels';
import { joinNames } from './joinNames';
import { SaveBar } from './SaveBar';

const bar = (names: string[], saving = false) => ({ names, saving, saveAll: vi.fn(), discard: vi.fn() });

describe('SaveBar', () => {
  it('is gone with nothing unsaved', () => {
    expect(render(<SaveBar bar={bar([])} isRunning={false} pageMode />).container).toBeEmptyDOMElement();
  });

  it('names what is unsaved and passes Save and Discard on', () => {
    const state = bar(['instructions', 'permissions']);
    render(<SaveBar bar={state} isRunning={false} pageMode={false} />);
    expect(screen.getByText('Unsaved changes to instructions and permissions')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(state.saveAll).toHaveBeenCalledOnce();
    expect(state.discard).toHaveBeenCalledOnce();
  });

  it('holds Save while the agent runs, and both while saving', () => {
    const { rerender } = render(<SaveBar bar={bar(['permissions'])} isRunning pageMode />);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled();
    rerender(<SaveBar bar={bar(['permissions'], true)} isRunning={false} pageMode />);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled();
  });
});

describe('joinNames', () => {
  it('reads as a list', () => {
    expect([[], ['a'], ['a', 'b'], ['a', 'b', 'c']].map(joinNames)).toEqual(['', 'a', 'a and b', 'a, b and c']);
  });
});

describe('conventionLabels', () => {
  const conventions = { configDir: '.tool', localInstructionsFile: 'rules.md', localSettingsFile: 'settings.json', mcpConfigFile: 'servers.json', skillsDir: 'skills' };

  it('names the files of a CLI from its conventions', () => {
    expect(conventionLabels(conventions as never)).toMatchObject({
      instructionsFile: '.tool/rules.md', mcpFile: 'servers.json', permissionRules: true, permissionsFile: '.tool/settings.json',
    });
    // Claude Code keeps CLAUDE.md at the project root.
    expect(conventionLabels({ ...conventions, localInstructionsFile: 'CLAUDE.md' } as never).instructionsFile).toBe('CLAUDE.md');
  });

  it('says when a CLI has no allow and deny rules, and has defaults without conventions', () => {
    expect(conventionLabels({ ...conventions, permissionRules: false } as never)).toMatchObject({ permissionRules: false, permissionsFile: 'Not supported by this CLI' });
    expect(conventionLabels(undefined)).toEqual({
      instructionsFile: 'instructions', skillsFolder: '.claude/skills/', mcpFile: '.mcp.json', permissionRules: true, permissionsFile: '.claude/settings.local.json',
    });
  });
});
