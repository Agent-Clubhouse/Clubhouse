import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedPartSummary, ProjectPartReview, ProjectPartsInventory } from '../../../shared/managed-agents-types';
import { ProjectPartsSection } from './ProjectParts';
import { sourceLabel } from './managedApi';

const m = () => window.clubhouse.managed;
const ok = <T,>(value: T) => ({ ok: true, value }) as never;

const inventory: ProjectPartsInventory = {
  projectId: 'proj-1', projectName: 'Demo', notes: [],
  items: [
    { key: 'skill:review', kind: 'skill', name: 'review', state: 'available', hash: 'h1' },
    { key: 'skill:deploy', kind: 'skill', name: 'deploy', state: 'changed', hash: 'h3', partId: 'p-deploy', partName: 'Deploy' },
    { key: 'skill:docs', kind: 'skill', name: 'docs', state: 'added', hash: 'h4', partId: 'p-docs', partName: 'Docs' },
    { key: 'skill:leaky', kind: 'skill', name: 'leaky', state: 'refused', problem: 'The complete skill bundle contains credentials; nothing was imported.' },
    { key: 'mcp:tickets', kind: 'mcp', name: 'tickets', state: 'available', hash: 'h2' },
  ],
  gone: [{ key: 'skill:old', partId: 'p-old', partName: 'Old' }],
};

const summary = (id: string): ManagedPartSummary => ({ id, kind: 'skill', name: id, description: '', builtin: false, revision: 1, updatedAt: '', usedBy: [], templates: [], preview: '' });

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(m(), 'projectParts').mockResolvedValue(ok(inventory));
});

describe('ProjectPartsSection', () => {
  it('lists the repository parts of one kind with their state, and selects nothing by itself', async () => {
    const onUse = vi.fn();
    render(<ProjectPartsSection projectPath="/repo" kind="skill" selected={['p-docs']} onUse={onUse} />);
    const rows = await screen.findAllByTestId('managed-project-part-row');
    expect(rows.map((r) => r.getAttribute('data-state'))).toEqual(['available', 'changed', 'added', 'refused']);
    expect(rows[0].textContent).toContain('Not in the library yet');
    expect(rows[1].textContent).toContain('Changed in the repository');
    expect(rows[2].textContent).toContain('In use');
    expect(rows[3].textContent).toContain('credentials');
    expect(within(rows[3]).queryByRole('button')).toBeNull();
    expect(screen.getByTestId('managed-project-part-gone').textContent).toContain('agents that use it keep it');
    expect(screen.queryByText('tickets')).toBeNull();
    expect(onUse).not.toHaveBeenCalled();
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Use Deploy' }));
    expect(onUse).toHaveBeenCalledWith({ id: 'p-deploy', kind: 'skill' });
  });

  it('shows nothing for a template or a project with no parts', async () => {
    vi.spyOn(m(), 'projectParts').mockResolvedValue(ok({ ...inventory, items: [], gone: [] }));
    const { container } = render(<ProjectPartsSection projectPath="/repo" kind="block" selected={[]} />);
    await waitFor(() => expect(m().projectParts).toHaveBeenCalled());
    expect(container.textContent).toBe('');
    const none = render(<ProjectPartsSection projectPath={undefined} kind="block" selected={[]} />);
    expect(none.container.textContent).toBe('');
  });

  it('reviews the full content before adding, and adds only when asked', async () => {
    const review: ProjectPartReview = {
      item: inventory.items[0], projectName: 'Demo', droppedEnvValues: [], dependencies: ['git (tool)'],
      content: { kind: 'skill', skillName: 'review', files: [{ path: 'SKILL.md', content: 'Review the change.' }, { path: 'run.sh', content: 'echo', executable: true }] },
      matches: [{ id: 'lib-review', name: 'review', sameContent: false, builtin: false, reusable: false }],
      suggestedName: 'review 2',
    };
    vi.spyOn(m(), 'reviewProjectPart').mockResolvedValue(ok(review));
    const add = vi.spyOn(m(), 'addProjectPart').mockResolvedValue(ok(summary('p-new')));
    const onUse = vi.fn();
    render(<ProjectPartsSection projectPath="/repo" kind="skill" selected={[]} agentName="lead" onUse={onUse} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review review' }));
    const content = await screen.findByTestId('managed-project-part-content');
    expect(content.textContent).toContain('Review the change.');
    expect(content.textContent).toContain('run.sh (executable)');
    expect(screen.getByTestId('managed-project-part-dependencies').textContent).toContain('git (tool)');
    expect(screen.getByTestId('managed-project-part-name-clash').textContent).toContain('doesn\'t replace it');
    expect((screen.getByTestId('managed-project-part-name') as HTMLInputElement).value).toBe('review 2');
    expect(add).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('managed-project-part-add-use'));
    await waitFor(() => expect(add).toHaveBeenCalledWith('/repo', 'skill:review', 'h1', { mode: 'copy', name: 'review 2' }));
    await waitFor(() => expect(onUse).toHaveBeenCalledWith({ id: 'p-new', kind: 'skill' }));
  });

  it('a repository change shows the difference, and Keep mine leaves the part', async () => {
    const review: ProjectPartReview = {
      item: inventory.items[1], projectName: 'Demo', droppedEnvValues: [], dependencies: [], matches: [], suggestedName: 'deploy',
      content: { kind: 'skill', skillName: 'deploy', files: [{ path: 'SKILL.md', content: 'Deploy on Fridays.' }] },
      current: { id: 'p-deploy', name: 'Deploy', revision: 3, usedBy: 2, content: { kind: 'skill', skillName: 'deploy', files: [{ path: 'SKILL.md', content: 'Never deploy on Fridays.' }] } },
    };
    vi.spyOn(m(), 'reviewProjectPart').mockResolvedValue(ok(review));
    const update = vi.spyOn(m(), 'updateProjectPart');
    const keep = vi.spyOn(m(), 'keepProjectPart').mockResolvedValue(ok(undefined));
    render(<ProjectPartsSection projectPath="/repo" kind="skill" selected={[]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review the change to deploy' }));
    const diff = await screen.findByTestId('managed-project-part-diff');
    expect(diff.querySelector('[data-kind="theirs"]')?.textContent).toContain('Never deploy on Fridays.');
    expect(diff.querySelector('[data-kind="yours"]')?.textContent).toContain('Deploy on Fridays.');
    expect(screen.getByText(/used by 2 agents/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('managed-project-part-keep'));
    await waitFor(() => expect(keep).toHaveBeenCalledWith('/repo', 'p-deploy', 'h3'));
    expect(update).not.toHaveBeenCalled();
  });

  const failed = (code: string, message?: string) => ({ ok: false, code, message }) as never;
  const file = (content: string) => ({ kind: 'skill' as const, skillName: 'deploy', files: [{ path: 'SKILL.md', content }] });
  const changeAt = (revision: number, library: string, state: 'changed' | 'added' = 'changed'): ProjectPartReview => ({
    item: { ...inventory.items[1], state }, projectName: 'Demo', droppedEnvValues: [], dependencies: [], matches: [], suggestedName: 'deploy',
    content: file('Deploy on Fridays.'),
    current: { id: 'p-deploy', name: 'Deploy', revision, usedBy: 2, content: file(library) },
  });
  const row = (key: string) => screen.getAllByTestId('managed-project-part-row').find((r) => r.getAttribute('data-key') === key)!;
  const openChange = async () => {
    render(<ProjectPartsSection projectPath="/repo" kind="skill" selected={[]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review the change to deploy' }));
    await screen.findByTestId('managed-project-part-diff');
  };

  it('an update that fails after the commit reads the part again, and a retry uses the current revision', async () => {
    const read = vi.spyOn(m(), 'reviewProjectPart')
      .mockResolvedValueOnce(ok(changeAt(3, 'Never deploy on Fridays.')))
      .mockResolvedValueOnce(ok(changeAt(4, 'Deploy on Fridays.')));
    const update = vi.spyOn(m(), 'updateProjectPart')
      .mockResolvedValueOnce(failed('failed'))
      .mockResolvedValueOnce(ok(summary('p-deploy')));
    await openChange();
    fireEvent.click(screen.getByTestId('managed-project-part-update'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('some of it may have been saved');
    expect(alert.textContent).not.toMatch(/try again/i);
    expect(read.mock.calls).toEqual([['/repo', 'skill:deploy'], ['/repo', 'skill:deploy']]);
    expect(screen.getByTestId('managed-project-part-diff').querySelector('[data-kind="theirs"]')).toBeNull();
    expect(m().projectParts).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    await waitFor(() => expect((screen.getByTestId('managed-project-part-update') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('managed-project-part-update'));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith('/repo', 'p-deploy', 4, 'h3'));
    await waitFor(() => expect(screen.queryByTestId('managed-project-part-dialog')).toBeNull());
  });

  it('an update that was saved before the failure says so, in the dialog and the row', async () => {
    vi.spyOn(m(), 'reviewProjectPart')
      .mockResolvedValueOnce(ok(changeAt(3, 'Never deploy on Fridays.')))
      .mockResolvedValueOnce(ok(changeAt(4, 'Deploy on Fridays.', 'added')));
    vi.spyOn(m(), 'updateProjectPart').mockRejectedValue(new Error('channel closed'));
    await openChange();
    fireEvent.click(screen.getByTestId('managed-project-part-update'));
    expect((await screen.findByRole('alert')).textContent).toContain('The update was saved: Deploy has the repository\'s copy.');
    expect(screen.getByTestId('managed-project-part-current').textContent).toContain('Deploy on Fridays.');
    expect(screen.queryByTestId('managed-project-part-update')).toBeNull();
    expect(screen.queryByTestId('managed-project-part-keep')).toBeNull();
    expect(row('skill:deploy').getAttribute('data-state')).toBe('added');
  });

  it('a refused update keeps the refusal, and shows the current revision to choose on', async () => {
    vi.spyOn(m(), 'reviewProjectPart')
      .mockResolvedValueOnce(ok(changeAt(3, 'Never deploy on Fridays.')))
      .mockResolvedValue(ok(changeAt(5, 'Ask before deploying.')));
    const update = vi.spyOn(m(), 'updateProjectPart').mockResolvedValue(failed('stale', 'It changed since you opened it.'));
    await openChange();
    fireEvent.click(screen.getByTestId('managed-project-part-update'));
    expect((await screen.findByRole('alert')).textContent).toBe('It changed since you opened it.');
    expect(screen.getByTestId('managed-project-part-diff').textContent).toContain('Ask before deploying.');
    await waitFor(() => expect((screen.getByTestId('managed-project-part-update') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('managed-project-part-update'));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith('/repo', 'p-deploy', 5, 'h3'));
  });

  it('offers no further write when the state after a failed update can\'t be read', async () => {
    vi.spyOn(m(), 'reviewProjectPart')
      .mockResolvedValueOnce(ok(changeAt(3, 'Never deploy on Fridays.')))
      .mockResolvedValueOnce(failed('failed'));
    vi.spyOn(m(), 'updateProjectPart').mockResolvedValue(failed('failed'));
    await openChange();
    fireEvent.click(screen.getByTestId('managed-project-part-update'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('it may have been saved');
    expect(alert.textContent).toContain('Check again');
    expect(alert.textContent).not.toMatch(/try again/i);
    expect(screen.queryByTestId('managed-project-part-update')).toBeNull();
    expect(screen.queryByTestId('managed-project-part-keep')).toBeNull();
    expect(screen.queryByText(/Nothing changes until you pick/)).toBeNull();
  });

  it('keeps the may-have-been-saved warning beside main\'s text when the state can\'t be read', async () => {
    vi.spyOn(m(), 'reviewProjectPart')
      .mockResolvedValueOnce(ok(changeAt(3, 'Never deploy on Fridays.')))
      .mockResolvedValueOnce(failed('failed'));
    vi.spyOn(m(), 'updateProjectPart').mockResolvedValue(failed('failed', 'ENOSPC: no space left on device.'));
    await openChange();
    fireEvent.click(screen.getByTestId('managed-project-part-update'));
    expect((await screen.findByRole('alert')).textContent)
      .toBe('ENOSPC: no space left on device. It may have been saved. Clubhouse couldn\'t read the current state. Close this, then use Check again.');
  });

  it('a failed reuse add reads nothing again', async () => {
    const read = vi.spyOn(m(), 'reviewProjectPart').mockResolvedValue(ok({
      item: inventory.items[0], projectName: 'Demo', droppedEnvValues: [], dependencies: [], suggestedName: 'review',
      content: { kind: 'skill', skillName: 'review', files: [{ path: 'SKILL.md', content: 'Review the change.' }] },
      matches: [{ id: 'lib-review', name: 'Team review', sameContent: true, builtin: false, reusable: true }],
    } satisfies ProjectPartReview));
    const add = vi.spyOn(m(), 'addProjectPart').mockResolvedValue(failed('failed', 'disk full'));
    render(<ProjectPartsSection projectPath="/repo" kind="skill" selected={[]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review review' }));
    fireEvent.click(await screen.findByRole('radio', { name: /Use Team review/ }));
    fireEvent.click(screen.getByTestId('managed-project-part-add'));
    expect((await screen.findByRole('alert')).textContent).toBe('disk full');
    expect(add).toHaveBeenCalledWith('/repo', 'skill:review', 'h1', { mode: 'reuse', partId: 'lib-review' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a failed Keep mine reads nothing again', async () => {
    const read = vi.spyOn(m(), 'reviewProjectPart').mockResolvedValue(ok(changeAt(3, 'Never deploy on Fridays.')));
    vi.spyOn(m(), 'keepProjectPart').mockResolvedValue(failed('failed', 'disk full'));
    await openChange();
    fireEvent.click(screen.getByTestId('managed-project-part-keep'));
    expect((await screen.findByRole('alert')).textContent).toBe('disk full');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a copy added only in part shows the created part, and using it adds nothing more', async () => {
    const content = { kind: 'skill' as const, skillName: 'review', files: [{ path: 'SKILL.md', content: 'Review the change.' }] };
    const before: ProjectPartReview = { item: inventory.items[0], projectName: 'Demo', droppedEnvValues: [], dependencies: [], matches: [], suggestedName: 'review', content };
    const after: ProjectPartReview = {
      ...before,
      item: { ...inventory.items[0], state: 'added', partId: 'p-new', partName: 'review' },
      current: { id: 'p-new', name: 'review', revision: 1, usedBy: 0, content },
    };
    vi.spyOn(m(), 'reviewProjectPart').mockResolvedValueOnce(ok(before)).mockResolvedValueOnce(ok(after));
    // ManagedPartCreationError, as the IPC result carries it.
    const message = 'Library part p-new was created, but metadata did not finish. Do not retry creation.';
    const add = vi.spyOn(m(), 'addProjectPart').mockResolvedValue(failed('failed', message));
    const onUse = vi.fn();
    render(<ProjectPartsSection projectPath="/repo" kind="skill" selected={[]} agentName="lead" onUse={onUse} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review review' }));
    await screen.findByTestId('managed-project-part-content');
    fireEvent.click(screen.getByTestId('managed-project-part-add'));
    expect((await screen.findByRole('alert')).textContent).toBe(`${message} It's in the library as review.`);
    expect(screen.getByTestId('managed-project-part-current').textContent).toContain('Review the change.');
    expect(screen.queryByTestId('managed-project-part-add')).toBeNull();
    expect(row('skill:review').getAttribute('data-state')).toBe('added');
    expect(row('skill:review').textContent).toContain('In the library as review');
    expect(onUse).not.toHaveBeenCalled();
    const use = screen.getByRole('button', { name: 'Use review for lead' }) as HTMLButtonElement;
    await waitFor(() => expect(use.disabled).toBe(false));
    fireEvent.click(use);
    expect(onUse).toHaveBeenCalledWith({ id: 'p-new', kind: 'skill' });
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('labels project parts in the library', () => {
    expect(sourceLabel({ builtin: false, usedBy: [], project: { projectId: 'proj-1', projectName: 'Demo' } })).toBe('Project · Demo');
    expect(sourceLabel({ builtin: false, usedBy: [], project: { projectId: 'proj-1' } })).toBe('Project · a removed project');
  });
});
