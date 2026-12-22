import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ManagedPartAction, ManagedPartTarget } from '../../../shared/remote-managed-parts';
import { ManagedMcpField } from './RemoteManagedMcpParts';
import { ManagedPartField } from './RemoteManagedParts';
import { ManagedSkillField } from './RemoteManagedSkillParts';

vi.mock('../../components/SettingsMonacoEditor', () => ({ SettingsMonacoEditor: ({ value, onChange, readOnly }: { value: string; onChange(value: string): void; readOnly: boolean }) =>
  <textarea aria-label="Text content" value={value} readOnly={readOnly} onChange={event => onChange(event.target.value)} /> }));

// Blocks, skills and MCP servers in another computer's library are edited under the same promises. Each is checked on all three.
interface Kind { noun: string; short: string; Field: ComponentType<any>; prefix: string; describe: string; content: unknown; summary: Record<string, unknown> }
const kinds: Kind[] = [
  { noun: 'block', short: 'block', Field: ManagedPartField, prefix: 'managed_parts', describe: 'Block description', content: 'Block text\n', summary: {} },
  { noun: 'skill', short: 'skill', Field: ManagedSkillField, prefix: 'managed_skills', describe: 'Skill description', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'Text' }] },
    summary: { skillName: 'skill', files: 1, bytes: 4, payloadHash: 'd'.repeat(64) } },
  { noun: 'MCP server', short: 'MCP', Field: ManagedMcpField, prefix: 'managed_mcps', describe: 'MCP description', content: { serverKey: 'key', transport: 'stdio', command: 'node', args: [], envVars: [] },
    summary: { serverKey: 'key', transport: 'stdio', payloadHash: 'd'.repeat(64) } },
];
const target: ManagedPartTarget = { projectId: 'project', agentId: 'agent', partId: 'original' };
const operation = 'a'.repeat(36);
const defer = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };

function open(kind: Kind) {
  const part = (over: Record<string, unknown> = {}) => ({ name: 'Part', description: 'Before', content: kind.content, id: 'original', revision: 1, builtin: false, ...over });
  const file = (over: Record<string, unknown> = {}, view: Record<string, unknown> = {}) => ({ version: 1, target: { ...target, partId: over.id ?? 'original' }, revision: 'e'.repeat(64), part: part(over), selected: true, consumers: [], templates: [], readProof: 'b'.repeat(64), ...view });
  const receipt = (over: Record<string, unknown> = {}, result: Record<string, unknown> = {}) => ({ operation, subject: target, state: 'settled', applied: true,
    result: { partId: 'original', complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested', ...result }, ...over });
  const api = {
    read: vi.fn(async (_host: string, _target: ManagedPartTarget): Promise<unknown> => file()),
    review: vi.fn(async (_host: string, change: { action: ManagedPartAction; draft?: { name: string; description: string; content: unknown } }): Promise<unknown> => {
      const draft = change.draft ?? { name: 'Part', description: 'Before', content: kind.content }, writes = change.action === 'update' || change.action === 'create';
      return { operation, admission: 'c'.repeat(64), summary: { action: change.action, shared: change.action === 'update',
        ...(kind.noun === 'block' ? { draft } : { name: draft.name, description: draft.description, ...kind.summary, ...(writes && { stageDigest: 'e'.repeat(64) }) }) } };
    }),
    submit: vi.fn(async (..._args: unknown[]): Promise<unknown> => receipt()), status: vi.fn(async (..._args: unknown[]): Promise<unknown> => receipt()),
  };
  const props = { host: 'first-host', target, generation: 'first', connected: true, disabled: false, current: () => true, onDirty: vi.fn(), onBusy: vi.fn(), onSaved: vi.fn(), api };
  return { api, props, file, receipt };
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const change = async (kind: Kind, text = 'After') => { const box = await screen.findByLabelText(kind.describe); await waitFor(() => expect(box).toBeEnabled()); fireEvent.change(box, { target: { value: text } }); };
const save = (kind: Kind) => fireEvent.click(button(`Save ${kind.noun}`));

describe.each(kinds)('editing a library $noun on another computer', kind => {
  const { Field, noun, short } = kind;

  it('reports a change as saved once, after the host shows it', async () => {
    const c = open(kind), wait = defer<unknown>(); c.api.submit.mockReturnValue(wait.promise);
    render(<Field {...c.props} />); await change(kind); save(kind); save(kind); await waitFor(() => expect(c.api.submit).toHaveBeenCalledOnce()); expect(button(`Save ${noun}`)).toBeDisabled();
    c.api.read.mockResolvedValue(c.file({ description: 'After' })); await act(async () => { wait.resolve(c.receipt()); });
    await waitFor(() => expect(c.props.onSaved).toHaveBeenCalledExactlyOnceWith('update', 'original')); expect(c.api.review).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent(`The host applied the ${noun} change.`); expect(button(`Save ${noun}`)).toBeDisabled(); expect(await screen.findByLabelText(kind.describe)).toBeEnabled();
  });

  it('does not report a change the host does not show', async () => {
    const c = open(kind); render(<Field {...c.props} />); await change(kind); save(kind);
    expect(await screen.findByRole('alert')).toHaveTextContent(`The host applied the original action, but the current ${noun} differs. Read the host state before choosing another change.`);
    expect(c.props.onSaved).not.toHaveBeenCalled(); expect(screen.getByLabelText(kind.describe)).toHaveValue('After'); expect(button(`Save ${noun}`)).toBeDisabled();
    fireEvent.click(button(`Discard draft and read host ${noun}`)); await waitFor(() => expect(screen.getByLabelText(kind.describe)).toHaveValue('Before')); expect(screen.getByLabelText(kind.describe)).toBeEnabled();
  });

  it.each([['the part it was copied from', { partId: 'original' }, {}], ['a copy of something else', { partId: 'copy' }, { id: 'copy', forkedFrom: 'other' }]])('does not accept %s as the copy', async (_name, result, copy) => {
    const c = open(kind); c.api.submit.mockResolvedValue(c.receipt({}, result)); render(<Field {...c.props} />); await screen.findByLabelText(kind.describe);
    c.api.read.mockResolvedValue(c.file(copy)); fireEvent.click(button('Make an agent copy'));
    expect(await screen.findByRole('alert')).toHaveTextContent(result.partId === 'original' ? `The ${short} outcome or readback is unconfirmed. Read the host state before choosing again.` : `but the current ${noun} differs`);
    expect(c.props.onSaved).not.toHaveBeenCalled();
  });

  it('opens a copy it can recognise, and one the host only recorded', async () => {
    const c = open(kind); c.api.submit.mockResolvedValue(c.receipt({}, { partId: 'copy' })); const view = render(<Field {...c.props} />); await screen.findByLabelText(kind.describe);
    c.api.read.mockResolvedValue(c.file({ id: 'copy', forkedFrom: 'original' })); fireEvent.click(button('Make an agent copy')); await waitFor(() => expect(c.props.onSaved).toHaveBeenCalledExactlyOnceWith('fork', 'copy')); view.unmount();
    const d = open(kind); d.api.submit.mockResolvedValue(d.receipt({}, { partId: 'copy', complete: false, metadata: 'unknown' })); render(<Field {...d.props} />); await screen.findByLabelText(kind.describe);
    fireEvent.click(button('Make an agent copy')); expect(await screen.findByRole('status')).toHaveTextContent('Some library, metadata or selection stages remain unconfirmed. This action will not be sent again.');
    expect(screen.getByText(/Recorded library part: copy\./)).toBeInTheDocument(); expect(d.props.onSaved).not.toHaveBeenCalled(); expect(button(new RegExp(`Read host ${short} again`))).toBeDisabled();
    fireEvent.click(button(`Open recorded library ${short}`)); expect(d.props.onSaved).toHaveBeenCalledExactlyOnceWith('fork', 'copy'); expect(d.api.submit).toHaveBeenCalledOnce();
  });

  it('goes back to the shared part, and says so only when the host shows it is no longer in use', async () => {
    const start = async () => { const c = open(kind); c.api.read.mockResolvedValue(c.file({ forkedFrom: 'root' })); const view = render(<Field {...c.props} />); await screen.findByLabelText(kind.describe); return { c, view, back: () => fireEvent.click(button(`Back to shared ${short}`)) }; };
    const done = await start(); done.c.api.read.mockResolvedValue(done.c.file({ forkedFrom: 'root' }, { selected: false })); done.back();
    await waitFor(() => expect(done.c.props.onSaved).toHaveBeenCalledExactlyOnceWith('back_to_shared', 'original')); expect(done.c.api.submit).toHaveBeenCalledOnce();
    expect(done.c.api.review).toHaveBeenCalledExactlyOnceWith('first-host', { target, revision: 'e'.repeat(64), readProof: 'b'.repeat(64), action: 'back_to_shared' }); done.view.unmount();
    const still = await start(); still.back(); expect(await screen.findByRole('alert')).toHaveTextContent(`but the current ${noun} differs`); expect(still.c.props.onSaved).not.toHaveBeenCalled(); still.view.unmount();
    const other = await start(); other.c.api.submit.mockResolvedValue(other.c.receipt({}, { partId: 'root' })); other.back();
    expect(await screen.findByRole('alert')).toHaveTextContent(`The ${short} outcome or readback is unconfirmed.`); expect(other.c.props.onSaved).not.toHaveBeenCalled();
  });

  it('lets a name that is taken be changed at once, but asks for a new read after any other refusal', async () => {
    const c = open(kind); c.api.review.mockRejectedValueOnce(new Error(`PRIVATE ${kind.prefix}_name_taken`)).mockRejectedValueOnce(new Error(`PRIVATE ${kind.prefix}_stale`));
    render(<Field {...c.props} />); await change(kind); save(kind);
    expect(await screen.findByRole('alert')).toHaveTextContent(`The host already has this ${noun} name. Choose another name. Your draft is still here.`); await waitFor(() => expect(button(`Save ${noun}`)).toBeEnabled());
    save(kind); await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(`The host did not accept the ${noun} change because it changed on the host after you read it.`));
    expect(button(`Save ${noun}`)).toBeDisabled(); expect(screen.getByLabelText(kind.describe)).toHaveValue('After'); expect(c.api.submit).not.toHaveBeenCalled(); expect(document.body).not.toHaveTextContent('PRIVATE');
  });

  it('refuses a review of anything but what was typed', async () => {
    const c = open(kind); render(<Field {...c.props} />); await change(kind); const review = c.api.review.getMockImplementation()!;
    c.api.review.mockImplementation(async (host, asked) => review(host, { ...asked, draft: { ...asked.draft!, description: 'Something else' } })); save(kind);
    expect(await screen.findByRole('alert')).toHaveTextContent(`The host did not accept the ${noun} change`); expect(c.api.submit).not.toHaveBeenCalled();
  });

  it('asks only for the original outcome after an unknown one, and then reports it once', async () => {
    const c = open(kind); c.api.submit.mockResolvedValue(c.receipt({ applied: null, result: undefined })); render(<Field {...c.props} />); await change(kind); save(kind);
    expect(await screen.findByRole('status')).toHaveTextContent(`The host could not confirm the ${noun} change.`); expect(c.props.onBusy).toHaveBeenLastCalledWith(true); expect(button(new RegExp(`read host ${noun}`))).toBeDisabled();
    c.api.status.mockRejectedValueOnce(new Error('PRIVATE')); fireEvent.click(button(`Check original ${short} outcome`));
    expect(await screen.findByRole('alert')).toHaveTextContent(`The original ${short} outcome is unavailable. Nothing was sent again.`);
    c.api.read.mockResolvedValue(c.file({ description: 'After' })); fireEvent.click(button(`Check original ${short} outcome`)); await waitFor(() => expect(c.props.onSaved).toHaveBeenCalledExactlyOnceWith('update', 'original'));
    expect(c.api.submit).toHaveBeenCalledOnce(); expect(c.props.onBusy).toHaveBeenLastCalledWith(false);
  });

  it('says nothing about a change that ends after another part or person was selected', async () => {
    const c = open(kind), wait = defer<unknown>(); c.api.submit.mockReturnValue(wait.promise); const view = render(<Field {...c.props} />); await change(kind); save(kind); await waitFor(() => expect(c.api.submit).toHaveBeenCalledOnce());
    const other = { ...target, partId: 'other' }; c.api.read.mockResolvedValue(c.file({ id: 'other' })); view.rerender(<Field {...c.props} target={other} generation="second" />);
    await waitFor(() => expect(screen.getByLabelText(kind.describe)).toHaveValue('Before')); await act(async () => { wait.resolve(c.receipt()); });
    expect(c.props.onSaved).not.toHaveBeenCalled(); expect(screen.queryByRole('status')).not.toBeInTheDocument(); expect(screen.queryByRole('button', { name: /Check original/ })).not.toBeInTheDocument(); expect(c.api.read).toHaveBeenCalledTimes(2);
  });

  it('shows no editor for a file that is not the selected part', async () => {
    const c = open(kind); c.api.read.mockResolvedValue(c.file({ id: 'other' })); render(<Field {...c.props} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(`The complete ${noun} could not be read from the host. No local ${noun} was substituted.`); expect(screen.queryByLabelText(kind.describe)).not.toBeInTheDocument();
  });
});
