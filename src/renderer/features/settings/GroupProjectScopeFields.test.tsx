/** #5118: a failed scope apply says what is saved now. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupProject, GroupProjectScope } from '../../../shared/group-project-types';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { GroupProjectScopeEditor } from './GroupProjectScopeFields';

const APP: GroupProjectScope = { level: 'app', reach: 'local' };
const NARROW: GroupProjectScope = { level: 'project', projectId: 'proj-a', reach: 'local' };
const OTHER: GroupProjectScope = { level: 'project', projectId: 'proj-b', reach: 'local' };

const group = (scope: GroupProjectScope | undefined): GroupProject => ({
  id: 'gp1', name: 'Release', description: '', instructions: '', createdAt: '2026-12-07T00:00:00Z', metadata: {}, scope,
});

const refused = () => new Error('Error invoking remote method \'group-project:set-scope\': Error: the disk is full');
const api = () => window.clubhouse.groupProject;

beforeEach(() => {
  vi.restoreAllMocks();
  useProjectStore.setState({ projects: [{ id: 'proj-a', name: 'Proj A', path: '/a' }, { id: 'proj-b', name: 'Proj B', path: '/b' }] as never });
  vi.spyOn(api(), 'previewScope').mockResolvedValue({ scope: NARROW, leaving: [], returning: [] });
  vi.spyOn(api(), 'setScope').mockRejectedValue(refused());
});

/** The editor as the workspace mounts it: its project comes from the store. */
function Editor() {
  const project = useGroupProjectStore((s) => s.projects[0]);
  return <GroupProjectScopeEditor project={project} />;
}

const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};

async function apply(before: GroupProjectScope | undefined) {
  useGroupProjectStore.setState({ projects: [group(before)] });
  await act(async () => { render(<Editor />); });
  await act(async () => { fireEvent.change(screen.getByLabelText('Covers'), { target: { value: 'project:proj-a' } }); });
  await click('Review change');
  await click('Apply scope');
}

describe('a failed scope apply', () => {
  it.each([
    ['the old scope', APP, APP, 'Scope not changed. the disk is full'],
    ['the new scope', APP, NARROW, 'Scope changed, but updating members didn\'t finish. the disk is full'],
    ['another scope', APP, OTHER, 'Couldn\'t confirm whether the scope changed. the disk is full'],
    ['no scope, as before', undefined, undefined, 'Scope not changed. the disk is full'],
    ['the new scope, from none', undefined, NARROW, 'Scope changed, but updating members didn\'t finish. the disk is full'],
    ['no scope, though there was one', APP, undefined, 'Couldn\'t confirm whether the scope changed. the disk is full'],
  ])('reads the group project again and finds %s', async (_case, before, now, text) => {
    const get = vi.spyOn(api(), 'get').mockResolvedValue(group(now));
    await apply(before);

    expect(screen.getByRole('alert').textContent).toBe(text);
    expect(get).toHaveBeenCalledExactlyOnceWith('gp1');
    expect(api().setScope).toHaveBeenCalledTimes(1);
    expect(useGroupProjectStore.getState().projects[0].scope).toEqual(now);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the saved scope as current once it did change', async () => {
    vi.spyOn(api(), 'get').mockResolvedValue(group(NARROW));
    await apply(APP);
    expect(screen.getByLabelText('Covers')).toHaveValue('project:proj-a');
    expect(screen.getByRole('button', { name: 'Review change' })).toBeDisabled();
  });

  it.each([
    ['fails', () => Promise.reject(new Error('unreadable'))],
    ['finds nothing', () => Promise.resolve(null)],
    ['returns another group project', () => Promise.resolve({ ...group(NARROW), id: 'gp2' })],
  ])('can\'t confirm the outcome when the re-read %s', async (_case, read) => {
    vi.spyOn(api(), 'get').mockImplementation(read);
    await apply(APP);
    expect(screen.getByRole('alert').textContent).toBe('Couldn\'t confirm whether the scope changed. the disk is full');
    expect(useGroupProjectStore.getState().projects).toEqual([group(APP)]);
    expect(api().setScope).toHaveBeenCalledTimes(1);
  });

  it('keeps the fields off until the re-read answers', async () => {
    let answer = (_: GroupProject) => {};
    vi.spyOn(api(), 'get').mockReturnValue(new Promise<GroupProject>((resolve) => { answer = resolve; }));
    await apply(APP);
    expect(screen.getByLabelText('Covers')).toBeDisabled();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { answer(group(APP)); });
    expect(screen.getByLabelText('Covers')).toBeEnabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Scope not changed.');
  });
});

describe('the Covers search', () => {
  it('appears for a long list, narrows it, and keeps the selection listed', async () => {
    useProjectStore.setState({ projects: ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'].map((name) => ({ id: name, name, path: `/${name}` })) as never });
    useGroupProjectStore.setState({ projects: [group({ level: 'project', projectId: 'Alpha', reach: 'local' })] });
    await act(async () => { render(<Editor />); });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search projects to cover' }), { target: { value: 'zet' } });
    const options = [...screen.getByLabelText('Covers').querySelectorAll('option')].map((o) => o.textContent);
    expect(options).toEqual(['The whole app', 'Alpha', 'Zeta']);
    // Filtering doesn't choose: the selection is stated, and typing says so.
    expect(screen.getByTestId('scope-selection')).toHaveTextContent('Selected: Alpha');
    expect(screen.getByText('1 project matches. Choose one in the Covers list; typing here doesn’t change what’s covered.')).toBeInTheDocument();
  });
});
