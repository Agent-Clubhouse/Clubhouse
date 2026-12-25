import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockReadImage = vi.fn();
const mockRead = vi.fn();
vi.mock('electron', () => ({
  clipboard: { read: (...args: unknown[]) => mockRead(...args) },
  nativeImage: { createFromBuffer: (...args: unknown[]) => mockReadImage(...args) },
}));

import { readImageSafe, notifyResume, _resetForTest, WAKE_COOLDOWN_MS } from './clipboard-guard';

describe('clipboard-guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetForTest();
    mockRead.mockResolvedValue([{ types: ['image/png'], getType: async () => new Blob(['png']) }]);
  });

  it('returns image data on successful read', async () => {
    const fakePng = Buffer.from('fake-png-data');
    mockReadImage.mockReturnValue({
      isEmpty: () => false,
      toPNG: () => fakePng,
    });

    const result = await readImageSafe();
    expect(result).toEqual({
      base64: fakePng.toString('base64'),
      mimeType: 'image/png',
    });
  });

  it('returns null when clipboard has no image', async () => {
    mockRead.mockResolvedValue([{ types: ['text/plain'] }]);

    const result = await readImageSafe();
    expect(result).toBeNull();
    expect(mockReadImage).not.toHaveBeenCalled();
  });

  it('prefers PNG across items and normalizes a JPEG-only clipboard to PNG', async () => {
    const jpeg = { types: ['image/jpeg'], getType: vi.fn(async () => new Blob(['jpeg'])) };
    const png = { types: ['image/png'], getType: vi.fn(async () => new Blob(['png'])) };
    mockReadImage.mockReturnValue({ isEmpty: () => false, toPNG: () => Buffer.from('normalized') });
    mockRead.mockResolvedValue([jpeg, png]);
    await readImageSafe();
    expect(png.getType).toHaveBeenCalledWith('image/png');
    expect(jpeg.getType).not.toHaveBeenCalled();
    mockRead.mockResolvedValue([jpeg]);
    expect(await readImageSafe()).toEqual({ base64: Buffer.from('normalized').toString('base64'), mimeType: 'image/png' });
    expect(jpeg.getType).toHaveBeenCalledWith('image/jpeg');
  });

  it('returns null without encoding when nativeImage is empty', async () => {
    const toPNG = vi.fn(() => Buffer.from('should-not-encode'));
    mockReadImage.mockReturnValue({ isEmpty: () => true, toPNG });

    const result = await readImageSafe();
    expect(result).toBeNull();
    expect(mockReadImage).toHaveBeenCalledOnce();
    expect(toPNG).not.toHaveBeenCalled();
  });

  it('returns null without decoding when clipboard payload lacks arrayBuffer', async () => {
    mockRead.mockResolvedValue([{ types: ['image/png'], getType: async () => ({ notArrayBuffer: true }) }]);

    const result = await readImageSafe();
    expect(result).toBeNull();
    expect(mockReadImage).not.toHaveBeenCalled();
  });

  it.each([
    ['clipboard.read rejects', () => { mockRead.mockRejectedValue(new Error('pasteboard unavailable')); }],
    ['item.getType rejects', () => { mockRead.mockResolvedValue([{ types: ['image/png'], getType: async () => { throw new Error('unavailable'); } }]); }],
    ['nativeImage.createFromBuffer throws', () => { mockReadImage.mockImplementation(() => { throw new Error('pasteboard error'); }); }],
    ['image.toPNG throws', () => { mockReadImage.mockReturnValue({ isEmpty: () => false, toPNG: () => { throw new Error('encode failed'); } }); }],
  ])('returns null when %s', async (_case, arrange) => {
    arrange();
    expect(await readImageSafe()).toBeNull();
  });

  describe('wake cooldown', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns null immediately during wake cooldown', async () => {
      notifyResume();

      const result = await readImageSafe();

      expect(result).toBeNull();
      expect(mockRead).not.toHaveBeenCalled();
    });

    it('enforces the exact 5000ms wake cooldown boundary', async () => {
      expect(WAKE_COOLDOWN_MS).toBe(5_000);
      const fakePng = Buffer.from('after-wake');
      mockReadImage.mockReturnValue({
        isEmpty: () => false,
        toPNG: () => fakePng,
      });

      notifyResume();
      vi.advanceTimersByTime(4_999);
      expect(await readImageSafe()).toBeNull();
      expect(mockRead).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(await readImageSafe()).toEqual({
        base64: fakePng.toString('base64'),
        mimeType: 'image/png',
      });
      expect(mockReadImage).toHaveBeenCalledOnce();
    });

    it('second wake resets the cooldown timer', async () => {
      notifyResume();
      vi.advanceTimersByTime(3000);

      // Second wake resets — cooldown starts fresh
      notifyResume();
      vi.advanceTimersByTime(3000);

      // 3s after second wake — still in cooldown (5s window)
      const result = await readImageSafe();
      expect(result).toBeNull();
      expect(mockRead).not.toHaveBeenCalled();
    });

    it('does not block reads before any wake even when system time is below the cooldown window', async () => {
      vi.setSystemTime(1_000);
      const fakePng = Buffer.from('early-clock');
      mockReadImage.mockReturnValue({ isEmpty: () => false, toPNG: () => fakePng });

      const result = await readImageSafe();
      expect(result).toEqual({ base64: fakePng.toString('base64'), mimeType: 'image/png' });

      // Fresh module initialization also starts outside wake cooldown at low timestamps.
      vi.resetModules();
      const fresh = await import('./clipboard-guard');
      expect(await fresh.readImageSafe()).toEqual({ base64: fakePng.toString('base64'), mimeType: 'image/png' });
    });
  });
});
