/** What a member's tool save says when it doesn't go through (#5089). */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GROUP_WRITE_UNKNOWN_MESSAGE } from '../../../shared/group-project-types';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useMcpBindingStore } from '../../stores/mcpBindingStore';
import { GroupProjectMemberToolsSection } from './GroupProjectMemberToolsSection';

const GP = 'gp_tools';
const member = { agentId: 'a1', agentName: 'bold-falcon', targetId: GP, targetKind: 'group-project' as const, label: 'Release' };

async function save(failure: Error) {
  useMcpBindingStore.setState({ bindings: [member], setDisabledTools: vi.fn().mockRejectedValue(failure) });
  render(<GroupProjectMemberToolsSection groupProjectId={GP} />);
  fireEvent.click(screen.getByRole('button', { name: 'Tools for bold-falcon' }));
  await act(async () => { fireEvent.click(screen.getByTestId('wire-permissions-save')); });
}

const original = useMcpBindingStore.getState().setDisabledTools;

beforeEach(() => {
  useGroupProjectStore.setState({ operations: {} });
  vi.spyOn(window.clubhouse.groupProject, 'getOperations').mockResolvedValue({ operations: [], omittedQueued: 0 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useMcpBindingStore.setState({ bindings: [], setDisabledTools: original });
});

describe('GroupProjectMemberToolsSection failed saves', () => {
  it('says Not saved. when nothing changed', async () => {
    await save(new Error('EACCES'));
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved. EACCES');
    expect(window.clubhouse.groupProject.getOperations).not.toHaveBeenCalled();
  });

  it('on a copy with no answer from the host, says the outcome is unknown and reads the changes again', async () => {
    await save(new Error(`Error invoking remote method 'mcp-binding:set-disabled-tools': GroupProjectHostError: ${GROUP_WRITE_UNKNOWN_MESSAGE}`));
    expect(screen.getByRole('alert').textContent).toBe(`Outcome unknown. ${GROUP_WRITE_UNKNOWN_MESSAGE}`);
    expect(window.clubhouse.groupProject.getOperations).toHaveBeenCalledWith(GP);
  });
});
