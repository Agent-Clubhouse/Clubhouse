/**
 * Zone wires to a group project whose members are a record (#3357): only a
 * person adding a card to a zone adds a member. Showing another canvas tab,
 * or a reload, re-expands its zones as restores, which never undo an exclusion.
 */
import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import React from 'react';
import { act, render } from '@testing-library/react';
import { workspaceProps } from './__test-utils__/canvas-workspace.qa';
import { CanvasWorkspace } from './CanvasWorkspace';
import type { AgentCanvasView, CanvasView, PluginCanvasView, ZoneCanvasView } from './canvas-types';
import type { ZoneWireDefinition } from './zone-wire-store';
import { useMcpBindingStore } from '../../../stores/mcpBindingStore';

const zone = (id: string, containedViewIds: string[]): ZoneCanvasView => ({
  id, type: 'zone', position: { x: 0, y: 0 }, size: { width: 600, height: 400 }, title: id, displayName: id,
  zIndex: 0, metadata: {}, themeId: 'catppuccin-mocha', containedViewIds,
});
const agent = (id: string, agentId: string): AgentCanvasView => ({
  id, type: 'agent', position: { x: 50, y: 50 }, size: { width: 200, height: 200 }, title: id, displayName: id, zIndex: 1, metadata: {}, agentId,
});
const gpCard = (id: string, gpId: string): PluginCanvasView => ({
  id, type: 'plugin', position: { x: 700, y: 50 }, size: { width: 200, height: 200 }, title: id, displayName: id, zIndex: 1,
  metadata: { groupProjectId: gpId }, pluginWidgetType: 'plugin:group-project:group-project', pluginId: 'group-project',
});
const wire: ZoneWireDefinition = { id: 'zw', sourceZoneId: 'z1', targetId: 'gp_1', targetType: 'group-project' };

function workspace(views: CanvasView[], zoneSessionKey: string) {
  return <CanvasWorkspace {...workspaceProps({ views, zoneWireDefinitions: [wire], zoneSessionKey })} />;
}

type BindSpy = MockInstance<typeof window.clubhouse.mcpBinding.bind>;
const binds = (bind: BindSpy) => bind.mock.calls.map(([agent, , cause]) => [agent, cause]);

describe('zone wires to a group project (#3357)', () => {
  let bind: BindSpy;
  beforeEach(() => {
    useMcpBindingStore.setState({ bindings: [] });
    bind = vi.spyOn(window.clubhouse.mcpBinding, 'bind').mockImplementation(async () => ({ notMember: true }));
  });

  it('switching canvas tabs re-expands the new canvas as restores, never adding its zone members', async () => {
    const first = [zone('z1', ['card-a']), agent('card-a', 'agent-a'), gpCard('gp', 'gp_1')];
    const second = [zone('z1', ['card-b']), agent('card-b', 'agent-b'), gpCard('gp', 'gp_1')];
    const { rerender } = render(workspace(first, 'canvas-1:1'));
    await act(async () => {});
    expect(binds(bind)).toEqual([['agent-a', 'restore']]);

    bind.mockClear();
    rerender(workspace(second, 'canvas-2:1'));
    await act(async () => {});
    expect(binds(bind)).toEqual([['agent-b', 'restore']]);

    // Back again: still a restore, and the refused member isn't retried on later changes.
    bind.mockClear();
    rerender(workspace(first, 'canvas-1:1'));
    await act(async () => {});
    expect(binds(bind)).toEqual([['agent-a', 'restore']]);
  });

  it('a reload of the same canvas is a hydration too', async () => {
    const views = [zone('z1', ['card-a']), agent('card-a', 'agent-a'), gpCard('gp', 'gp_1')];
    const { rerender } = render(workspace(views, 'canvas-1:1'));
    await act(async () => {});
    bind.mockClear();
    rerender(workspace([...views], 'canvas-1:2'));
    await act(async () => {});
    expect(binds(bind)).toEqual([['agent-a', 'restore']]);
  });

  it('a card moved into a zone on the same canvas is a person adding it', async () => {
    const before = [zone('z1', []), agent('card-a', 'agent-a'), gpCard('gp', 'gp_1')];
    const after = [zone('z1', ['card-a']), agent('card-a', 'agent-a'), gpCard('gp', 'gp_1')];
    const { rerender } = render(workspace(before, 'canvas-1:1'));
    await act(async () => {});
    rerender(workspace(after, 'canvas-1:1'));
    await act(async () => {});
    expect(binds(bind)).toEqual([['agent-a', undefined]]);
  });
});
