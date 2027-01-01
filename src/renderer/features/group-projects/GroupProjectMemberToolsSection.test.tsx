/** What a member's tool save says when it doesn't go through (#5089). */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GROUP_PROJECT_TOOL_SUFFIXES } from '../../../shared/group-project-permissions';
import { GROUP_WRITE_UNKNOWN_MESSAGE } from '../../../shared/group-project-types';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useMcpBindingStore } from '../../stores/mcpBindingStore';
import { GroupProjectMemberToolsSection } from './GroupProjectMemberToolsSection';

const GP = 'gp_tools';
const STILL_OFF = 'Tools you turned off stay off for now.';
const member = { agentId: 'a1', agentName: 'bold-falcon', targetId: GP, targetKind: 'group-project' as const, label: 'Release' };
const unknown = () => new Error(`Error invoking remote method 'mcp-binding:set-disabled-tools': GroupProjectHostError: ${GROUP_WRITE_UNKNOWN_MESSAGE}`);

/** Flips the first tool switch (off, or back on when it starts off) and saves. */
async function save(failure: Error, startsOff = false) {
  useMcpBindingStore.setState({
    bindings: [{ ...member, ...(startsOff && { disabledTools: [GROUP_PROJECT_TOOL_SUFFIXES[0]] }) }],
    setDisabledTools: vi.fn().mockRejectedValue(failure),
    loadBindings: vi.fn().mockResolvedValue(undefined),
  });
  render(<GroupProjectMemberToolsSection groupProjectId={GP} />);
  fireEvent.click(screen.getByRole('button', { name: 'Tools for bold-falcon' }));
  fireEvent.click(screen.getAllByRole('switch')[0]);
  await act(async () => { fireEvent.click(screen.getByTestId('wire-permissions-save')); });
}

const { setDisabledTools, loadBindings } = useMcpBindingStore.getState();

beforeEach(() => {
  useGroupProjectStore.setState({ operations: {} });
  vi.spyOn(window.clubhouse.groupProject, 'getOperations').mockResolvedValue({ operations: [], omittedQueued: 0 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useMcpBindingStore.setState({ bindings: [], setDisabledTools, loadBindings });
});

describe('GroupProjectMemberToolsSection failed saves', () => {
  it('says a tool turned off stays off, and reads the bindings again', async () => {
    await save(new Error('EACCES'));
    expect(screen.getByRole('alert').textContent).toBe(`Not saved. ${STILL_OFF} EACCES`);
    expect(useMcpBindingStore.getState().loadBindings).toHaveBeenCalled();
    expect(window.clubhouse.groupProject.getOperations).not.toHaveBeenCalled();
  });

  it('says only Not saved. when nothing was turned off', async () => {
    await save(new Error('EACCES'), true);
    expect(screen.getByRole('alert').textContent).toBe('Not saved. EACCES');
  });

  it('on a copy with no answer from the host, says the outcome is unknown and reads the changes again', async () => {
    await save(unknown());
    expect(screen.getByRole('alert').textContent).toBe(`Outcome unknown. ${GROUP_WRITE_UNKNOWN_MESSAGE} ${STILL_OFF}`);
    expect(window.clubhouse.groupProject.getOperations).toHaveBeenCalledWith(GP);
    expect(useMcpBindingStore.getState().loadBindings).toHaveBeenCalled();
  });

  it('on a copy, adds nothing when no tool was turned off', async () => {
    await save(unknown(), true);
    expect(screen.getByRole('alert').textContent).toBe(`Outcome unknown. ${GROUP_WRITE_UNKNOWN_MESSAGE}`);
  });

  // The literal, not the shared constant: this is the wording a person reads (#5096).
  const savedOnHost = () => new Error("Error invoking remote method 'mcp-binding:set-disabled-tools': GroupProjectHostError: Saved on the host; this copy couldn't record it.");

  it('never says Not saved. when the host applied it and only this copy failed (#5096)', async () => {
    await save(savedOnHost());
    expect(screen.getByRole('alert').textContent).toBe("Saved on the host; this copy couldn't record it.");
    expect(useMcpBindingStore.getState().loadBindings).toHaveBeenCalled();
  });

  it('says a turn-on saved only on the host stays off here (#5096)', async () => {
    await save(savedOnHost(), true);
    expect(screen.getByRole('alert').textContent).toBe("Saved on the host; this copy couldn't record it. Tools you turned on stay off here for now.");
  });

  it('shows main’s own words when the host didn’t take a change and tools stay off here', async () => {
    await save(new Error("Error invoking remote method 'mcp-binding:set-disabled-tools': GroupProjectHostError: Desk didn’t take this change: Not allowed. Tools you turned off stay off on this computer only."));
    expect(screen.getByRole('alert').textContent).toBe('Desk didn’t take this change: Not allowed. Tools you turned off stay off on this computer only.');
    expect(window.clubhouse.groupProject.getOperations).toHaveBeenCalledWith(GP);
  });
});

describe('GroupProjectMemberToolsSection tools off on this computer only', () => {
  it('names them, and says the host didn’t take the change', async () => {
    vi.mocked(window.clubhouse.groupProject.getOperations).mockResolvedValue({
      operations: [], omittedQueued: 0, keptOff: [{ agentId: 'a1', tools: ['read_topic', 'post_bulletin'], host: 'Desk' }],
    });
    useGroupProjectStore.setState({ projects: [{ id: GP, name: 'Release', network: { role: 'replica' } } as never] });
    useMcpBindingStore.setState({ bindings: [member] });
    await act(async () => { render(<GroupProjectMemberToolsSection groupProjectId={GP} />); });
    expect(screen.getByText('Off on this computer only: read topic, post bulletin. Desk didn’t take the change.')).toBeTruthy();
    useGroupProjectStore.setState({ projects: [] });
  });
});
describe('GroupProjectMemberToolsSection names whose tools these are', () => {
  const remote = { ...member, agentId: 'a9', agentName: 'calm-otter' };
  const row = (agentId: string, machineLabel: string, thisComputer: boolean) => ({
    agentId, machine: machineLabel, key: `${agentId}@${machineLabel}`, machineLabel, thisComputer, label: agentId, kind: 'durable', provenance: 'auto',
  });
  const subject = async (name: string) => {
    await act(async () => { render(<GroupProjectMemberToolsSection groupProjectId={GP} />); });
    fireEvent.click(screen.getByRole('button', { name: `Tools for ${name}` }));
    return screen.getByTestId('wire-permissions-subject');
  };

  it('shows the member and its computer from the roster, with the group beneath', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'getRoster').mockResolvedValue({
      groupProjectId: GP, status: 'available', source: 'live', hostName: 'Studio Mac', fetchedAt: new Date().toISOString(),
      members: [row('a1', 'This computer', true), row('a1', 'Laptop', false), row('a9', 'Studio Mac', false)],
      copies: [], hostInventory: 'complete', truncated: false, copiesCut: false, complete: true,
    } as never);
    useMcpBindingStore.setState({ bindings: [member, remote] });
    const shown = await subject('calm-otter');
    expect(shown).toHaveTextContent('calm-otter · Studio Mac');
    expect(shown).toHaveTextContent('In Release');
  });

  it('says this computer for a binding held here when the roster can not be read', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'getRoster').mockRejectedValue(new Error('offline'));
    useMcpBindingStore.setState({ bindings: [member] });
    expect(await subject('bold-falcon')).toHaveTextContent('bold-falcon · This computer');
  });
});
