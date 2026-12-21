import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppNotice } from '../../shared/one-time-notices';

vi.mock('./settings-store', () => ({ createSettingsStore: () => ({ get: () => ({ shown: [] }) }) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
import { createNoticeService } from './one-time-notices';

let saved: string[];
let service: ReturnType<typeof createNoticeService>;
const broadcast = vi.fn();
const notice = (id: string, once = true): AppNotice => ({ id, text: id, kind: 'info', once });
beforeEach(() => {
  saved = [];
  broadcast.mockClear();
  service = createNoticeService({ shown: () => saved, saveShown: ids => { saved = ids; }, broadcast });
});

describe('unified notice delivery', () => {
  it('keeps every pre-window notice until the first subscribed window takes them', () => {
    service.postNotice(notice('first'));
    service.postNotice(notice('second'));
    expect(saved).toEqual([]);
    expect(service.takePendingNotices(1, true)).toEqual([notice('first'), notice('second')]);
    expect(service.takePendingNotices(2, true)).toEqual([]);
    expect(saved).toEqual(['first', 'second']);
  });
  it('deduplicates pending and shown once IDs, including after a restart', () => {
    service.postNotice(notice('once'));
    service.postNotice(notice('once'));
    expect(service.takePendingNotices(1, true)).toHaveLength(1);
    service = createNoticeService({ shown: () => saved, saveShown: ids => { saved = ids; }, broadcast });
    service.postNotice(notice('once'));
    expect(service.takePendingNotices(2, true)).toEqual([]);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });
  it('broadcasts live notices and continues to deliver repeated non-once events', () => {
    service.takePendingNotices(1, true);
    service.takePendingNotices(2, false);
    service.postNotice(notice('live', false));
    service.postNotice(notice('live', false));
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith(notice('live', false));
    expect(service.takePendingNotices(1, true)).toEqual([]);
  });
  it('keeps main-only notices pending through a popout and removes closed readiness', () => {
    service.takePendingNotices(2, false);
    service.postNotice({ ...notice('main'), mainOnly: true });
    expect(service.takePendingNotices(2, false)).toEqual([]);
    expect(service.takePendingNotices(1, true)).toHaveLength(1);
    service.forgetWindow(1);
    service.forgetWindow(2);
    service.postNotice(notice('later'));
    expect(saved).not.toContain('later');
    expect(service.takePendingNotices(3, true)).toHaveLength(1);
  });
  it('delivers recovery only to its window and drops it when that window is destroyed', () => {
    service.postNotice(notice('recovery', false), 2);
    expect(service.takePendingNotices(1, true)).toEqual([]);
    expect(service.takePendingNotices(2, true)).toEqual([notice('recovery', false)]);
    service.postNotice(notice('gone', false), 2);
    service.forgetWindow(2);
    expect(service.takePendingNotices(2, true)).toEqual([]);
  });
  it('queues notices while an existing renderer reloads', () => {
    service.takePendingNotices(1, true);
    service.pauseWindow(1);
    service.postNotice(notice('during-reload'));
    expect(saved).toEqual([]);
    expect(service.takePendingNotices(1, true)).toEqual([notice('during-reload')]);
  });
  it('records every plugin in a grouped migration toast', () => {
    service.postNotice({ ...notice('group'), onceIds: ['plugin:a', 'plugin:b'] });
    expect(service.isKnown('plugin:a')).toBe(true);
    expect(service.isShown('plugin:a')).toBe(false);
    service.takePendingNotices(1, true);
    expect(service.isShown('plugin:a')).toBe(true);
    expect(service.isShown('plugin:b')).toBe(true);
  });
});
