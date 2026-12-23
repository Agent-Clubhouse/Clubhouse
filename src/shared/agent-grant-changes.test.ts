import { describe, expect, it } from 'vitest';
import {
  applyGrantChanges, connectionReadScope, connectionReadDecision, connectionReadTarget, hasConnectionRead, connectionReadSummary, carriedGrants, grantKey, grantRows, grantTargetLabel, isFixedGrant, normalizeGrantChanges, normalizeTemplateGrants,
  isExplicitDefaultGrantChoice, withGrantChange, withoutOwnChanges, withTemplateGrants,
} from './agent-grant-changes';
import { GRANT_ACTION_LABELS, GRANT_ACTIONS, type Grant, type GrantAction } from './agent-grants';
import { defaultGrants } from './default-grants';

const helperDefaults = defaultGrants({ dispatcher: false, helper: true, orchestrates: false, crossProject: false });
const has = (grants: Grant[], key: string) => grants.some((g) => grantKey(g) === key);

describe('saved grant changes (#2971)', () => {
  it('offers local Annex status Off in ordinary and template permission rows', () => {
    const plain = defaultGrants({ dispatcher: false, helper: false, orchestrates: false, crossProject: false });
    for (const saved of [undefined, { changes: [], template: [] }]) {
      expect(grantRows(plain, saved).filter((row) => row.action === 'annex.read')).toEqual([{
        action: 'annex.read', target: { kind: 'app' }, mode: 'off', defaultMode: 'off', source: 'none', fixed: false,
      }]);
    }
    expect(GRANT_ACTION_LABELS['annex.read']).toBe('Read local Annex status');
  });

  it('normalizes, saves and revokes an explicit cross-agent activity grant', () => {
    const change = { action: 'agent.watch', target: { kind: 'app' }, mode: 'allow' } as const;
    const saved = normalizeGrantChanges({ changes: [change] });
    expect(saved).toEqual({ changes: [change] });
    expect(applyGrantChanges(helperDefaults, saved)).toContainEqual({ ...change, source: 'user' });
    const off = withGrantChange(saved, { ...change, mode: 'off' }, helperDefaults);
    expect(applyGrantChanges(helperDefaults, off).some((g) => g.action === 'agent.watch')).toBe(false);
  });

  it('Off removes a default, Allow and Ask first add or override one', () => {
    const changed = applyGrantChanges(helperDefaults, { changes: [
      { action: 'agent.read', target: { kind: 'connected' }, mode: 'off' },
      { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' },
      { action: 'agent.message', target: { kind: 'connected' }, mode: 'ask' },
    ] });
    expect(has(changed, 'agent.read@connected')).toBe(false);
    expect(changed.find((g) => grantKey(g) === 'settings.app.write@app')).toMatchObject({ mode: 'allow', source: 'user' });
    expect(changed.find((g) => grantKey(g) === 'agent.message@connected')?.mode).toBe('ask');
  });

  it('a helper messaging its orchestrator is fixed: no change turns it off', () => {
    const changed = applyGrantChanges(helperDefaults, { changes: [{ action: 'agent.message', target: { kind: 'parent' }, mode: 'off' }] });
    expect(has(changed, 'agent.message@parent')).toBe(true);
    expect(grantRows(helperDefaults, undefined).find((r) => r.target.kind === 'parent')).toMatchObject({ fixed: true, mode: 'allow' });
  });

  it('setting a row back to its default drops the change', () => {
    const off = withGrantChange(undefined, { action: 'agent.read', target: { kind: 'connected' }, mode: 'off' }, helperDefaults);
    expect(off?.changes).toHaveLength(1);
    expect(withGrantChange(off, { action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }, helperDefaults)).toBeUndefined();
    expect(withGrantChange(undefined, { action: 'settings.app.write', target: { kind: 'app' }, mode: 'off' }, helperDefaults)).toBeUndefined();
  });

  it('retains only the explicit own-connection Ask first at its default mode, through reload and copying', () => {
    const own = { action: 'connection.manage', target: { kind: 'self' }, mode: 'ask' } as const;
    expect(isExplicitDefaultGrantChoice(own)).toBe(true);
    for (const change of [
      { ...own, mode: 'allow' as const },
      { ...own, target: { kind: 'any' as const } },
      { ...own, action: 'agent.read' as const },
    ]) expect(isExplicitDefaultGrantChoice(change)).toBe(false);
    for (const by of ['user', 'dispatcher'] as const) {
      const off = withGrantChange(undefined, { ...own, mode: 'off', by }, helperDefaults);
      const saved = withGrantChange(off, { ...own, by }, helperDefaults);
      expect(saved).toEqual({ changes: [{ ...own, by }] });
      const reloaded = normalizeGrantChanges(JSON.parse(JSON.stringify(saved)));
      expect(reloaded).toEqual(saved);
      expect(carriedGrants(reloaded)).toEqual([own]);
      const copied = withTemplateGrants(undefined, normalizeTemplateGrants(carriedGrants(reloaded))!);
      expect(copied).toEqual({ changes: [], template: [own] });
      expect(withoutOwnChanges(saved)).toBeUndefined();
      // Removing or replacing template rows never removes an own choice.
      expect(withTemplateGrants(saved, [{ ...own, mode: null }])).toEqual(saved);
      expect(withTemplateGrants(saved, [{ ...own, mode: 'allow' }])?.changes).toEqual(saved?.changes);
    }
  });

  it('drops anything malformed on read, never widening', () => {
    expect(normalizeGrantChanges({ changes: [
      { action: 'agent.delete', target: { kind: 'any' }, mode: 'allow' },
      { action: 'agent.read', target: { kind: 'everyone' }, mode: 'allow' },
      { action: 'agent.read', target: { kind: 'self' }, mode: 'always' },
      { action: 'agent.wake', target: { kind: 'connected' }, mode: 'allow' },
    ] })).toEqual({ changes: [{ action: 'agent.wake', target: { kind: 'connected' }, mode: 'allow' }] });
    expect(normalizeGrantChanges('nope')).toBeUndefined();
  });

  it('rows show each default once, its source and a change', () => {
    const rows = grantRows(helperDefaults, { changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow', by: 'user' }] });
    expect(rows.find((r) => r.action === 'settings.app.write')).toMatchObject({ mode: 'allow', defaultMode: 'off', source: 'user' });
    expect(rows.find((r) => r.action === 'agent.read' && r.target.kind === 'self')).toMatchObject({ source: 'every_agent', mode: 'allow' });
    expect(new Set(rows.map(grantKey)).size).toBe(rows.length);
  });

  it('marks a row a wider Allow row covers, so its own Off would change nothing', () => {
    const orchestrator = defaultGrants({ dispatcher: false, helper: false, orchestrates: true, crossProject: true });
    const rows = grantRows(orchestrator, undefined);
    expect(rows.find((r) => r.action === 'agent.create' && r.target.kind === 'project' && r.target.project === 'own')?.coveredBy).toBe('agent.create@project:any');
    expect(rows.find((r) => r.action === 'agent.create' && r.target.kind === 'project' && r.target.project === 'any')?.coveredBy).toBeUndefined();
    // Turning the wider one off uncovers the narrower one.
    const off = grantRows(orchestrator, { changes: [{ action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'off' }] });
    expect(off.find((r) => r.action === 'agent.create' && r.target.kind === 'project' && r.target.project === 'own')?.coveredBy).toBeUndefined();
  });

  it('notes an Off row a wider Ask first row still reaches, apart from one a wider row allows (#4499)', () => {
    const dispatcher = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    const connected = { action: 'agent.configure' as const, target: { kind: 'connected' as const } };
    const any = { action: 'agent.configure' as const, target: { kind: 'any' as const } };
    const rowFor = (changes: Array<typeof connected | typeof any>, modes: Array<'off' | 'ask' | 'allow'>) =>
      grantRows(dispatcher, { changes: changes.map((c, i) => ({ ...c, mode: modes[i] })) }).find((r) => grantKey(r) === grantKey(connected));

    const asks = rowFor([connected], ['off']);
    expect(asks).toMatchObject({ mode: 'off', askedBy: grantKey(any) });
    // Not "covered": that means allowed and locked, to this app and to older ones reading these rows.
    expect(asks?.coveredBy).toBeUndefined();

    const allowed = rowFor([connected, any], ['off', 'allow']);
    expect(allowed).toMatchObject({ coveredBy: grantKey(any) });
    expect(allowed?.askedBy).toBeUndefined();

    const nothing = rowFor([connected, any], ['off', 'off']);
    expect(nothing?.coveredBy).toBeUndefined();
    expect(nothing?.askedBy).toBeUndefined();

    // The row's own Ask first or Allow already says what happens.
    for (const mode of ['ask', 'allow'] as const) expect(rowFor([connected], [mode])?.askedBy).toBeUndefined();
  });

  it('rebuilds saved changes from their known fields only', () => {
    expect(normalizeGrantChanges({ changes: [{ action: 'agent.wake', target: { kind: 'connected', extra: 1 }, mode: 'allow', by: 'mallory', at: 'x', junk: true }] }))
      .toEqual({ changes: [{ action: 'agent.wake', target: { kind: 'connected' }, mode: 'allow', at: 'x' }] });
  });

  it('labels every action and target in plain words', () => {
    for (const a of GRANT_ACTIONS) expect(GRANT_ACTION_LABELS[a]).toMatch(/^[A-Z]/);
    expect(grantTargetLabel({ kind: 'parent' })).toBe('Its orchestrator');
  });
});

describe('a template\'s layer (#2971)', () => {
  const plain = defaultGrants({ dispatcher: false, helper: false, orchestrates: false, crossProject: false });
  const msg = { action: 'agent.message' as const, target: { kind: 'connected' as const } };
  const settings = { action: 'settings.app.write' as const, target: { kind: 'app' as const } };

  it('sits between the defaults and the person\'s own changes', () => {
    const saved = { changes: [{ ...settings, mode: 'off' as const, by: 'user' as const }], template: [{ ...msg, mode: 'off' as const }, { ...settings, mode: 'allow' as const }] };
    const grants = applyGrantChanges(plain, saved);
    expect(has(grants, grantKey(msg))).toBe(false);
    // The person's Off wins over the template's Allow.
    expect(has(grants, grantKey(settings))).toBe(false);
    const rows = grantRows(plain, saved);
    expect(rows.find((r) => grantKey(r) === grantKey(msg))).toMatchObject({ mode: 'off', defaultMode: 'off', source: 'template' });
    expect(rows.find((r) => grantKey(r) === grantKey(settings))).toMatchObject({ mode: 'off', defaultMode: 'allow', source: 'user' });
  });

  it('a change back to the template\'s mode is dropped, and Reset keeps the template', () => {
    const saved = { changes: [], template: [{ ...msg, mode: 'ask' as const }] };
    expect(withGrantChange(saved, { ...msg, mode: 'ask', by: 'user' }, plain)).toEqual(saved);
    const changed = withGrantChange(saved, { ...msg, mode: 'allow', by: 'user' }, plain);
    expect(changed?.changes).toHaveLength(1);
    expect(withoutOwnChanges(changed)).toEqual(saved);
    expect(withoutOwnChanges({ changes: [{ ...msg, mode: 'off' }] })).toBeUndefined();
  });

  it('a push sets or takes away entries; the person\'s changes stay', () => {
    const own = { ...settings, mode: 'off' as const, by: 'user' as const };
    let saved = withTemplateGrants({ changes: [own] }, [{ ...msg, mode: 'off' }]);
    expect(saved).toEqual({ changes: [own], template: [{ ...msg, mode: 'off' }] });
    saved = withTemplateGrants(saved, [{ ...msg, mode: null }, { ...settings, mode: 'allow' }]);
    expect(saved).toEqual({ changes: [own], template: [{ ...settings, mode: 'allow' }] });
    // A fixed row never enters the layer.
    expect(withTemplateGrants(undefined, [{ action: 'agent.message', target: { kind: 'parent' }, mode: 'off' }])).toBeUndefined();
  });

  it('reads back a saved template layer, alone or with changes, and drops what isn\'t one', () => {
    expect(normalizeGrantChanges({ template: [{ ...msg, mode: 'off', by: 'user' }, { action: 'nope', target: { kind: 'app' }, mode: 'allow' }] }))
      .toEqual({ changes: [], template: [{ ...msg, mode: 'off' }] });
    expect(normalizeTemplateGrants([{ ...msg, mode: null }])).toEqual([]);
    expect(normalizeTemplateGrants([{ ...msg, mode: null }], true)).toEqual([{ ...msg, mode: null }]);
    expect(normalizeTemplateGrants('x')).toBeUndefined();
    // Helper control's rows never enter a template.
    expect(normalizeTemplateGrants([{ action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'allow' }, { action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'ask' }])).toEqual([]);
    expect(withTemplateGrants(undefined, [{ action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'off' }])).toBeUndefined();
  });

  it('carries the template\'s and its own, its own winning, for Copy and Save as template', () => {
    expect(carriedGrants({ changes: [{ ...msg, mode: 'allow', by: 'user', at: 't' }], template: [{ ...msg, mode: 'off' }, { ...settings, mode: 'ask' }] }))
      .toEqual([{ ...msg, mode: 'allow' }, { ...settings, mode: 'ask' }]);
  });
});

describe('the Wake it target (#3215)', () => {
  const target = { kind: 'connected' as const, wakeOn: true };

  it('has its own key and label, and survives a save and read back', () => {
    expect(grantKey({ action: 'agent.wake', target })).toBe('agent.wake@connected:wake_on');
    expect(grantTargetLabel(target)).toBe('Connected agents with Wake it on');
    const saved = normalizeGrantChanges({ changes: [{ action: 'agent.wake', target, mode: 'ask' }] });
    expect(saved?.changes[0].target).toEqual(target);
  });

  it('is a default row Off can turn off and Ask first can set', () => {
    expect(has(helperDefaults, 'agent.wake@connected:wake_on')).toBe(true);
    expect(has(applyGrantChanges(helperDefaults, { changes: [{ action: 'agent.wake', target, mode: 'off' }] }), 'agent.wake@connected:wake_on')).toBe(false);
    const asked = applyGrantChanges(helperDefaults, { changes: [{ action: 'agent.wake', target, mode: 'ask' }] });
    expect(asked.find((g) => grantKey(g) === 'agent.wake@connected:wake_on')?.mode).toBe('ask');
  });
});

describe('the Dispatcher-only target (#3037)', () => {
  const target = { kind: 'connected' as const, onlyDispatcher: true };

  it('has its own key and label', () => {
    expect(grantKey({ action: 'agent.wake', target })).toBe('agent.wake@connected:dispatcher');
    expect(grantTargetLabel(target)).toBe('The Dispatcher, when connected');
  });

  it('survives a save and read back, and Off removes the default', () => {
    const saved = normalizeGrantChanges({ changes: [{ action: 'agent.wake', target, mode: 'off' }] });
    expect(saved?.changes[0].target).toEqual(target);
    expect(has(applyGrantChanges(helperDefaults, saved), 'agent.wake@connected:dispatcher')).toBe(false);
    expect(has(helperDefaults, 'agent.wake@connected:dispatcher')).toBe(true);
  });
});

describe('a grant on one group project (#3360)', () => {
  it('keeps its id through normalization, and refuses an unsafe one', () => {
    const kept = normalizeGrantChanges({ changes: [{ action: 'group_project.lead', target: { kind: 'group_project', id: 'gp_1' }, mode: 'allow' }] });
    expect(kept?.changes).toEqual([expect.objectContaining({ target: { kind: 'group_project', id: 'gp_1' } })]);
    const dropped = normalizeGrantChanges({ changes: [{ action: 'group_project.lead', target: { kind: 'group_project', id: '../x' }, mode: 'allow' }] });
    expect(dropped?.changes ?? []).toEqual([]);
  });
});

it('offers project.remove off for ordinary agents and templates', () => {
  const row = grantRows([], undefined).find(r => r.action === 'project.remove');
  expect(row).toMatchObject({ mode: 'off', defaultMode: 'off', target: { kind: 'project', project: 'any' } });
});

describe('agent.observe UI rows and facts.scribe exemption (#4750)', () => {
  const observe = 'agent.observe' as GrantAction;

  it('labels agent.observe in plain English without em dashes and shows explicit Off rows for ordinary agents', () => {
    expect(GRANT_ACTION_LABELS[observe]).toMatch(/^[A-Z]/);
    expect(GRANT_ACTION_LABELS[observe]).not.toMatch(/—/);
    const plain = defaultGrants({ dispatcher: false, helper: false, orchestrates: false, crossProject: false });
    const rows = grantRows(plain, undefined).filter((r) => r.action === observe);
    expect(rows).toEqual([
      { action: observe, target: { kind: 'connected' }, mode: 'off', defaultMode: 'off', source: 'none', fixed: false },
      { action: observe, target: { kind: 'app' }, mode: 'off', defaultMode: 'off', source: 'none', fixed: false },
      { action: observe, target: { kind: 'any' }, mode: 'off', defaultMode: 'off', source: 'none', fixed: false },
    ]);
  });

  it('shows agent.observe on any as Allow for the Dispatcher and marks narrower rows covered', () => {
    const dispatcher = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    const rows = grantRows(dispatcher, undefined).filter((r) => r.action === observe);
    const anyRow = rows.find((r) => r.target.kind === 'any');
    expect(anyRow).toMatchObject({ mode: 'allow', defaultMode: 'allow', source: 'structural' });
    expect(anyRow?.coveredBy).toBeUndefined();
    expect(rows.find((r) => r.target.kind === 'app')?.coveredBy).toBe('agent.observe@any');
    expect(rows.find((r) => r.target.kind === 'connected')?.coveredBy).toBe('agent.observe@any');
  });

  it('never activates a saved grant to act for a Scribe, whose message to its parent is fixed like any helper's', () => {
    expect(isFixedGrant({ action: 'agent.message', target: { kind: 'parent' } })).toBe(true);
    const scribeDefaults = defaultGrants({ dispatcher: false, helper: true, orchestrates: false, crossProject: false, scribe: true });
    const saved = {
      changes: [
        { action: 'agent.message' as const, target: { kind: 'parent' as const }, mode: 'off' as const, by: 'user' as const },
        { action: 'agent.message' as const, target: { kind: 'connected' as const }, mode: 'allow' as const, by: 'user' as const },
        { action: 'agent.wake' as const, target: { kind: 'any' as const }, mode: 'allow' as const, by: 'user' as const },
        { action: 'action.write' as const, target: { kind: 'app' as const }, mode: 'allow' as const, by: 'user' as const },
        { action: 'agent.observe' as const, target: { kind: 'app' as const }, mode: 'off' as const, by: 'user' as const },
      ],
      template: [
        { action: 'handoff.offer' as const, target: { kind: 'any' as const }, mode: 'allow' as const },
      ],
    };
    const original = JSON.stringify(saved);
    const effective = applyGrantChanges(scribeDefaults, saved, { scribe: true });
    expect(effective.map((g) => `${g.action}@${g.target.kind}`).sort()).toEqual(['agent.message@parent', 'agent.observe@connected', 'agent.read@connected']);
    expect(grantRows(scribeDefaults, saved, { scribe: true }).find((r) => r.action === 'agent.message')).toMatchObject({ target: { kind: 'parent' }, mode: 'allow', fixed: true });
    // Saved legacy values are never mutated or deleted in place.
    expect(JSON.stringify(saved)).toBe(original);
  });
});

describe('explicit view choices (#5861)', () => {
  it.each(['off', 'ask', 'allow'] as const)('keeps %s even when it equals the template, through reload, copy and Reset', mode => {
    const view = { action: 'connection.read', target: { kind: 'self' }, mode } as const;
    const template = withTemplateGrants(undefined, [view]);
    const saved = withGrantChange(template, view, helperDefaults);
    expect(saved).toEqual({ changes: [view], template: [view] });
    const reloaded = normalizeGrantChanges(JSON.parse(JSON.stringify(saved)));
    expect(reloaded).toEqual(saved);
    expect(carriedGrants(reloaded)).toEqual([view]);
    const removed = withTemplateGrants(reloaded, [{ ...view, mode: null }]);
    expect(removed).toEqual({ changes: [view] });
    expect(withoutOwnChanges(removed)).toBeUndefined();
  });

  it('describes following and explicit views using the same decision', () => {
    const own = { kind: 'self' } as const;
    const row = (saved?: Parameters<typeof grantRows>[1]) => grantRows(helperDefaults, saved).find(r => r.action === 'connection.read' && r.target.kind === 'self');
    expect(row()).toMatchObject({ mode: 'allow', followsConnections: true });
    expect(row({ changes: [{ action: 'connection.manage', target: own, mode: 'off' }] })).toMatchObject({ mode: 'off', followsConnections: true });
    expect(row({ changes: [{ action: 'connection.read', target: own, mode: 'allow' }, { action: 'connection.manage', target: own, mode: 'off' }] })).toMatchObject({ mode: 'allow', followsConnections: false, source: 'user' });
    expect(row({ changes: [], template: [{ action: 'connection.read', target: own, mode: 'off' }] })).toMatchObject({ mode: 'off', followsConnections: false, source: 'template' });
  });
});

describe('view availability and whole-scope ceilings', () => {
  const caller = { kind: 'agent', agentId: 'owner' } as const;
  const mode = (target: import('./agent-grants').GrantTarget, grants: Grant[], saved?: import('./agent-grant-changes').AgentGrantChanges) => connectionReadScope({ caller, grants, saved, verified: true }, target);
  it('never proves any project from two literal projects, including trailing slashes', () => {
    const saved = { changes: ['/p', '/other/'].map(path => ({ action: 'connection.read' as const, target: { kind: 'project' as const, project: { path } }, mode: 'allow' as const })) };
    expect(mode({ kind: 'project', project: 'any' }, [], saved)).toBe('off');
    expect(hasConnectionRead({ caller, grants: [], saved, verified: true })).toBe(true);
  });
  it.each([
    { scope: '/other', off: '/other/', expected: 'off' },
    { scope: '/p', off: '/other/', expected: 'allow' },
  ] as const)('uses the evaluator path comparison for overlap: $scope / $off', ({ scope, off, expected }) => {
    const grants: Grant[] = [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }];
    const saved = { changes: [{ action: 'connection.read' as const, target: { kind: 'project' as const, project: { path: off } }, mode: 'off' as const }] };
    expect(mode({ kind: 'project', project: { path: scope } }, grants, saved)).toBe(expected);
  });
  it.each(['parent', 'my_helpers', 'created_by_me', 'connected', 'group_members', 'remote_dispatcher'] as const)('treats self and %s as possibly overlapping for ceilings', kind => {
    const saved = { changes: [{ action: 'connection.read' as const, target: { kind: 'self' as const }, mode: 'off' as const }] };
    expect(mode({ kind }, [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }], saved)).toBe('off');
    expect(mode({ kind: 'self' }, [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }], { changes: [{ action: 'connection.read', target: { kind }, mode: 'off' }] })).toBe('off');
  });
  it.each([
    { rows: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'off' }], expected: false },
    { rows: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'off' }, { action: 'connection.read', target: { kind: 'self' }, mode: 'ask' }], expected: true },
    { rows: [{ action: 'connection.read', target: { kind: 'self' }, mode: 'off' }], expected: true },
  ] as const)('availability is an admission filter, with exact calls still checked: $expected', ({ rows, expected }) => {
    const saved = { changes: rows.map(r => ({ ...r })) };
    expect(hasConnectionRead({ caller, grants: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }], saved, verified: true })).toBe(expected);
  });
  it('caps the Dispatcher self scope conservatively when a connected view is Off', () => {
    const saved = { changes: [
      { action: 'connection.manage', target: { kind: 'self' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected' }, mode: 'off' },
    ] } as const;
    const mutable = { changes: [...saved.changes] };
    const defaults = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    const evidence = { caller, saved: mutable, grants: applyGrantChanges(defaults, mutable), verified: true, dispatcher: true };
    expect(connectionReadScope(evidence, { kind: 'self' })).toBe('off');
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: caller.agentId, relations: ['self', 'connected'] }, {}).decision).toMatchObject({ outcome: 'refuse', reason: 'no_grant' });
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: caller.agentId, relations: ['self'] }, {}).decision.outcome).toBe('allow');
  });

  it('does not give a refused connected view an inherited wider Ask annotation', () => {
    const defaults = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    const saved = { changes: [{ action: 'connection.read', target: { kind: 'connected' }, mode: 'off' }] } as const;
    const rows = grantRows(defaults, { changes: [...saved.changes] });
    expect(rows.find(r => r.action === 'connection.read' && r.target.kind === 'connected')).toMatchObject({ mode: 'off' });
    const connected = rows.find(r => r.action === 'connection.read' && r.target.kind === 'connected')!;
    expect(connected.coveredBy).toBeUndefined(); expect(connected.askedBy).toBeUndefined();
    const summary = connectionReadSummary(applyGrantChanges(defaults, { changes: [...saved.changes] }), { changes: [...saved.changes] });
    expect(summary.filter(g => g.action === 'connection.read')).toEqual([
      { action: 'connection.read', target: { kind: 'any' }, mode: 'ask', varies: true },
      { action: 'connection.read', target: { kind: 'self' }, mode: 'allow' },
    ]);
  });
});

describe('typical connection-view summaries', () => {
  const caller = { kind: 'agent', agentId: 'owner', projectPath: '/p' } as const;

  it.each([
    { manage: undefined, view: 'ask', exceptDispatcher: 'allow', ordinary: 'allow', dispatcher: 'ask', shown: 'allow' },
    { manage: 'allow', view: undefined, exceptDispatcher: 'ask', ordinary: 'ask', dispatcher: 'allow', shown: 'ask' },
    // The refused connected line stays out; the Dispatcher's remaining access gets its own line (#5869).
    { manage: 'allow', view: undefined, exceptDispatcher: 'off', ordinary: 'refuse', dispatcher: 'allow', shown: undefined },
  ] as const)('describes connected views for ordinary=$ordinary and Dispatcher=$dispatcher', ({ manage, view, exceptDispatcher, ordinary, dispatcher, shown }) => {
    const saved = { changes: [], template: [
      ...(manage ? [{ action: 'connection.manage', target: { kind: 'connected' }, mode: manage } as const] : []),
      ...(view ? [{ action: 'connection.read', target: { kind: 'connected' }, mode: view } as const] : []),
      { action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: exceptDispatcher },
    ] } as const;
    const mutable = { changes: [...saved.changes], template: [...saved.template] };
    const grants = applyGrantChanges(defaultGrants({ dispatcher: false, helper: false, orchestrates: false, crossProject: false }), mutable);
    const evidence = { caller, grants, saved: mutable, verified: true };
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'peer', relations: ['connected'], isDispatcher: false }).decision.outcome).toBe(ordinary);
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'dispatcher', relations: ['connected'], isDispatcher: true }).decision.outcome).toBe(dispatcher);
    const summary = connectionReadSummary(grants, mutable, '/p');
    const row = summary.find(g => grantKey(g) === 'connection.read@connected');
    if (shown) expect(row).toMatchObject({ mode: shown, varies: true });
    else expect(row).toBeUndefined();
    const only = summary.find(g => grantKey(g) === 'connection.read@connected:dispatcher');
    if (shown) expect(only).toBeUndefined();
    else expect(only).toEqual({ action: 'connection.read', target: { kind: 'connected', onlyDispatcher: true }, mode: dispatcher });
  });

  it('omits helper viewing when Every project is explicitly Off', () => {
    const saved = { changes: [], template: [
      { action: 'connection.manage', target: { kind: 'my_helpers' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'project', project: 'any' }, mode: 'off' },
    ] } as const;
    const mutable = { changes: [...saved.changes], template: [...saved.template] };
    const grants = applyGrantChanges(defaultGrants({ dispatcher: false, helper: false, orchestrates: true, crossProject: false }), mutable);
    expect(connectionReadDecision({ caller, grants, saved: mutable, verified: true }, { kind: 'agent', agentId: 'helper', relations: ['my_helper'], projectPath: '/p' }).decision.outcome).toBe('refuse');
    expect(connectionReadSummary(grants, mutable, '/p').find(g => grantKey(g) === 'connection.read@my_helpers')).toBeUndefined();
  });

  it('omits connected viewing when both Dispatcher and other connected views are Off', () => {
    const saved = { changes: [], template: [
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: 'off' },
      { action: 'connection.read', target: { kind: 'connected', onlyDispatcher: true }, mode: 'off' },
    ] } as const;
    const mutable = { changes: [...saved.changes], template: [...saved.template] };
    const grants = applyGrantChanges([], mutable);
    for (const isDispatcher of [false, true]) {
      expect(connectionReadDecision({ caller, grants, saved: mutable, verified: true }, { kind: 'agent', agentId: isDispatcher ? 'dispatcher' : 'peer', relations: ['connected'], isDispatcher }).decision.outcome).toBe('refuse');
    }
    expect(connectionReadSummary(grants, mutable, '/p').filter(g => g.action === 'connection.read' && g.target.kind === 'connected')).toEqual([]);
  });

  it('keeps default Dispatcher views unchanged and unmarked without explicit view rows', () => {
    const grants = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    const evidence = { caller, grants, verified: true, dispatcher: true };
    for (const isDispatcher of [false, true]) {
      expect(connectionReadDecision(evidence, { kind: 'agent', agentId: isDispatcher ? 'dispatcher' : 'peer', relations: ['connected'], isDispatcher }).decision.outcome).toBe('allow');
    }
    expect(connectionReadSummary(grants, undefined, '/p').filter(g => g.action === 'connection.read')).toEqual([
      { action: 'connection.read', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'any' }, mode: 'ask' },
      { action: 'connection.read', target: { kind: 'self' }, mode: 'allow' },
    ]);
  });

  it('does not mark a line for a row that changes no agent the line names (#5869)', () => {
    const saved = { changes: [
      { action: 'connection.read', target: { kind: 'group_members' }, mode: 'ask' },
      { action: 'connection.read', target: { kind: 'remote_dispatcher' }, mode: 'off' },
    ] } as const;
    const mutable = { changes: [...saved.changes] };
    const grants = applyGrantChanges([], mutable);
    const evidence = { caller, grants, saved: mutable, verified: true };
    for (const relations of [['group_member'], ['group_member', 'connected']] as const) {
      for (const isDispatcher of [false, true]) {
        expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'member', relations: [...relations], isDispatcher, projectPath: '/p' }, {}).decision.outcome).toBe('ask');
      }
    }
    expect(connectionReadDecision(evidence, { kind: 'agent', remoteDispatcher: true, isDispatcher: true }, {}).decision.outcome).toBe('refuse');
    expect(connectionReadSummary(grants, mutable, '/p').find(g => grantKey(g) === 'connection.read@group_members')).toEqual({ action: 'connection.read', target: { kind: 'group_members' }, mode: 'ask' });
  });

  it.each(['ask', 'off'] as const)('keeps the project-any typical view allowed with a literal /other %s exception', mode => {
    const target = { kind: 'project', project: 'any' } as const;
    const saved = { changes: [], template: [
      { action: 'connection.manage', target, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'project', project: { path: '/other' } }, mode },
    ] } as const;
    const mutable = { changes: [...saved.changes], template: [...saved.template] };
    const grants = applyGrantChanges([], mutable);
    const evidence = { caller, grants, saved: mutable, verified: true };
    expect(connectionReadTarget(target, caller)).toEqual({ kind: 'agent' });
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'peer', projectPath: '/other' }).decision.outcome).toBe(mode === 'ask' ? 'ask' : 'refuse');
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'peer', projectPath: '/p' }).decision.outcome).toBe('allow');
    expect(connectionReadSummary(grants, mutable, '/p').find(g => grantKey(g) === 'connection.read@project:any')).toMatchObject({ mode: 'allow', varies: true });
    expect(grantRows([], mutable, undefined, true, '/p').find(g => grantKey(g) === 'connection.read@project:any')).toMatchObject({ mode: 'allow', followsConnections: true });
  });

  it.each([
    { connected: 'ask', wake: 'allow', wider: undefined, ordinary: 'ask', waking: 'allow', varies: true },
    { connected: 'ask', wake: 'off', wider: undefined, ordinary: 'ask', waking: 'ask', varies: false },
    { connected: 'allow', wake: 'off', wider: undefined, ordinary: 'allow', waking: 'allow', varies: false },
    { connected: 'ask', wake: 'allow', wider: 'allow', ordinary: 'allow', waking: 'allow', varies: false },
  ] as const)('combines relation choices: connected=$connected, Wake=$wake, wider=$wider', ({ connected, wake, wider, ordinary, waking, varies }) => {
    const saved = { changes: [
      { action: 'connection.manage', target: { kind: 'any' }, mode: 'off' },
      { action: 'connection.read', target: { kind: 'connected' }, mode: connected },
      { action: 'connection.read', target: { kind: 'connected', wakeOn: true }, mode: wake },
      ...(wider ? [{ action: 'connection.read', target: { kind: 'any' }, mode: wider } as const] : []),
    ] } as const;
    const mutable = { changes: [...saved.changes] };
    const grants = applyGrantChanges(defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false }), mutable);
    const evidence = { caller, grants, saved: mutable, verified: true, dispatcher: true };
    const peer = { kind: 'agent', agentId: 'peer', relations: ['connected'] } as const;
    expect(connectionReadDecision(evidence, { ...peer, relations: [...peer.relations], wakeOn: false }).decision.outcome).toBe(ordinary);
    expect(connectionReadDecision(evidence, { ...peer, relations: [...peer.relations], wakeOn: true }).decision.outcome).toBe(waking);
    const summary = connectionReadSummary(grants, mutable, '/p').find(g => grantKey(g) === 'connection.read@connected');
    expect(summary).toMatchObject({ mode: ordinary });
    expect(!!summary?.varies).toBe(varies);
  });

  it.each([
    { manage: 'allow', rows: [{ action: 'connection.read', target: { kind: 'self' }, mode: 'ask' }], relation: 'self', related: 'ask', typical: 'allow', varies: true },
    { manage: 'ask', rows: [{ action: 'connection.read', target: { kind: 'connected' }, mode: 'off' }], relation: 'connected', related: 'refuse', typical: 'ask', varies: true },
    { manage: 'allow', rows: [], relation: 'self', related: 'allow', typical: 'allow', varies: false },
    { manage: 'allow', rows: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'allow' }, { action: 'connection.read', target: { kind: 'self' }, mode: 'ask' }], relation: 'self', related: 'allow', typical: 'allow', varies: false },
  ] as const)('describes manage=$manage, related=$related, typical=$typical, varies=$varies', ({ manage, rows, relation, related, typical, varies }) => {
    const saved = { changes: [...rows] };
    const grants = applyGrantChanges([{ action: 'connection.manage', target: { kind: 'any' }, mode: manage, source: 'user' }], saved);
    const evidence = { caller, grants, saved, verified: true };
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: relation === 'self' ? caller.agentId : 'peer', relations: [relation], projectPath: '/p' }, {}).decision.outcome).toBe(related);
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'unrelated', relations: [], projectPath: '/p' }, {}).decision.outcome).toBe(typical);
    const summary = connectionReadSummary(grants, saved, '/p').find(g => g.action === 'connection.read' && g.target.kind === 'any');
    expect(summary).toMatchObject({ mode: typical });
    expect(!!summary?.varies).toBe(varies);
  });

  it.each([
    { exception: { kind: 'self' }, mode: 'ask', varies: true, related: 'ask' },
    { exception: { kind: 'project', project: { path: '/q' } }, mode: 'off', varies: false, related: 'allow' },
  ] as const)('marks a literal project only when its $exception exception can differ', ({ exception, mode, varies, related }) => {
    const target = { kind: 'project', project: { path: '/p' } } as const;
    const saved = { changes: [{ action: 'connection.read', target: exception, mode }] } as const;
    const mutable = { changes: [...saved.changes] };
    const grants = applyGrantChanges([{ action: 'connection.manage', target, mode: 'allow' }], mutable);
    const evidence = { caller, grants, saved: mutable, verified: true };
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: caller.agentId, relations: ['self'], projectPath: '/p' }, {}).decision.outcome).toBe(related);
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'unrelated', projectPath: '/p' }, {}).decision.outcome).toBe('allow');
    const summary = connectionReadSummary(grants, mutable, '/p').find(g => g.action === 'connection.read' && grantKey(g) === 'connection.read@project:path:/p');
    expect(summary).toMatchObject({ mode: 'allow' });
    expect(!!summary?.varies).toBe(varies);
  });
});

describe('connection-view summaries for unusual saved choices (#5869)', () => {
  const caller = { kind: 'agent', agentId: 'self', projectPath: '/p' } as const;
  const dispatcherDefaults = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
  const plainDefaults = defaultGrants({ dispatcher: false, helper: false, orchestrates: false, crossProject: false });
  const views = (grants: Grant[], saved: Parameters<typeof connectionReadSummary>[1]) => connectionReadSummary(grants, saved, '/p').filter(g => g.action === 'connection.read');

  it('shows Wake-on viewing when every other connected and any view is Off', () => {
    const saved = { changes: [
      { action: 'connection.read', target: { kind: 'any' }, mode: 'off' },
      { action: 'connection.read', target: { kind: 'connected' }, mode: 'off' },
      { action: 'connection.read', target: { kind: 'connected', wakeOn: true }, mode: 'allow' },
    ] } as const;
    const mutable = { changes: [...saved.changes] };
    const grants = applyGrantChanges(dispatcherDefaults, mutable);
    const evidence = { caller, grants, saved: mutable, verified: true, dispatcher: true };
    for (const isDispatcher of [false, true]) {
      expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'peer', relations: ['connected'], isDispatcher, wakeOn: true }, {}).decision.outcome).toBe('allow');
      expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'peer', relations: ['connected'], isDispatcher, wakeOn: false }, {}).decision.outcome).toBe('refuse');
    }
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'unrelated', relations: [], projectPath: '/p' }, {}).decision.outcome).toBe('refuse');
    expect(views(grants, mutable)).toEqual([{ action: 'connection.read', target: { kind: 'connected', wakeOn: true }, mode: 'allow' }]);
  });

  it('names a connected Dispatcher that is still viewable when other connected agents are Off', () => {
    const saved = { changes: [], template: [
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: 'off' },
    ] } as const;
    const mutable = { changes: [...saved.changes], template: [...saved.template] };
    const grants = applyGrantChanges(plainDefaults, mutable);
    const evidence = { caller, grants, saved: mutable, verified: true };
    for (const wakeOn of [false, true]) {
      expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'peer', relations: ['connected'], isDispatcher: false, wakeOn }, {}).decision.outcome).toBe('refuse');
      expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'dispatcher', relations: ['connected'], isDispatcher: true, wakeOn }, {}).decision.outcome).toBe('allow');
    }
    expect(views(grants, mutable)).toEqual([
      { action: 'connection.read', target: { kind: 'self' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected', onlyDispatcher: true }, mode: 'allow' },
    ]);
  });

  it('names no connected group when a connected Dispatcher is refused too', () => {
    const saved = { changes: [], template: [
      { action: 'connection.manage', target: { kind: 'connected', excludeDispatcher: true }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected' }, mode: 'off' },
    ] } as const;
    const mutable = { changes: [...saved.changes], template: [...saved.template] };
    const grants = applyGrantChanges(plainDefaults, mutable);
    const evidence = { caller, grants, saved: mutable, verified: true };
    for (const isDispatcher of [false, true]) {
      for (const wakeOn of [false, true]) {
        expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'peer', relations: ['connected'], isDispatcher, wakeOn }, {}).decision.outcome).toBe('refuse');
      }
    }
    expect(views(grants, mutable).filter(g => g.target.kind === 'connected')).toEqual([]);
  });

  it('marks the connected line when a connected Dispatcher asks and others are allowed', () => {
    const saved = { changes: [], template: [
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'ask' },
      { action: 'connection.manage', target: { kind: 'connected', excludeDispatcher: true }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: 'allow' },
    ] } as const;
    const mutable = { changes: [...saved.changes], template: [...saved.template] };
    const grants = applyGrantChanges(plainDefaults, mutable);
    const evidence = { caller, grants, saved: mutable, verified: true };
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'peer', relations: ['connected'], isDispatcher: false }, {}).decision.outcome).toBe('allow');
    expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'dispatcher', relations: ['connected'], isDispatcher: true }, {}).decision.outcome).toBe('ask');
    const summary = views(grants, mutable);
    expect(summary.find(g => grantKey(g) === 'connection.read@connected')).toEqual({ action: 'connection.read', target: { kind: 'connected' }, mode: 'allow', varies: true });
    expect(summary.find(g => grantKey(g) === 'connection.read@connected:not_dispatcher')).toEqual({ action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: 'allow' });
  });

  it('leaves the helper line unmarked when every helper asks', () => {
    const saved = { changes: [], template: [
      { action: 'connection.manage', target: { kind: 'my_helpers' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'project', project: 'any' }, mode: 'ask' },
    ] } as const;
    const mutable = { changes: [...saved.changes], template: [...saved.template] };
    const grants = applyGrantChanges(defaultGrants({ dispatcher: false, helper: false, orchestrates: true, crossProject: false }), mutable);
    const evidence = { caller, grants, saved: mutable, verified: true };
    for (const projectPath of ['/p', '/elsewhere']) {
      for (const relations of [['my_helper'], ['my_helper', 'connected']] as const) {
        expect(connectionReadDecision(evidence, { kind: 'agent', agentId: 'helper', relations: [...relations], projectPath }, {}).decision.outcome).toBe('ask');
      }
    }
    expect(views(grants, mutable).find(g => grantKey(g) === 'connection.read@my_helpers')).toEqual({ action: 'connection.read', target: { kind: 'my_helpers' }, mode: 'ask' });
  });

  it('reads the same without saved view choices, even where changing connections differs within a line', () => {
    const template = [
      { action: 'connection.manage', target: { kind: 'connected' }, mode: 'ask' },
      { action: 'connection.manage', target: { kind: 'connected', excludeDispatcher: true }, mode: 'allow' },
    ] as const;
    const mutable = { changes: [], template: [...template] };
    const grants = applyGrantChanges(plainDefaults, mutable);
    expect(views(grants, mutable)).toEqual([
      { action: 'connection.read', target: { kind: 'self' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'connected', excludeDispatcher: true }, mode: 'allow' },
    ]);
    expect(views(dispatcherDefaults, undefined)).toEqual([
      { action: 'connection.read', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'connection.read', target: { kind: 'any' }, mode: 'ask' },
      { action: 'connection.read', target: { kind: 'self' }, mode: 'allow' },
    ]);
  });
});
