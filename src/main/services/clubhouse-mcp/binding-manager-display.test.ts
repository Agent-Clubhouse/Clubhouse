import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DisplayReceipt } from '../display-settings';
import { bindingManager, BINDING_DISPLAY_PAGE } from './binding-manager';
import type { BindingTargetKind } from './types';
const selected = 'selected-agent';
/** More wires than this for one agent are not read. */
const SCAN = 4096;
const bind = (agentId = selected, targetId = 'target-agent', targetKind: BindingTargetKind = 'agent') => bindingManager.bind(agentId, { targetId, targetKind, label: `${targetKind} label`, agentName: 'Source name', targetName: 'Target name', projectName: 'Project name' });
const read = (key = selected) => { const receipts: DisplayReceipt[] = []; return { value: bindingManager.readBindingsForDisplay(key, receipts), receipts }; };
const reset = () => { bindingManager._resetForTesting(); bindingManager.setConnectionToolsSource(null, null); bindingManager.setConnectionInstructionsSource(null); };
beforeEach(reset);
afterEach(() => { reset(); vi.restoreAllMocks(); });
it('projects only the selected agent’s own wires, as names and kinds, without invoking resolvers, global lists or notifications', () => {
  bind(); bind('source-agent', selected); bind('widget-owner', selected, 'browser'); bind('other-agent', 'other-target');
  bindingManager.setInstructions(selected, 'target-agent', { '*': 'PRIVATE_INSTRUCTIONS' }); Object.assign(bindingManager.getBindingsForAgent(selected)[0], { rawConfig: 'PRIVATE_CONFIG', env: { key: 'PRIVATE_CREDENTIAL' } });
  const callback = vi.fn(() => { throw new Error('display must not invoke resolver'); }); bindingManager.setConnectionToolsSource(callback, callback); bindingManager.setConnectionInstructionsSource(callback); const notify = vi.fn(); bindingManager.onChange(notify);
  const all = vi.spyOn(bindingManager, 'getAllBindings'), ordinary = vi.spyOn(bindingManager, 'getBindingsForAgent'), version = bindingManager.getVersion();
  const { value, receipts } = read();
  expect(value).toMatchObject({ state: 'ok', value: { total: 1, omitted: 0, rows: [{ targetKind: 'agent', label: { value: 'agent label' }, targetName: { value: 'Target name' }, projectName: { value: 'Project name' } }] } });
  expect(JSON.stringify(value)).not.toMatch(/PRIVATE_|source-agent|other-agent|other-target|widget-owner|target-agent|instructions|rawConfig|credential|disabledTools|enabledTools/);
  expect(receipts).toHaveLength(1); expect(receipts[0].current()).toBe(true);
  expect(all).not.toHaveBeenCalled(); expect(ordinary).not.toHaveBeenCalled(); expect(callback).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled(); expect(bindingManager.getVersion()).toBe(version);
});
it('says an agent with no wires has none', () => { bind('source-agent', selected); expect(read().value).toMatchObject({ state: 'ok', value: { total: 0, rows: [], omitted: 0 } }); });
it('refuses a list over the scan limit instead of showing part of it', () => {
  bind(); const bucket = bindingManager.getBindingsForAgent(selected);
  bucket.push(...Array.from({ length: SCAN - 1 }, (_, i) => ({ agentId: selected, targetId: `elsewhere-${i}`, targetKind: 'agent' as const, label: 'safe' })));
  expect(read().value).toMatchObject({ state: 'ok', value: { total: SCAN } });
  bucket.push({ agentId: selected, targetId: 'one-more', targetKind: 'agent', label: 'safe' });
  expect(read().value).toMatchObject({ state: 'unavailable', reason: 'limit' });
});
it('counts the wires it leaves out', () => {
  for (let i = 0; i <= BINDING_DISPLAY_PAGE; i++) bind(selected, `target-${i}`);
  const { value } = read(); expect(value).toMatchObject({ state: 'ok', value: { total: BINDING_DISPLAY_PAGE + 1, omitted: 1 } });
  if (value.state === 'ok') expect(value.value.rows).toHaveLength(BINDING_DISPLAY_PAGE);
});
it.each([['label', false], ['target-name', false], ['project-name', false], ['kind', false], ['remove', false], ['add', false], ['reset', false], ['disabled', true], ['instructions', true], ['incoming', true], ['unrelated', true]] as const)('rechecks the selected wires after a later %s edit', (change, current) => {
  bind(); bind('source-agent', selected); bind('other-agent', 'elsewhere'); const { receipts } = read(); expect(receipts[0].current()).toBe(true);
  const row = bindingManager.getBindingsForAgent(selected)[0];
  if (change === 'label') row.label = 'New label'; if (change === 'target-name') row.targetName = 'New target'; if (change === 'project-name') row.projectName = 'New project'; if (change === 'kind') row.targetKind = 'browser';
  if (change === 'remove') bindingManager.unbind(selected, 'target-agent'); if (change === 'add') bind(selected, 'second-target'); if (change === 'reset') bindingManager._resetForTesting();
  if (change === 'disabled') row.disabledTools = ['read_output']; if (change === 'instructions') row.instructions = { '*': 'PRIVATE_NEW_INSTRUCTIONS' };
  if (change === 'incoming') bindingManager.getBindingsForAgent('source-agent')[0].label = 'Changed incoming'; if (change === 'unrelated') bindingManager.getBindingsForAgent('other-agent')[0].label = 'PRIVATE_OTHER_LABEL';
  expect(receipts[0].current()).toBe(current);
});
it('attests what it showed and the count, not the wires it left out', () => {
  for (let i = 0; i <= BINDING_DISPLAY_PAGE; i++) bind(selected, `target-${i}`); const { receipts } = read(), bucket = bindingManager.getBindingsForAgent(selected);
  bucket[BINDING_DISPLAY_PAGE].label = 'New label left out'; expect(receipts[0].current()).toBe(true);
  bucket[0].label = 'New shown label'; expect(receipts[0].current()).toBe(false);
});
it.each(['wrong-owner', 'invalid-kind', 'duplicate', 'invalid-target'])('refuses ambiguous or malformed selected %s identity', (kind) => {
  bind(); const bucket = bindingManager.getBindingsForAgent(selected), row = bucket[0]; if (kind === 'wrong-owner') row.agentId = 'unrelated-agent'; if (kind === 'invalid-kind') row.targetKind = 'unknown' as never; if (kind === 'duplicate') bucket.push({ ...row }); if (kind === 'invalid-target') row.targetId = 'x'.repeat(513);
  expect(read().value).toMatchObject({ state: 'unavailable', reason: 'invalid' });
});
it.each([['bad-name', 'invalid'], ['long-name', 'limit']])('keeps the other fields when one is a %s', (kind, reason) => {
  bind(); bindingManager.getBindingsForAgent(selected)[0].targetName = kind === 'bad-name' ? {} as never : 'x'.repeat(1025);
  expect(read().value).toMatchObject({ state: 'ok', value: { rows: [{ label: { state: 'ok', value: 'agent label' }, targetName: { state: 'unavailable', reason }, projectName: { state: 'ok' } }] } });
});
it('never consults private instruction accessors and detaches names from the live wires', () => {
  bind(); const original = bindingManager.getBindingsForAgent(selected)[0]; const getter = vi.fn(() => { throw new Error('private instruction read'); }); Object.defineProperty(original, 'instructions', { configurable: true, get: getter });
  const { value, receipts } = read(); if (value.state !== 'ok') throw new Error('Expected the selected wires');
  const { label } = value.value.rows[0]; if (label.state === 'ok') label.value = 'PRIVATE_CALLER_NAME';
  expect(read().value).toMatchObject({ value: { rows: [{ label: { value: 'agent label' } }] } }); expect(original.label).toBe('agent label'); expect(receipts[0].current()).toBe(true); expect(getter).not.toHaveBeenCalled();
});
it.each([['empty', ''], ['long', 'x'.repeat(201)], ['missing', null as never]])('leaves no receipt for a selected agent id that is %s', (_kind, key) => {
  const { value, receipts } = read(key); expect(value).toMatchObject({ state: 'unavailable', reason: 'invalid' }); expect(receipts).toHaveLength(0);
});
