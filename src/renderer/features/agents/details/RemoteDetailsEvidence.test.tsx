import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Evidence } from './RemoteDetailsEvidence';

describe('remote evidence disclosure', () => {
  it('leads with values and warnings and keeps every diagnostic reachable by an accessible button', () => {
    render(<Evidence card={{ id: 'settings', title: 'Settings', state: 'ok', summary: '', observedAt: 1, omitted: 2,
      rows: [{ label: 'Model', value: 'host-model' }], notes: ['Saved next-start preferences.', 'Model observed yesterday.', 'Current runtime is unconfirmed.'] }} />);
    expect(screen.getByText('host-model')).toBeVisible();
    expect(screen.getByText('Current runtime is unconfirmed.')).toBeVisible();
    expect(screen.getByText('Saved next-start preferences.')).not.toBeVisible();
    const button = screen.getByRole('button', { name: 'Details', expanded: false });
    expect(document.getElementById(button.getAttribute('aria-controls')!)).toHaveAttribute('hidden');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Saved next-start preferences.')).toBeVisible();
    expect(screen.getByText('Model observed yesterday.')).toBeVisible();
    expect(screen.getByText(/2 more rows omitted/)).toBeVisible();
  });
});
