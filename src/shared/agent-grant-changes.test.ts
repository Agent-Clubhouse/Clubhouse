import { describe, expect, it } from 'vitest';
import {
  GRANT_ACTION_LABELS, applyGrantChanges, carriedGrants, grantKey, grantRows, grantTargetLabel, isFixedGrant, normalizeGrantChanges, normalizeTemplateGrants,
  connectionRowsForOlderHost, keepsConnectionReadChoices, migrateConnectionReadChanges, withGrantChange, withoutOwnChanges, withTemplateGrants,
} from './agent-grant-changes';
import { GRANT_ACTIONS, type Grant, type GrantAction } from './agent-grants';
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

  it('converts saved management choices once and keeps new choices independent through reload, copy and template removal', () => {
    const old = { action: 'connection.manage', target: { kind: 'self' }, mode: 'ask' } as const;
    const expected = [{ ...old, connectionReadVersion: 1 }, { ...old, action: 'connection.read', legacyConnectionRead: true }];
    const converted = migrateConnectionReadChanges({ changes: [old] });
    expect(converted).toEqual({ changes: expected });
    expect(migrateConnectionReadChanges(normalizeGrantChanges(JSON.parse(JSON.stringify(converted))))).toEqual(converted);
    const off = withGrantChange(converted, { ...old, mode: 'off' }, helperDefaults);
    expect(off?.changes).toEqual([{ ...old, action: 'connection.read', legacyConnectionRead: true }, { ...old, mode: 'off', connectionReadVersion: 1 }]);
    expect(carriedGrants(off)).toEqual(off?.changes);
    const copied = withTemplateGrants(undefined, normalizeTemplateGrants(carriedGrants(off))!);
    expect(copied?.template).toEqual(off?.changes);
    expect(withTemplateGrants(copied, [{ ...old, mode: null, connectionReadVersion: 1 }])?.template).toEqual([{ ...old, action: 'connection.read', legacyConnectionRead: true }]);
    expect(withoutOwnChanges(off)).toBeUndefined();
  });

  it('keeps both layers, explicit view choices and restrictive old agent-read metadata through carriers', () => {
    const old = { action: 'connection.manage', target: { kind: 'any' }, mode: 'ask' } as const;
    const read = { action: 'agent.read', target: { kind: 'self' }, mode: 'off' } as const;
    const converted = migrateConnectionReadChanges({ changes: [read], template: [old] });
    expect(converted?.changes).toEqual([{ ...read, connectionReadVersion: 1, legacyConnectionRead: true }]);
    const carried = carriedGrants(converted);
    expect(withTemplateGrants(undefined, normalizeTemplateGrants(carried)!)?.template).toEqual(carried);
    expect(migrateConnectionReadChanges(normalizeGrantChanges(JSON.parse(JSON.stringify(converted))))).toEqual(converted);
    const explicit = { action: 'connection.read', target: old.target, mode: 'off' } as const;
    expect(migrateConnectionReadChanges({ changes: [old, explicit] })?.changes).toEqual([{ ...old, connectionReadVersion: 1 }, explicit]);
    const unsafe = { changes: [], connectionReadInvalid: true } as const;
    expect(withGrantChange({ ...unsafe, changes: [] }, { ...old, mode: 'allow' }, helperDefaults)?.connectionReadInvalid).toBe(true);
    expect(withoutOwnChanges({ ...unsafe, changes: [] })).toEqual(unsafe);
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

describe('connection choices across app versions (#5861)', () => {
  const manage = { action: 'connection.manage', target: { kind: 'self' }, mode: 'ask' } as const;
  const view = { action: 'connection.read', target: { kind: 'self' }, mode: 'ask' } as const;
  it.each([
    { name: 'omitted view', before: [view], after: [], keeps: false },
    { name: 'omitted converted view', before: [manage], after: [], keeps: false },
    { name: 'unchanged view', before: [view], after: [view], keeps: true },
    { name: 'unchanged combined choice', before: [manage], after: [manage], keeps: true },
    { name: 'stricter self', before: [view], after: [{ ...view, mode: 'off' as const }], keeps: true },
    { name: 'looser self', before: [view], after: [{ ...view, mode: 'allow' as const }], keeps: false },
    { name: 'null removal', before: [view], after: [{ ...view, mode: null }], keeps: false },
    { name: 'wider legacy evidence', before: [{ ...manage, target: { kind: 'any' as const } }], after: [{ ...view, target: { kind: 'any' as const } }], keeps: false },
  ])('$name: keeps=$keeps', ({ before, after, keeps }) => expect(keepsConnectionReadChoices(before, after)).toBe(keeps));

  it('uses the older row shape only for expressible choices', () => {
    expect(connectionRowsForOlderHost([{ ...manage, connectionReadVersion: 1 }, { ...view, legacyConnectionRead: true }])).toEqual([manage]);
    for (const row of [view, { ...view, mode: 'off' as const }, { ...view, legacyConnectionRead: true as const }]) {
      expect(() => connectionRowsForOlderHost([row])).toThrow('Update Clubhouse');
    }
  });

  it('a combined edit from an older writer updates its converted view, while an independent view stays', () => {
    const off = { ...manage, mode: 'off' } as const;
    expect(migrateConnectionReadChanges({ changes: [off, { ...view, legacyConnectionRead: true }] })?.changes).toEqual([
      { ...off, connectionReadVersion: 1 }, { ...view, mode: 'off', legacyConnectionRead: true },
    ]);
    expect(migrateConnectionReadChanges({ changes: [off, view] })?.changes).toEqual([{ ...off, connectionReadVersion: 1 }, view]);
  });

  it('keeps an older agent-read restriction even when its mode matches a new independent template row', () => {
    const read = { action: 'agent.read', target: { kind: 'self' }, mode: 'ask', connectionReadVersion: 1 } as const;
    const saved = { changes: [], template: [read] };
    expect(withGrantChange(saved, read, helperDefaults)).toEqual(saved);
    expect(withGrantChange(saved, read, helperDefaults, true)?.changes).toEqual([{ ...read, legacyConnectionRead: true }]);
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

  it('exempts facts.scribe from fixed agent.message on parent and never activates non-scribe saved grants', () => {
    const parentMsg = { action: 'agent.message' as const, target: { kind: 'parent' as const } };
    expect(isFixedGrant(parentMsg)).toBe(true);
    expect(isFixedGrant(parentMsg, { scribe: true })).toBe(false);

    const scribeDefaults = defaultGrants({ dispatcher: false, helper: true, orchestrates: false, crossProject: false, scribe: true });
    const saved = {
      changes: [
        { action: 'agent.message' as const, target: { kind: 'parent' as const }, mode: 'allow' as const, by: 'user' as const },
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
    expect(effective.every((g) => g.action === 'agent.observe' || g.action === 'agent.read')).toBe(true);
    expect(effective.some((g) => g.action === 'agent.observe' && g.target.kind === 'app')).toBe(false);
    // Saved legacy values are never mutated or deleted in place.
    expect(JSON.stringify(saved)).toBe(original);
  });
});
