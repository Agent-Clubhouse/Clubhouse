import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AgentInstructionsField } from './RemoteAgentInstructions';
import { AgentPermissionsField } from './RemoteAgentPermissions';
import { AgentProviderMcpField } from './RemoteAgentProviderMcp';
import { AgentProviderSkillsField } from './RemoteAgentProviderSkills';

// The four editors of a file on another computer promise the same things. Each promise is checked on all four.
const revision = 'a'.repeat(64), readProof = 'b'.repeat(64), operation = 'd'.repeat(36);
const target = { projectId: 'project', agentId: 'selected' };
interface Receipt { operation: string; subject: unknown; state: 'pending' | 'settled'; applied: boolean | null; error?: string; result?: unknown }
interface Kind {
  name: string; noun: string; label: string; save: string;
  Field: ComponentType<any>; target: Record<string, string>;
  before: string; after: string; /** What is typed to get `after`. */ typed: string; view: Record<string, unknown>;
  /** Shows no draft editor after a second read that failed, until the file is read again. */ locksAfterFailedRead: boolean;
  /** Tells the page it is busy for as long as the outcome is unknown. */ busyWhileUnknown: boolean;
}
const at = { version: 1, revision, readProof, editable: true, scope: 'agent-worktree' };
const kinds: Kind[] = [
  { name: 'instructions', noun: 'instructions', label: 'Instructions', save: 'Save instructions', Field: AgentInstructionsField, target,
    before: 'Read first', after: 'Changed', typed: 'Changed', view: { ...at, target, provider: 'claude-code', relative: 'CLAUDE.md' },
    locksAfterFailedRead: false, busyWhileUnknown: false },
  { name: 'skills', noun: 'skills', label: 'Skill file', save: 'Save skills', Field: AgentProviderSkillsField, target: { ...target, name: 'review' },
    before: 'Read first', after: 'Changed', typed: 'Changed', view: { ...at, target: { ...target, name: 'review' }, provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md' },
    locksAfterFailedRead: false, busyWhileUnknown: true },
  { name: 'MCP definition', noun: 'MCP definition', label: 'MCP JSON', save: 'Save MCP definition', Field: AgentProviderMcpField, target,
    before: '{"mcpServers":{}}', after: '{"mcpServers":{"a":{"command":"a"}}}', typed: '{"mcpServers":{"a":{"command":"a"}}}',
    view: { ...at, target, provider: 'claude-code', relative: '.mcp.json', missing: false }, locksAfterFailedRead: true, busyWhileUnknown: true },
  { name: 'permission rules', noun: 'permission rules', label: 'Allowed tools, one per line', save: 'Save permission rules', Field: AgentPermissionsField, target,
    before: '{"allow":["Read"]}', after: '{"allow":["Write"]}', typed: 'Write', view: { ...at, target, provider: 'claude-code', relative: '.claude/settings.local.json', missing: false },
    locksAfterFailedRead: true, busyWhileUnknown: true },
];

const defer = <T,>() => { let resolve!: (value: T) => void, reject!: (reason: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function open(kind: Kind) {
  const file = (content = kind.before) => ({ ...kind.view, content });
  const receipt = (over: Partial<Receipt> = {}): Receipt => ({ operation, subject: kind.target, state: 'settled', applied: true, ...over });
  const api = {
    read: vi.fn(async (_host: string, _target: unknown): Promise<unknown> => file()),
    review: vi.fn(async (_host: string, _change: unknown): Promise<unknown> => ({ operation, admission: 'c'.repeat(64), summary: {} })),
    submit: vi.fn(async (_host: string, _target: unknown, _admission: unknown): Promise<Receipt> => receipt()),
    status: vi.fn(async (_host: string, _target: unknown, _operation: string): Promise<Receipt> => receipt()),
  };
  const props = { host: 'first-host', target: kind.target, generation: 'first', connected: true, onDirty: vi.fn(), onBusy: vi.fn(), current: () => true, api };
  return { api, props, file, receipt };
}
const box = (kind: Kind) => screen.findByLabelText(kind.label);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const type = async (kind: Kind) => fireEvent.change(await box(kind), { target: { value: kind.typed } });
const settle = () => act(async () => { await Promise.resolve(); });

describe.each(kinds)('editing $name on another computer', kind => {
  const { Field, noun } = kind;
  const check = () => button(`Check original ${noun} outcome`);

  it('sends one change however often Save is clicked', async () => {
    const c = open(kind), wait = defer<Receipt>(); c.api.submit.mockReturnValue(wait.promise);
    render(<Field {...c.props} />); await type(kind);
    const save = button(kind.save); fireEvent.click(save); fireEvent.click(save); await waitFor(() => expect(c.api.submit).toHaveBeenCalledOnce());
    fireEvent.click(button(kind.save)); expect(button(kind.save)).toBeDisabled();
    c.api.read.mockResolvedValue(c.file(kind.after)); await act(async () => { wait.resolve(c.receipt()); });
    expect(await screen.findByRole('status')).toHaveTextContent(`The host applied the ${noun} change.`);
    expect(c.api.review).toHaveBeenCalledExactlyOnceWith('first-host', { target: kind.target, revision, readProof, content: kind.after });
    expect(c.api.submit).toHaveBeenCalledOnce(); expect(c.api.read).toHaveBeenCalledTimes(2);
  });

  it('keeps an unknown outcome open, and only asks about it', async () => {
    const c = open(kind); c.api.submit.mockResolvedValue(c.receipt({ applied: null }));
    render(<Field {...c.props} />); await type(kind); fireEvent.click(button(kind.save));
    expect(await screen.findByRole('status')).toHaveTextContent(`The host could not confirm the ${noun} change.`);
    expect(button(kind.save)).toBeDisabled(); expect(c.props.onBusy).toHaveBeenLastCalledWith(kind.busyWhileUnknown);
    // Reading again does not open the editor for a second change.
    fireEvent.click(button(new RegExp(`read current ${noun}`, 'i'))); await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(2)); await settle();
    fireEvent.change(await box(kind), { target: { value: kind.typed } }); expect(await box(kind)).toBeDisabled(); expect(c.api.review).toHaveBeenCalledOnce();
    c.api.read.mockResolvedValue(c.file(kind.after)); fireEvent.click(check());
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(`The host applied the ${noun} change.`));
    expect(c.api.status).toHaveBeenCalledExactlyOnceWith('first-host', kind.target, operation); expect(c.api.submit).toHaveBeenCalledOnce();
    await waitFor(() => expect(c.props.onBusy).toHaveBeenLastCalledWith(false)); expect(await box(kind)).toBeEnabled();
  });

  it('says nothing was sent again when the original outcome cannot be read', async () => {
    const c = open(kind); c.api.submit.mockRejectedValue(new Error('PRIVATE')); c.api.status.mockRejectedValue(new Error('PRIVATE'));
    render(<Field {...c.props} />); await type(kind); fireEvent.click(button(kind.save));
    expect(await screen.findByRole('alert')).toHaveTextContent(`The host did not confirm the ${noun} change. Check its original outcome; it will not be sent again.`);
    fireEvent.click(check()); await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(`The original ${noun} outcome is unavailable. Nothing was sent again.`));
    expect(check()).toBeEnabled(); expect(c.api.submit).toHaveBeenCalledOnce(); expect(document.body).not.toHaveTextContent('PRIVATE');
  });

  it('keeps the draft when the file on the host is not what was saved', async () => {
    const c = open(kind); render(<Field {...c.props} />); await type(kind); fireEvent.click(button(kind.save));
    expect(await screen.findByRole('alert')).toHaveTextContent(new RegExp(`but the current ${noun} differs?\\. Your draft is still here`));
    expect(await box(kind)).toHaveValue(kind.typed); expect(button(kind.save)).toBeDisabled();
    expect(screen.getByText(`Read current ${noun} before choosing another change.`)).toBeInTheDocument();
    fireEvent.click(button(`Discard draft and read current ${noun}`)); await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(3));
    await waitFor(async () => expect(await box(kind)).toBeEnabled()); expect(await box(kind)).not.toHaveValue(kind.typed);
  });

  it('gives the reason for a refusal, never the text the host sent with it', async () => {
    const prefix = { instructions: 'agent_instructions', skills: 'agent_provider_skills', 'MCP definition': 'agent_provider_mcp', 'permission rules': 'agent_permissions' }[noun];
    const c = open(kind); c.api.review.mockRejectedValue(new Error(`PRIVATE ${prefix}_stale /Users/someone`));
    render(<Field {...c.props} />); await type(kind); fireEvent.click(button(kind.save));
    expect(await screen.findByRole('alert')).toHaveTextContent(`The host did not accept the ${noun} change because it changed on the host after you read it. Read the current host state and choose again.`);
    expect(document.body).not.toHaveTextContent('PRIVATE'); expect(c.api.submit).not.toHaveBeenCalled(); expect(screen.queryByRole('button', { name: /Check original/ })).not.toBeInTheDocument();
    expect(await box(kind)).toHaveValue(kind.typed); expect(button(kind.save)).toBeDisabled();
  });

  it('keeps the draft when a second read fails', async () => {
    const c = open(kind); render(<Field {...c.props} />); await type(kind); c.api.read.mockRejectedValue(new Error('PRIVATE'));
    fireEvent.click(button(`Discard draft and read current ${noun}`));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be read again. Your draft is still here.');
    await waitFor(() => expect(button(`Discard draft and read current ${noun}`)).toBeEnabled());
    expect(await box(kind)).toHaveValue(kind.typed); expect(document.body).not.toHaveTextContent('PRIVATE');
    if (kind.locksAfterFailedRead) expect(button(kind.save)).toBeDisabled(); else expect(button(kind.save)).toBeEnabled();
  });

  it.each(['another host', 'another agent', 'a new person or connection'])('drops everything from before for %s', async change => {
    const c = open(kind), wait = defer<Receipt>(); c.api.submit.mockReturnValue(wait.promise);
    const view = render(<Field {...c.props} />); await type(kind); fireEvent.click(button(kind.save)); await waitFor(() => expect(c.api.submit).toHaveBeenCalledOnce());
    const nextTarget = change === 'another agent' ? { ...kind.target, agentId: 'other' } : kind.target;
    const next = defer<unknown>(); c.api.read.mockReturnValue(next.promise);
    view.rerender(<Field {...c.props} target={nextTarget} host={change === 'another host' ? 'second-host' : 'first-host'} generation={change === 'a new person or connection' ? 'second' : 'first'} />);
    expect(screen.queryByLabelText(kind.label)).not.toBeInTheDocument(); expect(c.props.onDirty).toHaveBeenLastCalledWith(false);
    await act(async () => { wait.resolve(c.receipt()); });
    expect(screen.queryByRole('status')).not.toBeInTheDocument(); expect(screen.queryByRole('alert')).not.toBeInTheDocument(); expect(c.api.read).toHaveBeenCalledTimes(2);
    await act(async () => { next.resolve({ ...c.file(), target: nextTarget }); });
    expect(await box(kind)).toBeEnabled(); expect(await box(kind)).not.toHaveValue(kind.typed); expect(screen.queryByRole('button', { name: /Check original/ })).not.toBeInTheDocument();
  });

  it('sends nothing once the person or connection behind the page is gone', async () => {
    const c = open(kind); let here = true; const wait = defer<unknown>(); c.api.review.mockReturnValue(wait.promise);
    render(<Field {...c.props} current={() => here} />); await type(kind); fireEvent.click(button(kind.save)); await waitFor(() => expect(c.api.review).toHaveBeenCalledOnce());
    here = false; await act(async () => { wait.resolve({ operation, admission: 'c'.repeat(64) }); }); expect(c.api.submit).not.toHaveBeenCalled();
  });

  it.each([['another agent’s file', { target: { ...kind.target, agentId: 'other' } }], ['no proof of the read', { readProof: 'short' }], ['a cut-off file', { content: undefined }]])('shows no editor for %s', async (_name, wrong) => {
    const c = open(kind); c.api.read.mockResolvedValue({ ...c.file(), ...wrong }); render(<Field {...c.props} />); await settle();
    await waitFor(() => expect(button(`Read current ${noun}`)).toBeEnabled()); expect(screen.queryByLabelText(kind.label)).not.toBeInTheDocument();
    expect(document.body).toHaveTextContent(/unavailable/);
  });

  it('reads nothing while disconnected, and allows no change while the page is busy elsewhere', async () => {
    const c = open(kind), view = render(<Field {...c.props} connected={false} />); expect(c.api.read).not.toHaveBeenCalled();
    expect(screen.getByText(`Reconnect and read ${noun} from the selected host.`)).toBeInTheDocument(); expect(button(`Read current ${noun}`)).toBeDisabled();
    view.rerender(<Field {...c.props} disabled />); expect(await box(kind)).toBeDisabled(); expect(button(kind.save)).toBeDisabled();
  });
});

it('ends an MCP change that only created a folder, and says so', async () => {
  const kind = kinds[2], c = open(kind); const { Field } = kind;
  c.api.submit.mockResolvedValue(c.receipt({ applied: null, result: { saved: false, directoriesCreated: true, fileWritten: false, cleanupFailed: true } }));
  render(<Field {...c.props} />); await type(kind); fireEvent.click(button(kind.save));
  expect(await screen.findByRole('status')).toHaveTextContent('The host created a parent folder but did not write the MCP file. Read current state before making a new choice. A temporary file could not be safely cleaned up on the host.');
  expect(screen.queryByRole('button', { name: /Check original/ })).not.toBeInTheDocument(); await waitFor(() => expect(c.props.onBusy).toHaveBeenLastCalledWith(false));
});
