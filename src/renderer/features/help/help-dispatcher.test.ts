import { describe, it, expect } from 'vitest';
import { DISPATCHER_TOPIC } from './help-content';

describe('Dispatcher help as it ships (#2584)', () => {
  it('uses the labels and defaults on main', () => {
    const content = DISPATCHER_TOPIC.content;
    for (const part of [
      '**Turned off**', '**Link tripped**', '**Link paused**',
      'default to Allow for the Dispatcher and the agents connected to it', 'rename and restart any agent', 'deletes an agent',
      '**What it\'s told**', '**Other computers**',
    ]) expect(content, part).toContain(part);
    // Lead is retired (#5646): its setting and the follower pane are gone.
    expect(content).not.toMatch(/\*\*Lead\*\*|earlier chat|Take back|Send later|non-disposed|This machine's earlier chat|Ask first for agents connected to it|under \*\*Manage\*\*/);
  });
});
