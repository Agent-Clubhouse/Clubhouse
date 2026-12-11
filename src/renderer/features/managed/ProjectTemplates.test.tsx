import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTemplateReview, ProjectTemplatesInventory } from '../../../shared/managed-agents-types';
import { ProjectTemplatesSection } from './ProjectTemplates';

const m = () => window.clubhouse.managed;
const ok = <T,>(value: T) => ({ ok: true, value }) as never;

const inventory: ProjectTemplatesInventory = {
  projectPath: '/repo', projectId: 'proj-1', projectName: 'Demo', notes: [],
  items: [
    { key: 'reviewer', name: 'Reviewer', state: 'available', hash: 'h1' },
    { key: 'release', name: 'Release', state: 'changed', hash: 'h2', templateId: 't-release', templateName: 'Release' },
    { key: 'file:bad.json', name: 'bad.json', state: 'refused', problem: 'The template has fields Clubhouse doesn\'t take.' },
  ],
  gone: [{ key: 'old', templateId: 't-old', templateName: 'Old' }],
};

const permission = { kind: 'setting' as const, key: 'access', from: 'Default', to: 'Full access' };

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(m(), 'projectTemplates').mockResolvedValue(ok([inventory]));
});

describe('ProjectTemplatesSection', () => {
  it('lists each project\'s templates with their state', async () => {
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    const rows = await screen.findAllByTestId('managed-project-template-row');
    expect(rows.map((r) => r.getAttribute('data-state'))).toEqual(['available', 'changed', 'refused']);
    expect(within(rows[2]).queryByRole('button')).toBeNull();
    expect(screen.getByTestId('managed-project-template-gone').textContent).toContain('No longer in the repository');
  });

  it('a template that may be in an unreadable file isn\'t called gone', async () => {
    vi.spyOn(m(), 'projectTemplates').mockResolvedValue(ok([{ ...inventory, gone: [{ ...inventory.gone[0], unsure: true }] }]));
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    const row = await screen.findByTestId('managed-project-template-gone');
    expect(row.textContent).toContain('It may be in a file that can\'t be read');
    expect(row.textContent).not.toContain('No longer in the repository');
  });

  it('a part not added yet blocks adding; permissions need their own tick', async () => {
    const review = (): ProjectTemplateReview => ({
      item: inventory.items[0], projectName: 'Demo', description: 'Reviews PRs.', notes: [], suggestedName: 'Reviewer',
      refs: [{ ref: 'skill:review', kind: 'skill', partId: 'p1', partName: 'Review' }],
      settings: [{ kind: 'setting', key: 'model', from: 'unset', to: 'opus' }],
      permissions: [permission],
    });
    const reviewFn = vi.spyOn(m(), 'reviewProjectTemplate').mockImplementation(async () => ok(review()));
    const add = vi.spyOn(m(), 'addProjectTemplate').mockResolvedValue(ok({ id: 't1', name: 'Reviewer' }));
    const onNotice = vi.fn();
    render(<ProjectTemplatesSection onNotice={onNotice} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Reviewer' }));
    expect((await screen.findByTestId('managed-project-template-permissions')).textContent).toContain('Access Default → Full access');
    expect((screen.getByTestId('managed-project-template-approve') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByTestId('managed-project-template-add'));
    await waitFor(() => expect(add).toHaveBeenCalledWith('/repo', 'reviewer', 'h1', { name: 'Reviewer', approvePermissions: false }));
    expect(onNotice).toHaveBeenCalledWith('Added Reviewer.');
    expect(reviewFn).toHaveBeenCalledWith('/repo', 'reviewer', false);
  });

  it('an unresolved part disables Add and says what to do', async () => {
    vi.spyOn(m(), 'reviewProjectTemplate').mockResolvedValue(ok({
      item: inventory.items[0], projectName: 'Demo', description: '', notes: [], suggestedName: 'Reviewer', settings: [], permissions: [],
      refs: [{ ref: 'skill:review', kind: 'skill', unresolved: 'not_added' }],
    } satisfies ProjectTemplateReview));
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Reviewer' }));
    const refs = await screen.findByTestId('managed-project-template-refs');
    expect(refs.textContent).toContain('Add it from the project first');
    expect((screen.getByTestId('managed-project-template-add') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a change goes through the template push dialog, and only ticked agents get it', async () => {
    const target = (agentId: string, running: boolean) => ({ projectPath: '/repo', agentId, agentName: agentId, color: 'indigo', running, applicable: 1, total: 1 });
    vi.spyOn(m(), 'reviewProjectTemplate').mockResolvedValue(ok({
      item: inventory.items[1], projectName: 'Demo', description: '', notes: [], suggestedName: 'Release', settings: [], permissions: [], refs: [],
      current: { id: 't-release', name: 'Release', consumers: 2 },
      push: { changes: [{ kind: 'add', part: 'block', id: 'b1', name: 'Tagging' }], targets: [target('lead', true), target('scout', false)] },
    } satisfies ProjectTemplateReview));
    const update = vi.spyOn(m(), 'updateProjectTemplate').mockResolvedValue(ok({ failed: [] }));
    const keep = vi.spyOn(m(), 'keepProjectTemplate');
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review the change to Release' }));
    fireEvent.click(await screen.findByTestId('managed-project-template-continue'));
    const dialog = await screen.findByTestId('managed-template-push-dialog');
    expect(within(dialog).getByTestId('managed-template-targets').textContent).toContain('applies on restart');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Apply to scout' }));
    fireEvent.click(within(dialog).getByTestId('managed-template-save-apply'));
    await waitFor(() => expect(update).toHaveBeenCalledWith('/repo', 't-release', 'h2', { approvePermissions: false, targets: [{ projectPath: '/repo', agentId: 'lead' }] }));
    expect(keep).not.toHaveBeenCalled();
  });
});

describe('ProjectTemplateDialog while the preview is read again (#5406)', () => {
  const answer = (item: number, hash: string): ProjectTemplateReview => ({
    item: { ...inventory.items[item], hash }, projectName: 'Demo', description: '', notes: [], suggestedName: 'Reviewer', refs: [], settings: [], permissions: [permission],
  });
  const changed = (hash: string): ProjectTemplateReview => ({
    ...answer(1, hash), current: { id: 't-release', name: 'Release', consumers: 0 }, push: { changes: [], targets: [] },
  });
  /** Holds every preview read open, so a test settles them in the order it wants. */
  const hold = () => {
    const reads: Array<{ resolve: (review: ProjectTemplateReview) => Promise<void>; reject: () => Promise<void> }> = [];
    vi.spyOn(m(), 'reviewProjectTemplate').mockImplementation(() => new Promise((resolve, reject) => {
      reads.push({
        resolve: (review) => act(async () => { resolve(ok(review)); }),
        reject: () => act(async () => { reject(new Error('read failed')); }),
      });
    }));
    return reads;
  };
  const open = async (name: string) => {
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name }));
  };
  const tick = () => fireEvent.click(screen.getByTestId('managed-project-template-approve'));
  const disabled = (testId: string) => (screen.getByTestId(testId) as HTMLButtonElement).disabled;

  it.each([
    ['Update', 'Review the change to Release', 'managed-project-template-continue', () => changed('h2')],
    ['Add', 'Review Reviewer', 'managed-project-template-add', () => answer(0, 'h1')],
  ])('%s is unavailable while the read is pending, and stays so when it fails', async (_name, button, testId, review) => {
    const reads = hold();
    await open(button);
    await reads[0].resolve(review());
    expect(disabled(testId)).toBe(false);
    tick();
    expect(disabled(testId)).toBe(true);
    await reads[1].reject();
    expect(screen.getByRole('alert').textContent).toBe('Something went wrong. Try again.');
    expect(disabled(testId)).toBe(true);
  });

  it('an older response can\'t make Update available', async () => {
    const reads = hold();
    await open('Review the change to Release');
    await reads[0].resolve(changed('h2'));
    tick();
    tick();
    expect(reads).toHaveLength(3);
    expect(disabled('managed-project-template-continue')).toBe(true);
    await reads[1].resolve(changed('h-ticked'));
    expect(disabled('managed-project-template-continue')).toBe(true);
    await reads[2].resolve(changed('h-unticked'));
    expect(disabled('managed-project-template-continue')).toBe(false);
  });

  it('a later read that works clears the alert, and Update sends its tick and hash', async () => {
    const update = vi.spyOn(m(), 'updateProjectTemplate').mockResolvedValue(ok({ failed: [] }));
    const reads = hold();
    await open('Review the change to Release');
    await reads[0].resolve(changed('h2'));
    tick();
    await reads[1].reject();
    expect(screen.getByRole('alert')).toBeTruthy();
    tick();
    await reads[2].resolve(changed('h3'));
    expect(screen.queryByRole('alert')).toBeNull();
    tick();
    await reads[3].resolve(changed('h4'));
    fireEvent.click(screen.getByTestId('managed-project-template-continue'));
    fireEvent.click(within(await screen.findByTestId('managed-template-push-dialog')).getByTestId('managed-template-save-only'));
    await waitFor(() => expect(update).toHaveBeenCalledWith('/repo', 't-release', 'h4', { approvePermissions: true, targets: [] }));
  });
});

describe('ProjectTemplatesSection when the inventory can\'t be read', () => {
  const failure = { ok: false, code: 'failed', message: 'Something went wrong.' } as never;
  /** Captures main's "something changed" listener, which is what starts a background refresh. */
  const listen = () => {
    let changed: () => void = () => {};
    vi.spyOn(m(), 'onChanged').mockImplementation((cb) => { changed = cb; return () => {}; });
    return () => act(async () => { changed(); });
  };
  const rows = () => screen.queryAllByTestId('managed-project-template-row');
  const openReview = async () => {
    vi.spyOn(m(), 'reviewProjectTemplate').mockResolvedValue(ok({
      item: inventory.items[0], projectName: 'Demo', description: 'Reviews PRs.', notes: [], suggestedName: 'Reviewer', settings: [], permissions: [], refs: [],
    } satisfies ProjectTemplateReview));
    fireEvent.click(await screen.findByRole('button', { name: 'Review Reviewer' }));
    fireEvent.change(await screen.findByTestId('managed-project-template-name'), { target: { value: 'My reviewer' } });
  };
  const typedName = () => (screen.getByTestId('managed-project-template-name') as HTMLInputElement).value;

  it.each([
    ['the call rejects', () => vi.spyOn(m(), 'projectTemplates').mockRejectedValue(new Error('no handler'))],
    ['main answers with an error', () => vi.spyOn(m(), 'projectTemplates').mockResolvedValue(failure)],
  ])('a first load where %s says so and offers Retry', async (_name, fail) => {
    fail();
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toBe('Couldn\'t load project templates');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(rows()).toHaveLength(0);
  });

  it('Retry after a failed first load shows the templates', async () => {
    vi.spyOn(m(), 'projectTemplates').mockResolvedValueOnce(failure).mockResolvedValue(ok([inventory]));
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed refresh keeps the rows and says so, and Retry recovers', async () => {
    const refresh = listen();
    const read = vi.spyOn(m(), 'projectTemplates').mockResolvedValue(ok([inventory]));
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    await screen.findAllByTestId('managed-project-template-row');
    read.mockRejectedValue(new Error('read failed'));
    await refresh();
    expect(screen.getByRole('alert').textContent).toBe('Couldn\'t refresh');
    expect(rows()).toHaveLength(3);
    read.mockResolvedValue(ok([{ ...inventory, items: inventory.items.slice(0, 1) }]));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an open review stays through a failed refresh', async () => {
    const refresh = listen();
    const read = vi.spyOn(m(), 'projectTemplates').mockResolvedValue(ok([inventory]));
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    await openReview();
    read.mockResolvedValue(failure);
    await refresh();
    expect(screen.getByRole('alert').textContent).toBe('Couldn\'t refresh');
    expect(screen.getByTestId('managed-project-template-dialog')).toBeTruthy();
    expect(typedName()).toBe('My reviewer');
  });

  // Main leaves a project it can't read out of an otherwise good answer.
  it('a skipped project drops only its own rows, with no notice', async () => {
    const refresh = listen();
    const other = { ...inventory, projectPath: '/other', projectId: 'proj-2', projectName: 'Other', items: inventory.items.slice(0, 1), gone: [] };
    const read = vi.spyOn(m(), 'projectTemplates').mockResolvedValue(ok([inventory, other]));
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    read.mockResolvedValue(ok([other]));
    await refresh();
    expect(screen.getAllByTestId('managed-project-templates').map((p) => p.getAttribute('data-project'))).toEqual(['Other']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an open review stays when a refresh skips the only project', async () => {
    const refresh = listen();
    const read = vi.spyOn(m(), 'projectTemplates').mockResolvedValue(ok([inventory]));
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    await openReview();
    read.mockResolvedValue(ok([]));
    await refresh();
    expect(rows()).toHaveLength(0);
    expect(screen.getByTestId('managed-project-template-dialog')).toBeTruthy();
    expect(typedName()).toBe('My reviewer');
  });

  it('a read that fails after a newer one worked shows nothing', async () => {
    const refresh = listen();
    let failOlder: (err: Error) => void = () => {};
    const read = vi.spyOn(m(), 'projectTemplates').mockResolvedValue(ok([inventory]));
    render(<ProjectTemplatesSection onNotice={vi.fn()} />);
    await screen.findAllByTestId('managed-project-template-row');
    read.mockImplementationOnce(() => new Promise((_resolve, reject) => { failOlder = reject; }));
    await refresh();
    await refresh();
    await act(async () => { failOlder(new Error('late')); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(rows()).toHaveLength(3);
  });

  describe('with two reads out at once', () => {
    const fewer = { ...inventory, items: inventory.items.slice(0, 1) };
    /** Holds every read open, so a test settles them in the order it wants. */
    const hold = () => {
      const reads: Array<{ resolve: (answer: never) => void; reject: (err: Error) => void }> = [];
      vi.spyOn(m(), 'projectTemplates').mockImplementation(() => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }));
      return reads;
    };
    const settle = (fn: () => void) => act(async () => { fn(); });

    it('a first load the newer read overtakes still shows when that one fails', async () => {
      const refresh = listen();
      const reads = hold();
      render(<ProjectTemplatesSection onNotice={vi.fn()} />);
      await refresh();
      await settle(() => reads[0].resolve(ok([inventory])));
      expect(rows()).toHaveLength(3);
      expect(screen.queryByRole('alert')).toBeNull();
      await settle(() => reads[1].reject(new Error('read failed')));
      expect(rows()).toHaveLength(3);
      expect(screen.getByRole('alert').textContent).toBe('Couldn\'t refresh');
    });

    it('an older refresh that works replaces the rows when the newer one fails', async () => {
      const refresh = listen();
      const reads = hold();
      render(<ProjectTemplatesSection onNotice={vi.fn()} />);
      await settle(() => reads[0].resolve(ok([inventory])));
      await refresh();
      await refresh();
      await settle(() => reads[1].resolve(ok([fewer])));
      await settle(() => reads[2].reject(new Error('read failed')));
      expect(rows()).toHaveLength(1);
      expect(screen.getByRole('alert').textContent).toBe('Couldn\'t refresh');
    });

    it('an older read that works late doesn\'t clear the newer failure', async () => {
      const refresh = listen();
      const reads = hold();
      render(<ProjectTemplatesSection onNotice={vi.fn()} />);
      await refresh();
      await settle(() => reads[1].reject(new Error('read failed')));
      await settle(() => reads[0].resolve(ok([inventory])));
      expect(rows()).toHaveLength(3);
      expect(screen.getByRole('alert').textContent).toBe('Couldn\'t refresh');
    });

    it('an older read that works late doesn\'t replace newer rows', async () => {
      const refresh = listen();
      const reads = hold();
      render(<ProjectTemplatesSection onNotice={vi.fn()} />);
      await refresh();
      await settle(() => reads[1].resolve(ok([fewer])));
      await settle(() => reads[0].resolve(ok([inventory])));
      expect(rows()).toHaveLength(1);
    });
  });
});
