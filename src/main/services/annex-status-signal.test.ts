import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { annexLinkHealth } from './annex-link-status';
import { annexStatusChanged, onAnnexStatusChanged, resetAnnexStatusSignalForTests } from './annex-status-signal';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { annexLinkHealth.clear(); resetAnnexStatusSignalForTests(); vi.useRealTimers(); });

describe('Annex status signal (#5470)', () => {
  it('tells a burst once, then nothing until the next change', () => {
    const heard = vi.fn();
    onAnnexStatusChanged(heard);
    annexStatusChanged(); annexStatusChanged();
    vi.advanceTimersByTime(100);
    expect(heard).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('tells when a connection\'s health is recorded, and not when it is read', () => {
    const heard = vi.fn();
    onAnnexStatusChanged(heard);
    annexLinkHealth.record('peer', 'control', 'out', 'handshake-timeout');
    vi.advanceTimersByTime(100);
    expect(heard).toHaveBeenCalledTimes(1);
    annexLinkHealth.list();
    vi.advanceTimersByTime(60_000);
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
