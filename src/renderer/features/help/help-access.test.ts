import { describe, it, expect } from 'vitest';
import { HELP_SECTIONS } from './help-content';

describe('access help', () => {
  const topic = (id: string) => HELP_SECTIONS.flatMap((s) => s.topics).find((t) => t.id === id)!;

  describe('Access and Clubhouse permissions (#3895)', () => {
    it('is in the agents section, and Durable agents links to it', () => {
      const agents = HELP_SECTIONS.find((s) => s.id === 'agents')!.topics.map((t) => t.id);
      expect(agents.indexOf('agents-access')).toBe(agents.indexOf('agents-managed') + 1);
      expect(topic('agents-access').title).toBe('Access and Clubhouse permissions');
      const durable = HELP_SECTIONS.flatMap((s) => s.topics).find((t) => t.id === 'agents-durable')!.content;
      expect(durable).toContain('](#help:agents-access)');
    });

    it('names the five levels, the default and what each CLI offers', () => {
      const content = topic('agents-access').content;
      for (const level of ['**Plan**', '**Ask first**', '**Auto-accept edits**', '**Auto**', '**Full access**']) expect(content, level).toContain(level);
      expect(content).toContain('**Default access** in **Settings > Agents & CLIs**');
      for (const row of [
        '| Claude Code | All five | All five |',
        '| Codex CLI | All five | Ask first, Auto, Full access |',
        '| Copilot CLI | Plan, Ask first, Auto-accept edits, Full access | Ask first, Full access |',
      ]) expect(content, row).toContain(row);
      expect(content).toContain('nearest lower level');
    });

    it('covers the ceiling, Codex policy, Clubhouse permissions, requests and plugin permissions', () => {
      const content = topic('agents-access').content;
      for (const part of [
        "An agent can't give another agent more access than it runs at", '**Approval policy**', '**Sandbox**', '**Existing level default**',
        '**Off**, **Ask first** or **Allow**', '**Reset to defaults**', '**From its template**', '**Needs you**', 'Requests expire after 24 hours',
        '**Allow** runs that one call when the agent tries again', 'read its own connections without asking by default',
        '**View connections** follows **Make and remove connections** until you set it.',
        'set **View connections** under **Itself** to **Ask first**',
        'if a wider explicit view permission allows it, change that first',
        'Where the default would ask first, skipping that also needs reading itself to be allowed.',
        '](#help:plugins-permissions)', 'not a sandbox',
      ]) expect(content, part).toContain(part);
    });
  });
});
