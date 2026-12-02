import { describe, expect, it } from 'vitest';
import { BUILTIN_PROVIDER_IDS } from './providers/descriptors';
import { isAgentAppDefaultsSnapshot } from './remote-agent-app-defaults';

const pref = <T>(value: T) => ({ stored: { state: 'absent', source: 'missing' }, default: value, resolved: { state: 'resolved', value, source: 'default' }, effective: { state: 'unavailable', reason: 'host-cache-unobserved' } });
const view = () => ({ version: 1, state: 'recorded', scope: 'app', runningAgentsObserved: false,
  enabledProviders: pref(['claude-code']), chatEnabled: pref(true),
  providers: BUILTIN_PROVIDER_IDS.map(id => ({ id, hooks: pref(id === 'claude-code'), runtime: pref('chat') })),
  quickMode: pref('headless'), legacyQuickEnabled: { state: 'absent', source: 'field' }, access: pref('ask'), idleMinutes: pref(30), promptForName: pref(false) });
describe('closed app-defaults evidence contract', () => {
  it('accepts separate stored/default/primary resolution and unobserved host state', () => {
    expect(isAgentAppDefaultsSnapshot(view())).toBe(true);
    const known = view(); known.idleMinutes = { ...pref(30), stored: { state: 'stored', value: 0 }, resolved: { state: 'resolved', value: 0, source: 'stored' }, effective: { state: 'observed', source: 'host-cache', value: 60 } } as typeof known.idleMinutes;
    expect(isAgentAppDefaultsSnapshot(known)).toBe(true);
    expect(isAgentAppDefaultsSnapshot({ version: 1, state: 'unavailable', reason: 'changed' })).toBe(true);
  });
  it('rejects unknown fields at every evidence boundary and any expanded scope', () => {
    for (const extra of [{ path: '/PRIVATE' }, { agents: [] }, { projectOverrides: {} }, { grant: true }]) expect(isAgentAppDefaultsSnapshot({ ...view(), ...extra })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ ...view(), scope: 'project' })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ ...view(), runningAgentsObserved: true })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ ...view(), access: { ...pref('ask'), raw: 'PRIVATE' } })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ ...view(), access: { ...pref('ask'), stored: { state: 'stored', value: 'ask', raw: 'PRIVATE' } } })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ ...view(), access: { ...pref('ask'), effective: { state: 'observed', source: 'agent', value: 'ask' } } })).toBe(false);
  });
  it('requires the exact ordered provider set and closed preference values', () => {
    const good = view();
    for (const providers of [[], [...good.providers, good.providers[0]], [...good.providers].reverse(), good.providers.map(p => ({ ...p, id: 'PRIVATE_PROVIDER' })), good.providers.map(p => ({ ...p, payload: 'PRIVATE' }))]) expect(isAgentAppDefaultsSnapshot({ ...good, providers })).toBe(false);
    for (const value of [['claude-code', 'claude-code'], ['unknown'], ['../escape']]) expect(isAgentAppDefaultsSnapshot({ ...good, enabledProviders: pref(value) })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ ...good, quickMode: pref('structured') })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ ...good, quickMode: { ...pref('interactive'), stored: { state: 'stored', value: 'structured' } } })).toBe(true);
    for (const value of [-1, NaN, Infinity, '30']) expect(isAgentAppDefaultsSnapshot({ ...good, idleMinutes: pref(value) })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ ...good, access: pref('superuser') })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ ...good, promptForName: pref(null) })).toBe(false);
    expect(isAgentAppDefaultsSnapshot({ version: 1, state: 'unavailable', reason: '/PRIVATE_ERROR' })).toBe(false);
  });
});
