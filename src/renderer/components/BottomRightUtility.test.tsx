import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { BottomRightUtility, utilityBottom } from './BottomRightUtility';

describe('bottom-right utility layout', () => {
  it('leaves a gap above measured calls and composers', () => {
    expect(utilityBottom(800, 800)).toBe(16);
    expect(utilityBottom(600, 800, 72)).toBe(292);
    expect(utilityBottom(800, 800, 110)).toBe(134);
  });
  it('keeps utilities below modal gates and constrains short windows', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    render(<BottomRightUtility><button>End call</button></BottomRightUtility>);
    const lane = screen.getByRole('button').parentElement!;
    expect(lane.className).toContain('z-raised');
    expect(lane.style.overflowY).toBe('auto');
    vi.unstubAllGlobals();
  });
});
