import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostOperationAdmission } from '../../../shared/remote-host-operation';
import type { ManagedPartAction, ManagedPartTarget } from '../../../shared/remote-managed-parts';
import {
  RemotePartActions,
  RemotePartField,
  RemotePartIntro,
  usePartDraft,
  type RemotePartDraft,
  type RemotePartDraftProps,
  type RemotePartFieldProps,
  type RemotePartKind,
  type RemotePartPort,
  type RemotePartReceipt,
  type RemotePartView,
} from './RemoteManagedPartEditor';
import { ManagedMcpField } from './RemoteManagedMcpParts';
import { ManagedPartField } from './RemoteManagedParts';
import { ManagedSkillField } from './RemoteManagedSkillParts';

vi.mock('../../components/SettingsMonacoEditor', () => ({
  SettingsMonacoEditor: ({ value, onChange, readOnly }: { value: string; onChange(value: string): void; readOnly: boolean }) => (
    <textarea aria-label="Text content" value={value} readOnly={readOnly} onChange={event => onChange(event.target.value)} />
  ),
}));

afterEach(cleanup);

// Blocks, skills and MCP servers in another computer's library are edited under the same promises. Each is checked on all three.
interface Kind {
  noun: string;
  short: string;
  renderField: (props: RemotePartFieldProps<unknown>) => ReactElement;
  prefix: string;
  describe: string;
  content: unknown;
  summary: Record<string, unknown>;
}
const kinds: Kind[] = [
  {
    noun: 'block', short: 'block', prefix: 'managed_parts', describe: 'Block description', content: 'Block text\n', summary: {},
    renderField: props => <ManagedPartField {...props} api={props.api as never} />,
  },
  {
    noun: 'skill', short: 'skill', prefix: 'managed_skills', describe: 'Skill description',
    content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'Text' }] },
    summary: { skillName: 'skill', files: 1, bytes: 4, payloadHash: 'd'.repeat(64) },
    renderField: props => <ManagedSkillField {...props} api={props.api as never} />,
  },
  {
    noun: 'MCP server', short: 'MCP', prefix: 'managed_mcps', describe: 'MCP description',
    content: { serverKey: 'key', transport: 'stdio', command: 'node', args: [], envVars: [] },
    summary: { serverKey: 'key', transport: 'stdio', payloadHash: 'd'.repeat(64) },
    renderField: props => <ManagedMcpField {...props} api={props.api as never} />,
  },
];
const target: ManagedPartTarget = { projectId: 'project', agentId: 'agent', partId: 'original' };
const operation = 'a'.repeat(36);
const defer = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };

function open(kind: Kind) {
  const part = (over: Record<string, unknown> = {}) => ({ name: 'Part', description: 'Before', content: kind.content, id: 'original', revision: 1, builtin: false, ...over });
  const file = (over: Record<string, unknown> = {}, view: Record<string, unknown> = {}) => ({
    version: 1, target: { ...target, partId: over.id ?? 'original' }, revision: 'e'.repeat(64), part: part(over), selected: true, consumers: [], templates: [], readProof: 'b'.repeat(64), ...view,
  });
  const receipt = (over: Record<string, unknown> = {}, result: Record<string, unknown> = {}) => ({
    operation, subject: target, state: 'settled', applied: true,
    result: { partId: 'original', complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested', ...result }, ...over,
  });
  const api = {
    read: vi.fn(async (_host: string, _target: ManagedPartTarget): Promise<unknown> => file()),
    review: vi.fn(async (_host: string, change: { action: ManagedPartAction; draft?: { name: string; description: string; content: unknown } }): Promise<unknown> => {
      const draft = change.draft ?? { name: 'Part', description: 'Before', content: kind.content }, writes = change.action === 'update' || change.action === 'create';
      return {
        operation, admission: 'c'.repeat(64), summary: {
          action: change.action, shared: change.action === 'update',
          ...(kind.noun === 'block' ? { draft } : { name: draft.name, description: draft.description, ...kind.summary, ...(writes && { stageDigest: 'e'.repeat(64) }) }),
        },
      };
    }),
    submit: vi.fn(async (..._args: unknown[]): Promise<unknown> => receipt()),
    status: vi.fn(async (..._args: unknown[]): Promise<unknown> => receipt()),
  };
  const props = { host: 'first-host', target, generation: 'first', connected: true, disabled: false, current: () => true, onDirty: vi.fn(), onBusy: vi.fn(), onSaved: vi.fn(), api };
  return { api, props, file, receipt };
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const change = async (kind: Kind, text = 'After') => { const box = await screen.findByLabelText(kind.describe); await waitFor(() => expect(box).toBeEnabled()); fireEvent.change(box, { target: { value: text } }); };
const save = (kind: Kind) => fireEvent.click(button(`Save ${kind.noun}`));

describe.each(kinds)('editing a library $noun on another computer', kind => {
  const { renderField, noun, short } = kind;

  it('reports a change as saved once, after the host shows it', async () => {
    const c = open(kind), wait = defer<unknown>(); c.api.submit.mockReturnValue(wait.promise);
    render(renderField(c.props)); await change(kind); save(kind); save(kind); await waitFor(() => expect(c.api.submit).toHaveBeenCalledOnce()); expect(button(`Save ${noun}`)).toBeDisabled();
    c.api.read.mockResolvedValue(c.file({ description: 'After' })); await act(async () => { wait.resolve(c.receipt()); });
    await waitFor(() => expect(c.props.onSaved).toHaveBeenCalledExactlyOnceWith('update', 'original')); expect(c.api.review).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent(`The host applied the ${noun} change.`); expect(button(`Save ${noun}`)).toBeDisabled(); expect(await screen.findByLabelText(kind.describe)).toBeEnabled();
  });

  it('does not report a change the host does not show', async () => {
    const c = open(kind); render(renderField(c.props)); await change(kind); save(kind);
    expect(await screen.findByRole('alert')).toHaveTextContent(`The host applied the original action, but the current ${noun} differs. Read the host state before choosing another change.`);
    expect(c.props.onSaved).not.toHaveBeenCalled(); expect(screen.getByLabelText(kind.describe)).toHaveValue('After'); expect(button(`Save ${noun}`)).toBeDisabled();
    fireEvent.click(button(`Discard draft and read host ${noun}`)); await waitFor(() => expect(screen.getByLabelText(kind.describe)).toHaveValue('Before')); expect(screen.getByLabelText(kind.describe)).toBeEnabled();
  });

  it.each([['the part it was copied from', { partId: 'original' }, {}], ['a copy of something else', { partId: 'copy' }, { id: 'copy', forkedFrom: 'other' }]])('does not accept %s as the copy', async (_name, result, copy) => {
    const c = open(kind); c.api.submit.mockResolvedValue(c.receipt({}, result)); render(renderField(c.props)); await screen.findByLabelText(kind.describe);
    c.api.read.mockResolvedValue(c.file(copy)); fireEvent.click(button('Make an agent copy'));
    expect(await screen.findByRole('alert')).toHaveTextContent(result.partId === 'original' ? `The ${short} outcome or readback is unconfirmed. Read the host state before choosing again.` : `but the current ${noun} differs`);
    expect(c.props.onSaved).not.toHaveBeenCalled();
  });

  it('opens a copy it can recognise, and one the host only recorded', async () => {
    const c = open(kind); c.api.submit.mockResolvedValue(c.receipt({}, { partId: 'copy' })); const view = render(renderField(c.props)); await screen.findByLabelText(kind.describe);
    c.api.read.mockResolvedValue(c.file({ id: 'copy', forkedFrom: 'original' })); fireEvent.click(button('Make an agent copy')); await waitFor(() => expect(c.props.onSaved).toHaveBeenCalledExactlyOnceWith('fork', 'copy')); view.unmount();
    const d = open(kind); d.api.submit.mockResolvedValue(d.receipt({}, { partId: 'copy', complete: false, metadata: 'unknown' })); render(renderField(d.props)); await screen.findByLabelText(kind.describe);
    fireEvent.click(button('Make an agent copy')); expect(await screen.findByRole('status')).toHaveTextContent('Some library, metadata or selection stages remain unconfirmed. This action will not be sent again.');
    expect(screen.getByText(/Recorded library part: copy\./)).toBeInTheDocument(); expect(d.props.onSaved).not.toHaveBeenCalled(); expect(button(new RegExp(`Read host ${short} again`))).toBeDisabled();
    fireEvent.click(button(`Open recorded library ${short}`)); expect(d.props.onSaved).toHaveBeenCalledExactlyOnceWith('fork', 'copy'); expect(d.api.submit).toHaveBeenCalledOnce();
  });

  it('goes back to the shared part, and says so only when the host shows it is no longer in use', async () => {
    const start = async () => { const c = open(kind); c.api.read.mockResolvedValue(c.file({ forkedFrom: 'root' })); const view = render(renderField(c.props)); await screen.findByLabelText(kind.describe); return { c, view, back: () => fireEvent.click(button(`Back to shared ${short}`)) }; };
    const done = await start(); done.c.api.read.mockResolvedValue(done.c.file({ forkedFrom: 'root' }, { selected: false })); done.back();
    await waitFor(() => expect(done.c.props.onSaved).toHaveBeenCalledExactlyOnceWith('back_to_shared', 'original')); expect(done.c.api.submit).toHaveBeenCalledOnce();
    expect(done.c.api.review).toHaveBeenCalledExactlyOnceWith('first-host', { target, revision: 'e'.repeat(64), readProof: 'b'.repeat(64), action: 'back_to_shared' }); done.view.unmount();
    const still = await start(); still.back(); expect(await screen.findByRole('alert')).toHaveTextContent(`but the current ${noun} differs`); expect(still.c.props.onSaved).not.toHaveBeenCalled(); still.view.unmount();
    const other = await start(); other.c.api.submit.mockResolvedValue(other.c.receipt({}, { partId: 'root' })); other.back();
    expect(await screen.findByRole('alert')).toHaveTextContent(`The ${short} outcome or readback is unconfirmed.`); expect(other.c.props.onSaved).not.toHaveBeenCalled();
  });

  it('lets a name that is taken be changed at once, but asks for a new read after any other refusal', async () => {
    const c = open(kind); c.api.review.mockRejectedValueOnce(new Error(`PRIVATE ${kind.prefix}_name_taken`)).mockRejectedValueOnce(new Error(`PRIVATE ${kind.prefix}_stale`));
    render(renderField(c.props)); await change(kind); save(kind);
    expect(await screen.findByRole('alert')).toHaveTextContent(`The host already has this ${noun} name. Choose another name. Your draft is still here.`); await waitFor(() => expect(button(`Save ${noun}`)).toBeEnabled());
    save(kind); await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(`The host did not accept the ${noun} change because it changed on the host after you read it.`));
    expect(button(`Save ${noun}`)).toBeDisabled(); expect(screen.getByLabelText(kind.describe)).toHaveValue('After'); expect(c.api.submit).not.toHaveBeenCalled(); expect(document.body).not.toHaveTextContent('PRIVATE');
  });

  it('refuses a review of anything but what was typed', async () => {
    const c = open(kind); render(renderField(c.props)); await change(kind); const review = c.api.review.getMockImplementation()!;
    c.api.review.mockImplementation(async (host, asked) => review(host, { ...asked, draft: { ...asked.draft!, description: 'Something else' } })); save(kind);
    expect(await screen.findByRole('alert')).toHaveTextContent(`The host did not accept the ${noun} change`); expect(c.api.submit).not.toHaveBeenCalled();
  });

  it('asks only for the original outcome after an unknown one, and then reports it once', async () => {
    const c = open(kind); c.api.submit.mockResolvedValue(c.receipt({ applied: null, result: undefined })); render(renderField(c.props)); await change(kind); save(kind);
    expect(await screen.findByRole('status')).toHaveTextContent(`The host could not confirm the ${noun} change.`); expect(c.props.onBusy).toHaveBeenLastCalledWith(true); expect(button(new RegExp(`read host ${noun}`))).toBeDisabled();
    c.api.status.mockRejectedValueOnce(new Error('PRIVATE')); fireEvent.click(button(`Check original ${short} outcome`));
    expect(await screen.findByRole('alert')).toHaveTextContent(`The original ${short} outcome is unavailable. Nothing was sent again.`);
    c.api.read.mockResolvedValue(c.file({ description: 'After' })); fireEvent.click(button(`Check original ${short} outcome`)); await waitFor(() => expect(c.props.onSaved).toHaveBeenCalledExactlyOnceWith('update', 'original'));
    expect(c.api.submit).toHaveBeenCalledOnce(); expect(c.props.onBusy).toHaveBeenLastCalledWith(false);
  });

  it('says nothing about a change that ends after another part or person was selected', async () => {
    const c = open(kind), wait = defer<unknown>(); c.api.submit.mockReturnValue(wait.promise); const view = render(renderField(c.props)); await change(kind); save(kind); await waitFor(() => expect(c.api.submit).toHaveBeenCalledOnce());
    const other = { ...target, partId: 'other' }; c.api.read.mockResolvedValue(c.file({ id: 'other' })); view.rerender(renderField({ ...c.props, target: other, generation: 'second' }));
    await waitFor(() => expect(screen.getByLabelText(kind.describe)).toHaveValue('Before')); await act(async () => { wait.resolve(c.receipt()); });
    expect(c.props.onSaved).not.toHaveBeenCalled(); expect(screen.queryByRole('status')).not.toBeInTheDocument(); expect(screen.queryByRole('button', { name: /Check original/ })).not.toBeInTheDocument(); expect(c.api.read).toHaveBeenCalledTimes(2);
  });

  it('shows no editor for a file that is not the selected part', async () => {
    const c = open(kind); c.api.read.mockResolvedValue(c.file({ id: 'other' })); render(renderField(c.props));
    expect(await screen.findByRole('alert')).toHaveTextContent(`The complete ${noun} could not be read from the host. No local ${noun} was substituted.`); expect(screen.queryByLabelText(kind.describe)).not.toBeInTheDocument();
  });
});

interface TestDraft extends RemotePartDraft {
  content: string;
}

type TestView = RemotePartView<TestDraft> & { readProof: string };
type TestAdmission = HostOperationAdmission<{ action: ManagedPartAction; draft: TestDraft }>;

function makePartView(overrides: Partial<RemotePartView<TestDraft>> = {}): RemotePartView<TestDraft> {
  return {
    revision: 'a'.repeat(64),
    part: { id: 'p1', name: 'Standards', description: 'Team rules', content: 'Body', builtin: false },
    selected: true,
    consumers: [],
    templates: [],
    ...overrides,
  };
}

function makeDraftHandle(overrides: Partial<{
  dirty: boolean;
  disabled: boolean;
  readonly: boolean;
  token: symbol;
  owned: () => boolean;
  discard: () => void;
}> = {}) {
  return {
    dirty: false,
    disabled: false,
    readonly: false,
    token: Symbol('draft'),
    owned: () => true,
    discard: vi.fn(),
    ...overrides,
  };
}

describe('RemotePartIntro', () => {
  it('shows shared vs built-in captions and omits usage line for a new part', () => {
    const { rerender } = render(<RemotePartIntro source={makePartView({ selected: true })} noun="block" />);
    expect(screen.getByText(/A shared library block/)).toBeInTheDocument();
    expect(screen.getByText('This agent uses this block.')).toBeInTheDocument();

    rerender(<RemotePartIntro source={makePartView({ selected: false, part: { id: 'p1', name: 'Core', description: '', content: '', builtin: true } })} noun="skill" />);
    expect(screen.getByText('Built-in skill. Make an agent copy to edit it.')).toBeInTheDocument();
    expect(screen.getByText('This skill is in the library; this agent does not currently use it.')).toBeInTheDocument();

    rerender(<RemotePartIntro source={makePartView({ part: null, selected: false })} noun="block" />);
    expect(screen.getByText(/A shared library block/)).toBeInTheDocument();
    expect(screen.queryByText(/This agent uses|in the library/)).not.toBeInTheDocument();
  });
});

describe('RemotePartActions', () => {
  const sampleValue: TestDraft = { name: 'Standards', description: 'Updated', content: 'New body' };

  it('supports create mode, dirty/valid gating, and discard callback', () => {
    const onAction = vi.fn();
    const draft = makeDraftHandle({ dirty: true });
    const { rerender } = render(
      <RemotePartActions
        source={makePartView({ part: null, selected: false })}
        noun="block"
        short="block"
        impactId="test-impact"
        draft={draft}
        valid={false}
        value={sampleValue}
        onAction={onAction}
      />,
    );

    expect(button('Create block')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Make an agent copy' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Back to shared/ })).not.toBeInTheDocument();

    fireEvent.click(button('Discard block draft'));
    expect(draft.discard).toHaveBeenCalledTimes(1);

    rerender(
      <RemotePartActions
        source={makePartView({ part: null, selected: false })}
        noun="block"
        short="block"
        impactId="test-impact"
        draft={draft}
        valid
        value={sampleValue}
        onAction={onAction}
      />,
    );
    fireEvent.click(button('Create block'));
    expect(onAction).toHaveBeenCalledExactlyOnceWith('create', sampleValue);
  });

  it('opens a confirmation modal before saving a part shared by multiple consumers or templates and closes on token change', () => {
    const onAction = vi.fn();
    const token1 = Symbol('t1');
    const token2 = Symbol('t2');
    const sharedSource = makePartView({
      consumers: [
        { name: 'ada', project: 'Core', running: true },
        { name: 'scout', project: 'Docs', running: false },
      ],
      templates: ['Release lead'],
    });

    const { rerender } = render(
      <RemotePartActions
        source={sharedSource}
        noun="block"
        short="block"
        impactId="shared-impact"
        draft={makeDraftHandle({ dirty: true, token: token1 })}
        valid
        value={sampleValue}
        onAction={onAction}
      />,
    );

    fireEvent.click(button('Save block'));
    const dialog = screen.getByTestId('shared-impact');
    expect(dialog).toHaveTextContent('Save Standards for 2 agents and 1 template?');
    expect(dialog).toHaveTextContent('ada · Core · Running');
    expect(dialog).toHaveTextContent('scout · Docs · Sleeping');
    expect(dialog).toHaveTextContent('Release lead');
    expect(onAction).not.toHaveBeenCalled();

    // Cancel closes without saving
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('shared-impact')).not.toBeInTheDocument();
    expect(onAction).not.toHaveBeenCalled();

    // Reopen, then changing draft.token closes the modal automatically
    fireEvent.click(button('Save block'));
    expect(screen.getByTestId('shared-impact')).toBeInTheDocument();
    rerender(
      <RemotePartActions
        source={sharedSource}
        noun="block"
        short="block"
        impactId="shared-impact"
        draft={makeDraftHandle({ dirty: true, token: token2 })}
        valid
        value={sampleValue}
        onAction={onAction}
      />,
    );
    expect(screen.queryByTestId('shared-impact')).not.toBeInTheDocument();

    // Confirming invokes update
    fireEvent.click(button('Save block'));
    fireEvent.click(within(screen.getByTestId('shared-impact')).getByRole('button', { name: 'Save shared block' }));
    expect(onAction).toHaveBeenCalledExactlyOnceWith('update', sampleValue);
  });

  it('hides save for built-ins, respects copyable=false, gates fork/back_to_shared, and ignores unowned drafts', () => {
    const onAction = vi.fn();
    const { rerender } = render(
      <RemotePartActions
        source={makePartView({ part: { id: 'p1', name: 'Core', description: '', content: '', builtin: true, forkedFrom: 'root' } })}
        noun="MCP server"
        short="MCP"
        impactId="mcp-impact"
        copyable={false}
        draft={makeDraftHandle({ dirty: false })}
        valid
        value={sampleValue}
        onAction={onAction}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Save MCP server' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make an agent copy' })).not.toBeInTheDocument();
    fireEvent.click(button('Back to shared MCP'));
    expect(onAction).toHaveBeenCalledExactlyOnceWith('back_to_shared');

    // Unowned draft blocks actions even if clicked
    onAction.mockClear();
    rerender(
      <RemotePartActions
        source={makePartView({ part: { id: 'p1', name: 'Custom', description: '', content: '', builtin: false, forkedFrom: 'root' } })}
        noun="block"
        short="block"
        impactId="unowned-impact"
        draft={makeDraftHandle({ dirty: true, owned: () => false })}
        valid
        value={sampleValue}
        onAction={onAction}
      />,
    );
    fireEvent.click(button('Save block'));
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('usePartDraft', () => {
  function DraftHarness(props: RemotePartDraftProps<TestDraft, RemotePartView<TestDraft>>) {
    const initial: TestDraft = props.source.part
      ? { name: props.source.part.name, description: props.source.part.description, content: props.source.part.content }
      : { name: '', description: '', content: '' };
    const draft = usePartDraft(props, initial, JSON.stringify);
    return (
      <div>
        <span data-testid="dirty-flag">{String(draft.dirty)}</span>
        <span data-testid="readonly-flag">{String(draft.readonly)}</span>
        <input
          aria-label="Draft content"
          value={draft.entry.content}
          onChange={(e) => draft.edit({ ...draft.entry, content: e.target.value })}
        />
        <button type="button" onClick={draft.discard}>Discard</button>
      </div>
    );
  }

  it('tracks dirty edits, clears on discard or frame change, and blocks edits when readonly', () => {
    const onDirty = vi.fn();
    const source = makePartView();
    const { rerender } = render(
      <DraftHarness source={source} scopeId="scope-1" active busy={false} onDirty={onDirty} onAction={vi.fn()} />,
    );

    expect(screen.getByTestId('dirty-flag')).toHaveTextContent('false');
    expect(screen.getByTestId('readonly-flag')).toHaveTextContent('false');

    fireEvent.change(screen.getByLabelText('Draft content'), { target: { value: 'Edited' } });
    expect(screen.getByTestId('dirty-flag')).toHaveTextContent('true');
    expect(onDirty).toHaveBeenLastCalledWith(true);

    // Editing back to original value clears dirty
    fireEvent.change(screen.getByLabelText('Draft content'), { target: { value: 'Body' } });
    expect(screen.getByTestId('dirty-flag')).toHaveTextContent('false');
    expect(onDirty).toHaveBeenLastCalledWith(false);

    // Discard restores initial content
    fireEvent.change(screen.getByLabelText('Draft content'), { target: { value: 'Temp' } });
    fireEvent.click(button('Discard'));
    expect(screen.getByLabelText('Draft content')).toHaveValue('Body');
    expect(screen.getByTestId('dirty-flag')).toHaveTextContent('false');

    // Revision change immediately drops any in-progress draft
    fireEvent.change(screen.getByLabelText('Draft content'), { target: { value: 'Will drop' } });
    rerender(
      <DraftHarness
        source={makePartView({ revision: 'f'.repeat(64) })}
        scopeId="scope-1"
        active
        busy={false}
        onDirty={onDirty}
        onAction={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('Draft content')).toHaveValue('Body');
    expect(screen.getByTestId('dirty-flag')).toHaveTextContent('false');

    // Built-in or busy marks draft readonly and ignores edits
    rerender(
      <DraftHarness
        source={makePartView({ part: { id: 'p1', name: 'Core', description: '', content: 'Locked', builtin: true } })}
        scopeId="scope-2"
        active
        busy={false}
        onDirty={onDirty}
        onAction={vi.fn()}
      />,
    );
    expect(screen.getByTestId('readonly-flag')).toHaveTextContent('true');
    fireEvent.change(screen.getByLabelText('Draft content'), { target: { value: 'Attempt' } });
    expect(screen.getByLabelText('Draft content')).toHaveValue('Locked');
  });
});

describe('RemotePartField lifecycle and peer gating', () => {
  function CustomDraft(props: RemotePartDraftProps<TestDraft, TestView>) {
    const initial: TestDraft = props.source.part
      ? { name: props.source.part.name, description: props.source.part.description, content: props.source.part.content }
      : { name: '', description: '', content: '' };
    const draft = usePartDraft(props, initial, JSON.stringify);
    return (
      <div>
        <input
          aria-label="Custom body"
          value={draft.entry.content}
          disabled={draft.readonly}
          onChange={e => draft.edit({ ...draft.entry, content: e.target.value })}
        />
        <RemotePartActions
          source={props.source}
          noun="widget"
          short="widget"
          impactId="widget-impact"
          draft={draft}
          valid={draft.entry.content.length > 0}
          value={draft.entry}
          onAction={props.onAction}
        />
      </div>
    );
  }

  function makeCustomKind(port: RemotePartPort<TestDraft, TestView, TestAdmission>): RemotePartKind<TestDraft, TestView, TestAdmission> {
    return {
      port,
      noun: 'widget',
      short: 'widget',
      label: 'Host widget',
      title: 'Widget on the host',
      newTitle: 'New widget on the host',
      unavailable: 'Widget unavailable.',
      prefix: 'managed_skills',
      refused: 'The host refused the widget. Check its fields.',
      transferBusy: 'The host is busy staging another widget.',
      isView: (v) => typeof v === 'object' && v !== null && 'revision' in v,
      draftOf: (v) => v.part ? { name: v.part.name, description: v.part.description, content: v.part.content } : { name: '', description: '', content: '' },
      clean: (d) => ({ name: d.name.trim(), description: d.description.trim(), content: d.content }),
      isAdmission: (a) => a.operation === operation,
      sameContent: (a, b) => a.content === b.content,
      Draft: CustomDraft,
    };
  }

  function makePort(viewOverrides: Partial<TestView> = {}) {
    const view: TestView = { ...makePartView(), readProof: 'b'.repeat(64), ...viewOverrides };
    const receipt: RemotePartReceipt = {
      operation,
      subject: target,
      state: 'settled',
      applied: true,
      result: { partId: 'p1', complete: true, catalog: 'committed', metadata: 'saved', selection: 'observed' },
    };
    return {
      read: vi.fn<RemotePartPort<TestDraft, TestView, TestAdmission>['read']>(async () => view),
      review: vi.fn<RemotePartPort<TestDraft, TestView, TestAdmission>['review']>(async (_host, ch) => ({
        operation,
        admission: 'c'.repeat(64),
        summary: { action: ch.action, draft: ch.draft ?? { name: 'Standards', description: 'Team rules', content: 'Body' } },
      })),
      submit: vi.fn<RemotePartPort<TestDraft, TestView, TestAdmission>['submit']>(async () => receipt),
      status: vi.fn<RemotePartPort<TestDraft, TestView, TestAdmission>['status']>(async () => receipt),
    };
  }

  it('shows reconnect copy, skips read, and disables refresh when disconnected', () => {
    const port = makePort();
    render(
      <RemotePartField
        kind={makeCustomKind(port)}
        host="sat-1"
        target={target}
        generation="g1"
        connected={false}
        disabled={false}
        current={() => true}
        onDirty={vi.fn()}
        onBusy={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByText('Reconnect to the selected host to read this widget.')).toBeInTheDocument();
    expect(button('Read host widget again')).toBeDisabled();
    expect(port.read).not.toHaveBeenCalled();
  });

  it('rejects a view with an invalid readProof and renders unavailable state', async () => {
    const port = makePort({ readProof: 'not-a-sha256' });
    render(
      <RemotePartField
        kind={makeCustomKind(port)}
        host="sat-1"
        target={target}
        generation="g1"
        connected
        disabled={false}
        current={() => true}
        onDirty={vi.fn()}
        onBusy={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('The complete widget could not be read from the host. No local widget was substituted.');
    expect(screen.getByText('Widget unavailable.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Custom body')).not.toBeInTheDocument();
  });

  it('uses newTitle when target.partId is omitted and calls onSaved on create', async () => {
    const createTarget: ManagedPartTarget = { projectId: 'project', agentId: 'agent' };
    const port = makePort({ part: null, selected: false });
    const onSaved = vi.fn();
    port.submit.mockResolvedValue({
      operation,
      subject: createTarget,
      state: 'settled',
      applied: true,
      result: { partId: 'created-1', complete: true, catalog: 'committed', metadata: 'saved', selection: 'observed' },
    });

    render(
      <RemotePartField
        kind={makeCustomKind(port)}
        host="sat-1"
        target={createTarget}
        generation="g1"
        connected
        disabled={false}
        current={() => true}
        onDirty={vi.fn()}
        onBusy={vi.fn()}
        onSaved={onSaved}
      />,
    );

    expect(screen.getByRole('heading', { name: 'New widget on the host' })).toBeInTheDocument();
    const input = await screen.findByLabelText('Custom body');
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: 'Fresh widget' } });

    port.read.mockResolvedValue({
      ...makePartView({
        part: { id: 'created-1', name: '', description: '', content: 'Fresh widget', builtin: false },
        selected: true,
      }),
      readProof: 'd'.repeat(64),
    });
    fireEvent.click(button('Create widget'));

    await waitFor(() => expect(onSaved).toHaveBeenCalledExactlyOnceWith('create', 'created-1'));
  });

  it('keeps draft editable on staging_busy and invalid_payload refusals, and blocks edits when disabled', async () => {
    const port = makePort();
    port.review
      .mockRejectedValueOnce(new Error('managed_skills_staging_busy'))
      .mockRejectedValueOnce(new Error('managed_skills_invalid_payload'));

    const { rerender } = render(
      <RemotePartField
        kind={makeCustomKind(port)}
        host="sat-1"
        target={target}
        generation="g1"
        connected
        disabled={false}
        current={() => true}
        onDirty={vi.fn()}
        onBusy={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const input = await screen.findByLabelText('Custom body');
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: 'Updated' } });

    fireEvent.click(button('Save widget'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The host is busy staging another widget.');
    await waitFor(() => expect(button('Save widget')).toBeEnabled());

    fireEvent.click(button('Save widget'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The host refused the widget. Check its fields.');
    await waitFor(() => expect(button('Save widget')).toBeEnabled());

    // Parent disabled=true disables draft editing and saving
    rerender(
      <RemotePartField
        kind={makeCustomKind(port)}
        host="sat-1"
        target={target}
        generation="g1"
        connected
        disabled
        current={() => true}
        onDirty={vi.fn()}
        onBusy={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('Custom body')).toBeDisabled();
    expect(button('Save widget')).toBeDisabled();
  });

  it('reports applied:false receipts without calling onSaved', async () => {
    const port = makePort();
    const onSaved = vi.fn();
    port.submit.mockResolvedValue({
      operation,
      subject: target,
      state: 'settled',
      applied: false,
      error: 'managed_skills_stale',
    });

    render(
      <RemotePartField
        kind={makeCustomKind(port)}
        host="sat-1"
        target={target}
        generation="g1"
        connected
        disabled={false}
        current={() => true}
        onDirty={vi.fn()}
        onBusy={vi.fn()}
        onSaved={onSaved}
      />,
    );

    const input = await screen.findByLabelText('Custom body');
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: 'Updated' } });
    fireEvent.click(button('Save widget'));

    expect(await screen.findByRole('status')).toHaveTextContent(
      'The host did not apply the widget change because it changed on the host after you read it.',
    );
    expect(onSaved).not.toHaveBeenCalled();
  });
});
