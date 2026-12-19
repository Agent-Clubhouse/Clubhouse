import { describe, expect, it } from 'vitest';
import { defaultGrants } from './default-grants';
import { grantSummaryGroups, grantSummaryLine, templateGrantFacts, templateGrantSummary } from './grant-summary';

describe('what agents from a template can do through Clubhouse (#2971)', () => {
  it('reads the template\'s orchestration as the facts a new agent has', () => {
    expect(templateGrantFacts(undefined)).toEqual({ dispatcher: false, helper: false, orchestrates: false, crossProject: false, control: 'hands-off' });
    expect(templateGrantFacts({ orchestrate: true, crossProjectHelpers: true, control: 'ask-before-start' }))
      .toEqual({ dispatcher: false, helper: false, orchestrates: true, crossProject: true, control: 'ask-before-start' });
    // Cross-project helpers count only with orchestration on.
    expect(templateGrantFacts({ crossProjectHelpers: true }).crossProject).toBe(false);
  });

  it('says it in one plain line', () => {
    expect(grantSummaryLine(templateGrantFacts(undefined))).toBe('Through Clubhouse it can read and message agents it\'s connected to.');
    expect(grantSummaryLine(templateGrantFacts({ orchestrate: true })))
      .toBe('Through Clubhouse it can read and message agents it\'s connected to, and start and manage its own helpers.');
    expect(grantSummaryLine(templateGrantFacts({ orchestrate: true, crossProjectHelpers: true, control: 'ask-everything' })))
      .toBe('Through Clubhouse it can read and message agents it\'s connected to, and start and manage its own helpers in any project, asking you before starting or removing one.');
    expect(grantSummaryLine(templateGrantFacts({ orchestrate: true, control: 'ask-before-start' }))).toContain('asking you before starting one');
  });

  it('counts the template\'s own permissions', () => {
    const off = [{ action: 'agent.message' as const, target: { kind: 'connected' as const }, mode: 'off' as const }];
    expect(templateGrantSummary(undefined, off).line).toBe('Through Clubhouse it can read agents it\'s connected to.');
    const none = [...off, { action: 'agent.read' as const, target: { kind: 'connected' as const }, mode: 'off' as const }];
    expect(templateGrantSummary(undefined, none).line).toBe('Through Clubhouse it can\'t read or message the agents it\'s connected to.');
    expect(templateGrantSummary({ orchestrate: true }, none).line).toBe('Through Clubhouse it can start and manage its own helpers.');
    const extra = templateGrantSummary(undefined, [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' }]);
    expect(extra.groups.find((g) => g.label === 'The app')?.actions).toContain('Change app settings (asks first)');
  });

  it('lists every default grant by target, marking Ask first', () => {
    const { groups } = templateGrantSummary({ orchestrate: true, control: 'ask-before-start' });
    const helpers = groups.find((g) => g.label === 'Its helpers');
    expect(helpers?.actions).toContain('Delete agents and remove helpers');
    expect(groups.find((g) => g.label === 'Its project')?.actions).toContain('Create agents (asks first)');
    // Nothing is left out: every default grant shows up somewhere.
    const facts = templateGrantFacts({ orchestrate: true });
    const count = grantSummaryGroups(defaultGrants(facts)).reduce((n, g) => n + g.actions.length, 0);
    expect(count).toBe(new Set(defaultGrants(facts).map((g) => `${JSON.stringify(g.target)}:${g.action}`)).size + 2);
    expect(groups.find(g => g.label === 'Itself')?.actions).toContain('View connections');
    expect(helpers?.actions).toContain('View connections');
    expect(templateGrantSummary(undefined).groups.find((g) => g.label === 'Its helpers')).toBeUndefined();
  });

  it.each(['ask', 'off'] as const)('keeps helper viewing allowed when the template sets its own view to %s', mode => {
    const { groups } = templateGrantSummary({ orchestrate: true }, [{ action: 'connection.read', target: { kind: 'self' }, mode }]);
    const helpers = groups.find(g => g.label === 'Its helpers')?.actions;
    expect(helpers).toContain('View connections');
    expect(helpers).not.toContain('View connections (asks first)');
    const own = groups.find(g => g.label === 'Itself')?.actions;
    if (mode === 'ask') expect(own).toContain('View connections (asks first)');
    else expect(own?.some(action => action.startsWith('View connections'))).toBe(false);
  });

  it('omits the refused Dispatcher connected view and marks its typical any view as varying', () => {
    const saved = { changes: [{ action: 'connection.read', target: { kind: 'connected' }, mode: 'off' }] } as const;
    const groups = grantSummaryGroups(defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false }), { changes: [...saved.changes] });
    const connected = groups.find(g => g.label === 'Connected agents');
    const any = groups.find(g => g.label === 'Every agent, project and library');
    expect(connected).toBeDefined();
    expect(any).toBeDefined();
    expect(connected?.actions.some(action => action.startsWith('View connections'))).toBe(false);
    expect(any?.actions).toContain('View connections (asks first, except where set differently)');
    expect(groups.find(g => g.label === 'Itself')?.actions).toContain('View connections');
  });

  it('describes typical unrestricted agents separately from a saved own Ask', () => {
    const { groups } = templateGrantSummary(undefined, [
      { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'self' }, mode: 'ask' },
    ]);
    expect(groups.find(g => g.label === 'Every agent, project and library')?.actions).toContain('View connections (except where set differently)');
    expect(groups.find(g => g.label === 'Itself')?.actions).toContain('View connections (asks first)');
  });

  it.each(['ask', 'off'] as const)('shows an allowed Every project view with a literal project %s exception', mode => {
    const { groups } = templateGrantSummary(undefined, [
      { action: 'connection.manage', target: { kind: 'project', project: 'any' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'project', project: { path: '/other' } }, mode },
    ], '/p');
    expect(groups.find(g => g.label === 'Every project')?.actions).toContain('View connections (except where set differently)');
    const literal = groups.find(g => g.label === 'Project /other')?.actions ?? [];
    if (mode === 'ask') expect(literal).toContain('View connections (asks first)');
    else expect(literal.some(action => action.startsWith('View connections'))).toBe(false);
  });

  it.each([
    { manage: undefined, view: 'ask', exceptDispatcher: 'allow', caption: 'View connections (except where set differently)' },
    { manage: 'allow', view: undefined, exceptDispatcher: 'ask', caption: 'View connections (asks first, except where set differently)' },
    // The refused typical line stays out; the Dispatcher's remaining access is its own line (#5869).
    { manage: 'allow', view: undefined, exceptDispatcher: 'off', caption: undefined },
  ] as const)('describes connected template viewing with its Dispatcher exception: $exceptDispatcher', ({ manage, view, exceptDispatcher, caption }) => {
    const { groups } = templateGrantSummary(undefined, [
      ...(manage ? [{ action: 'connection.manage', target: { kind: 'connected' }, mode: manage } as const] : []),
      ...(view ? [{ action: 'connection.read', target: { kind: 'connected' }, mode: view } as const] : []),
      { action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: exceptDispatcher },
    ], '/p');
    const connected = groups.find(g => g.label === 'Connected agents');
    expect(connected).toBeDefined();
    const actions = connected?.actions ?? [];
    if (caption) expect(actions).toContain(caption);
    else expect(actions.some(action => action.startsWith('View connections'))).toBe(false);
  });

  it('lists a connected Dispatcher\'s remaining view under its own heading (#5869)', () => {
    const { groups } = templateGrantSummary(undefined, [
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: 'off' },
    ], '/p');
    expect(groups.find(g => g.label === 'Connected agents')?.actions.some(action => action.startsWith('View connections'))).toBe(false);
    expect(groups.find(g => g.label === 'The Dispatcher, when connected')?.actions).toContain('View connections');
  });

  it.each([
    { name: 'a connected Dispatcher asks', grants: [
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'ask' },
      { action: 'connection.manage', target: { kind: 'connected', excludeDispatcher: true }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: 'allow' },
    ], orchestrate: false, label: 'Connected agents', caption: 'View connections (except where set differently)' },
    { name: 'every helper asks', grants: [
      { action: 'connection.manage', target: { kind: 'my_helpers' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'project', project: 'any' }, mode: 'ask' },
    ], orchestrate: true, label: 'Its helpers', caption: 'View connections (asks first)' },
  ] as const)('notes variation only where agents differ: $name (#5869)', ({ grants, orchestrate, label, caption }) => {
    const { groups } = templateGrantSummary({ orchestrate }, [...grants], '/p');
    const actions = groups.find(g => g.label === label)?.actions ?? [];
    expect(actions.filter(action => action.startsWith('View connections'))).toEqual([caption]);
  });

  it('lists no helper viewing when Every project is Off on an orchestrating template', () => {
    const { groups } = templateGrantSummary({ orchestrate: true }, [
      { action: 'connection.manage', target: { kind: 'my_helpers' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'project', project: 'any' }, mode: 'off' },
    ], '/p');
    const helpers = groups.find(g => g.label === 'Its helpers');
    expect(helpers).toBeDefined();
    expect(helpers?.actions.some(action => action.startsWith('View connections'))).toBe(false);
  });

  it('lists no connected viewing when both sides of the Dispatcher exclusion are Off', () => {
    const { groups } = templateGrantSummary(undefined, [
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: 'off' },
      { action: 'connection.read', target: { kind: 'connected', onlyDispatcher: true }, mode: 'off' },
    ], '/p');
    const connected = groups.find(g => g.label === 'Connected agents');
    expect(connected).toBeDefined();
    expect(connected?.actions.some(action => action.startsWith('View connections'))).toBe(false);
  });

  it('renders the default Dispatcher connected view without exception notes', () => {
    const groups = grantSummaryGroups(defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false }));
    expect(groups.find(g => g.label === 'Connected agents')?.actions).toContain('View connections');
    expect(groups.flatMap(g => g.actions).some(action => action.includes('except where set differently'))).toBe(false);
  });
});
