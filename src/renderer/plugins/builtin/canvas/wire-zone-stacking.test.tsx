import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { workspaceProps } from './__test-utils__/canvas-workspace.qa';
import { CanvasWorkspace } from './CanvasWorkspace';
import type { AgentCanvasView, CanvasView, ZoneCanvasView } from './canvas-types';

function makeZone(id: string, zIndex: number): ZoneCanvasView {
  return {
    id,
    type: 'zone',
    position: { x: 0, y: 0 },
    size: { width: 400, height: 300 },
    title: id,
    displayName: id,
    zIndex,
    metadata: {},
    themeId: 'catppuccin-mocha',
    containedViewIds: [],
  };
}

function makeAgent(id: string, zIndex: number): AgentCanvasView {
  return {
    id,
    type: 'agent',
    position: { x: 50, y: 50 },
    size: { width: 240, height: 240 },
    title: id,
    displayName: id,
    zIndex,
    metadata: {},
    agentId: null,
  };
}

function renderWorkspace(views: CanvasView[]) {
  return render(<CanvasWorkspace {...workspaceProps({ views })} />);
}

function zOf(el: HTMLElement): number {
  expect(el.style.zIndex).not.toBe('');
  return Number(el.style.zIndex);
}

describe('wire-zone-stacking z-index', () => {
  it('places wire-layer at zIndex 0 when there are no zones', () => {
    renderWorkspace([]);
    expect(zOf(screen.getByTestId('wire-layer'))).toBe(0);
  });

  it('places wire-layer at zIndex 1 when the only zone has zIndex 0', () => {
    renderWorkspace([makeZone('z1', 0)]);
    expect(zOf(screen.getByTestId('wire-layer'))).toBe(1);
  });

  it('places wire-layer at max zone zIndex + 1 with multiple zones', () => {
    renderWorkspace([makeZone('z1', 0), makeZone('z2', 3), makeZone('z3', 1)]);
    expect(zOf(screen.getByTestId('wire-layer'))).toBe(4);
  });

  it('handles zones with high zIndex after focusing', () => {
    renderWorkspace([makeZone('z1', 2), makeZone('z2', 5), makeZone('z3', 10)]);
    expect(zOf(screen.getByTestId('wire-layer'))).toBe(11);
  });

  it('stacks wire-layer above zone backgrounds and below cards above the zone', () => {
    renderWorkspace([makeZone('z1', 3), makeAgent('a1', 5)]);

    const zoneBgZ = zOf(screen.getByTestId('zone-background-z1'));
    const wireLayerZ = zOf(screen.getByTestId('wire-layer'));
    const cardZ = zOf(screen.getByTestId('canvas-view-a1'));

    expect(wireLayerZ).toBe(4);
    expect(wireLayerZ).toBeGreaterThan(zoneBgZ);
    expect(wireLayerZ).toBeLessThan(cardZ);
  });
});
