import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { satelliteName } from '../../hooks/useSatelliteName';
import { RemoteComputerBadge } from './RemoteComputerBadge';

const sat = (over: Record<string, unknown> = {}) => ({ id: 'sat-1', alias: 'Office Mac', snapshot: null, ...over });

describe('satelliteName (#2766)', () => {
  it('prefers the alias, then the snapshot name, then nothing', () => {
    expect(satelliteName(sat() as never)).toBe('Office Mac');
    expect(satelliteName(sat({ alias: '  ', snapshot: { machine: { fingerprint: 'f', name: 'Mac mini' } } }) as never)).toBe('Mac mini');
    expect(satelliteName(sat({ alias: '' }) as never)).toBeNull();
    expect(satelliteName(undefined)).toBeNull();
  });
});

describe('RemoteComputerBadge', () => {
  beforeEach(() => useAnnexClientStore.setState({ satellites: [] }));

  it("shows the computer's name, truncating a long one with the full name on hover", () => {
    useAnnexClientStore.setState({ satellites: [sat()] as never });
    render(<RemoteComputerBadge satelliteId="sat-1" testId="badge" />);
    const badge = screen.getByTestId('badge');
    expect(badge.textContent).toBe('Office Mac');
    expect(badge.getAttribute('title')).toBe('Office Mac');
    expect(badge.className).toContain('truncate');
  });

  it('falls back to Other computer when the computer has no name', () => {
    useAnnexClientStore.setState({ satellites: [sat({ alias: '' })] as never });
    render(<RemoteComputerBadge satelliteId="sat-1" testId="badge" />);
    expect(screen.getByTestId('badge').textContent).toBe('Other computer');
    expect(screen.getByTestId('badge').getAttribute('title')).toBeNull();
  });

  it('falls back to Other computer when the computer is not in the store', () => {
    render(<RemoteComputerBadge satelliteId="sat-unknown" testId="badge" />);
    expect(screen.getByTestId('badge').textContent).toBe('Other computer');
  });
});
