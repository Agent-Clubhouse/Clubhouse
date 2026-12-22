import { describe, it, expect } from 'vitest';
import { HELP_SECTIONS } from './help-content';

describe('The layout pages (#3889)', () => {
  const find = (id: string) => HELP_SECTIONS.flatMap((s) => s.topics).find((t) => t.id === id)!.content;
  const EDITED = ['getting-started', 'navigation', 'keyboard-shortcuts', 'agents-overview', 'agents-quick', 'agents-durable'];

  it('describes the sidebar, Needs you and the retired classic layout', () => {
    const nav = find('navigation');
    for (const part of [
      '**Show**', '**All computers**', '**Filter projects and agents**', '**Search everything**', '**More app views**', 'The **Dispatcher**, above every project',
      '## Needs you', '**Order**', '**Collapse all projects**', '**Pin to top**', '**Keep open**', '**Merge with…**', '**Split per computer**',
      '`⌥⌘D`', '**Pop back in**', '](#help:coming-from-classic)', 'has been removed',
    ]) expect(nav, part).toContain(part);
    expect(nav).not.toMatch(/\*\*Host\*\*|satellite|\*\*Search\*\* opens/);
  });

  it('fixes what the agent pages said about the CLI, the row menu, dragging and New agent', () => {
    expect(find('agents-overview')).not.toMatch(/runs on an orchestrator|project's orchestrator|can't be dragged/);
    expect(find('agents-overview')).toContain('**Wake with a fresh session**');
    expect(find('agents-durable')).not.toContain('Start New Session');
    expect(find('agents-quick')).not.toContain('**New Quick Agent** dialog');
    expect(find('agents-quick')).toContain('**Task**, what it should do');
    expect(find('agents-durable')).not.toContain('Use git worktree');
    expect(find('agents-durable')).toContain('**Own worktree and branch**');
    expect(find('agents-durable')).toContain('**Quick agent defaults**');
    expect(find('keyboard-shortcuts')).toContain('`⌥⌘↑` and `⌥⌘↓`');
  });

  it('links only to topics Help has, without em dashes', () => {
    const ids = new Set(HELP_SECTIONS.flatMap((s) => s.topics.map((t) => t.id)));
    for (const id of EDITED) {
      const content = find(id);
      expect(content, id).not.toContain('—');
      for (const m of content.matchAll(/\]\(#help:([a-z0-9-]+)\)/g)) expect(ids.has(m[1]), `${id} links ${m[1]}`).toBe(true);
    }
  });
});
