/** Read-only recovery discovery and inert IPC ports; no native Save or user storage. */
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RecoveredPatchesSection } from './RecoveredPatchesSection';
beforeEach(() => { vi.clearAllMocks(); window.clubhouse.agent.listRecoveredPatches = vi.fn(async () => []); });
it.each(['win32', undefined])('hides recovery on %s without reading storage', async platform => {
  const view = render(<RecoveredPatchesSection platform={platform} />); await act(async () => {});
  expect(view.container).toBeEmptyDOMElement(); expect(window.clubhouse.agent.listRecoveredPatches).not.toHaveBeenCalled();
});
it('hides an empty host store after read-only discovery', async () => {
  const view = render(<RecoveredPatchesSection platform="darwin" />);
  await waitFor(() => expect(window.clubhouse.agent.listRecoveredPatches).toHaveBeenCalledOnce());
  expect(view.container).toBeEmptyDOMElement(); expect(screen.queryByText(/Recovered patches/)).toBeNull();
});
it('does not resurrect a late retained-file discovery after the platform becomes unsupported', async () => {
  let release!: (rows: never[]) => void; vi.mocked(window.clubhouse.agent.listRecoveredPatches).mockReturnValueOnce(new Promise(done => { release = done; }));
  const view = render(<RecoveredPatchesSection platform="darwin" />); view.rerender(<RecoveredPatchesSection platform="win32" />);
  await act(async () => release([{} as never])); expect(view.container).toBeEmptyDOMElement();
  expect(window.clubhouse.agent.listRecoveredPatches).toHaveBeenCalledOnce();
});
