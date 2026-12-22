import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup, act } from '@testing-library/react';
import { WireConfigPopover } from './WireConfigPopover';
import { useMcpBindingStore } from '../../../stores/mcpBindingStore';
import type { McpBindingEntry } from '../../../stores/mcpBindingStore';
import { resolveRadialRootId } from './canvas-operations';

/**
 * Tests for Mission 40 canvas UX fixes:
 * (a) ELK radial center fallback chain — behavioral tests on resolveRadialRootId
 * (b) Wire disconnect single-click — rendered behavioral test (PR #1299)
 */

// ── (a) ELK radial layout center fallback ──────────────────────────

describe('resolveRadialRootId', () => {
  it('returns undefined for non-radial algorithms', () => {
    expect(resolveRadialRootId('layered', 'v1', 'v2')).toBeUndefined();
    expect(resolveRadialRootId('force', 'v1', 'v2')).toBeUndefined();
    expect(resolveRadialRootId('mrtree', 'v1', null)).toBeUndefined();
  });

  it('prefers selectedViewId when both are set', () => {
    expect(resolveRadialRootId('radial', 'selected', 'stored')).toBe('selected');
  });

  it('falls back to layoutCenterId when selectedViewId is null', () => {
    expect(resolveRadialRootId('radial', null, 'stored-center')).toBe('stored-center');
  });

  it('returns undefined when both are null (server auto-detects)', () => {
    expect(resolveRadialRootId('radial', null, null)).toBeUndefined();
  });

  it('handles empty string selectedViewId as truthy', () => {
    // Empty string is falsy in JS but ?? only skips null/undefined
    expect(resolveRadialRootId('radial', '', 'stored')).toBe('');
  });
});

// ── (b) Wire disconnect (PR #1299 verification) ───────────────────

describe('Wire disconnect (PR #1299 verification)', () => {
  const binding: McpBindingEntry = {
    agentId: 'agent-1',
    targetId: 'browser-1',
    targetKind: 'browser',
    label: 'My Browser',
  };
  const originalUnbind = useMcpBindingStore.getState().unbind;

  afterEach(() => {
    cleanup();
    useMcpBindingStore.setState({ bindings: [], unbind: originalUnbind });
  });

  it('onRemoveWireDefinition is called before unbind resolves in handleDisconnect', async () => {
    // PR #1299 fixed the double-click wire disconnect by removing the wire
    // definition before awaiting unbind(), so onBindingsChanged cannot
    // overwrite state while the unbind is still pending.
    const callOrder: string[] = [];
    let resolveUnbind: () => void = () => {};
    const unbind = vi.fn((_agentId: string, _targetId: string) => {
      callOrder.push('unbind');
      return new Promise<void>((resolve) => { resolveUnbind = resolve; });
    });
    const onRemoveWireDefinition = vi.fn((_agentId: string, _targetId: string) => {
      callOrder.push('onRemoveWireDefinition');
    });
    const onClose = vi.fn();
    useMcpBindingStore.setState({ bindings: [binding], unbind });

    const { getByTestId } = render(
      React.createElement(WireConfigPopover, {
        binding,
        x: 100,
        y: 200,
        onClose,
        onRemoveWireDefinition,
      }),
    );

    fireEvent.click(getByTestId('wire-disconnect'));

    // unbind is still pending here: the definition must already be removed.
    expect(callOrder).toEqual(['onRemoveWireDefinition', 'unbind']);
    expect(onRemoveWireDefinition).toHaveBeenCalledWith('agent-1', 'browser-1');
    expect(unbind).toHaveBeenCalledWith('agent-1', 'browser-1');
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { resolveUnbind(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
