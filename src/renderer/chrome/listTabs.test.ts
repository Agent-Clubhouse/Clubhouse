import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useSidebarMode } from './listTabs';
import { useUIStore } from '../stores/uiStore';

describe('Chrome sidebar routing', () => {
  it.each(['agents', 'plugin:files', 'plugin:git', 'plugin:terminal', 'plugin:canvas', 'plugin:custom', 'plugin:app:canvas'])
    ('keeps the agent tree for %s rather than reviving retired plugin lists', explorerTab => {
      useUIStore.setState({ explorerTab });
      expect(renderHook(() => useSidebarMode()).result.current).toBe('tree');
    });
  it.each(['settings', 'help'] as const)('retains the %s navigator', explorerTab => {
    useUIStore.setState({ explorerTab });
    expect(renderHook(() => useSidebarMode()).result.current).toBe(explorerTab);
  });
});
