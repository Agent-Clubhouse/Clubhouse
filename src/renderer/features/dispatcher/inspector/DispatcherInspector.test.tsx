import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  InspectorHelpersAndScribes, InspectorInstructions, InspectorMemoryAccess, InspectorMemoryIndex, InspectorSessions, InspectorSkills,
} from '../../../../shared/dispatcher-inspector';
import { useOrchestratorStore } from '../../../stores/orchestratorStore';
import { formatWhen } from '../../agents/chat/MessageBlocks';
import { useDispatcherDebugStore } from '../dispatcherDebug';
import { useDispatcherStore } from '../dispatcherStore';
import { DISPATCHER_OFF } from '../../../../shared/dispatcher-types';
import { DispatcherInspector, SHOWN_CHARS } from './DispatcherInspector';
import { requestErrorText, sessionMarks, sessionSince } from './inspector-text';

const START = new Date('2026-11-30T10:00:00').getTime();

const sessions = (over: Partial<InspectorSessions> = {}): InspectorSessions => ({
  work: { saved: 'claude-code', running: 'claude-code', startedAt: START },
  chat: { saved: 'codex-cli', running: null, startedAt: null },
  ...over,
});

const INSTRUCTIONS: InspectorInstructions = {
  sessions: sessions(),
  files: [
    { role: 'work', provider: 'claude-code', path: '/d/CLAUDE.md', exists: true, size: 2048, mtimeMs: START - 1000, content: 'work instructions text', active: true, saved: true, running: true },
    { role: 'work', provider: 'codex-cli', path: '/d/AGENTS.md', exists: true, error: 'link', active: false, saved: false, running: false },
    { role: 'work', provider: 'copilot-cli', path: '/d/.github/copilot-instructions.md', exists: false, active: false, saved: false, running: false },
    { role: 'chat', provider: 'codex-cli', path: '/c/AGENTS.md', exists: true, size: 10, mtimeMs: START, content: 'chat text', active: true, saved: true, running: false },
  ],
};

const SKILLS: InspectorSkills = {
  skills: [{ role: 'work', name: 'check-ins', path: '/d/.claude/skills/check-ins/SKILL.md', size: 100, mtimeMs: START, managed: true }],
  errors: { chat: 'unreadable' },
};

const INDEX: InspectorMemoryIndex = {
  exists: true, indexExists: true, text: '# Index',
  pages: [
    { page: 'index.md', size: 7, mtimeMs: START },
    { page: 'topics/old.md', size: 5, mtimeMs: START - 5000 },
    { page: 'topics/release.md', size: 9, mtimeMs: START + 1000 },
  ],
};

const ACCESS: InspectorMemoryAccess = {
  sessions: sessions(),
  entries: [
    { page: 'topics/release.md', reads: 2, writes: 1, lastRead: START + 60_000, lastWrite: START + 120_000, lastWriter: 'agent direct' },
    { page: 'index.md', reads: 5, writes: 0, lastRead: START + 30_000 },
    { page: 'topics/old.md', reads: 1, writes: 0, lastRead: START - 60_000 },
  ],
  total: 3,
};

const HELPERS_AND_SCRIBES: InspectorHelpersAndScribes = {
  helpers: [
    {
      agentId: 'ctrl_h1',
      name: 'ci-triage',
      status: 'running',
      provider: 'claude-code',
      model: 'sonnet',
      effort: 'medium',
      targetProjectPath: '/repos/app',
      createdAt: '2026-11-30T10:05:00.000Z',
      startedAt: START + 300_000,
    },
  ],
  scribes: [
    {
      scribeId: 'watch-1',
      title: 'Overnight watch',
      status: 'active',
      running: true,
      activeHelperAgentId: 'scribe_p2',
      latestHelperAgentId: 'scribe_p2',
      provider: 'codex-cli',
      model: 'gpt-5-mini',
      effort: 'low',
      expiresAt: '2099-12-01T10:00:00.000Z',
      createdAt: START,
      updatedAt: START + 60_000,
      lastPass: 2,
      lastPassAt: START + 60_000,
      cursor: 18,
      brief: 'Watch agents overnight.',
      goals: [],
      workingNotes: 'All quiet.',
      openFindingsCount: 1,
      spend: { inputTokens: 900, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 250, reasoningTokens: null, turns: 2 },
    },
  ],
};

const api = () => window.clubhouse.dispatcher.inspector;

beforeEach(() => {
  useOrchestratorStore.setState({ allOrchestrators: [
    { id: 'claude-code', displayName: 'Claude Code' }, { id: 'codex-cli', displayName: 'Codex' }, { id: 'copilot-cli', displayName: 'Copilot' },
  ] as never });
  vi.spyOn(api(), 'instructions').mockResolvedValue(INSTRUCTIONS);
  vi.spyOn(api(), 'skills').mockResolvedValue(SKILLS);
  vi.spyOn(api(), 'memoryIndex').mockResolvedValue(INDEX);
  vi.spyOn(api(), 'memoryAccess').mockResolvedValue(ACCESS);
  vi.spyOn(api(), 'helpers').mockResolvedValue(HELPERS_AND_SCRIBES);
});
afterEach(() => {
  vi.restoreAllMocks();
  useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
});

describe('DispatcherInspector', () => {
  it('shows each role with its CLI and session start, and marks files active, running, saved or inactive', async () => {
    render(<DispatcherInspector />);
    const work = await screen.findByTestId('inspector-role-work');
    expect(screen.getByTestId('inspector-role-work-session').textContent)
      .toBe(`The Dispatcher controller runs on Claude Code, this session since ${formatWhen(START)}.`);
    expect(screen.getByTestId('inspector-role-chat-session').textContent).toBe('The Dispatcher chat isn’t running. Its next start uses Codex.');
    const active = within(work).getByTestId('inspector-file-work-claude-code');
    expect(active.textContent).toContain('Active, the running session started with it');
    expect(active.textContent).toContain('/d/CLAUDE.md');
    expect(active.textContent).toContain('2.0 KB');
    expect(within(screen.getByTestId('inspector-role-chat')).getByTestId('inspector-file-chat-codex-cli').textContent).toContain('Active, the next start writes it');
    expect(within(work).getByTestId('inspector-file-work-copilot-cli').textContent).toContain('Inactive');
    expect(within(work).getByTestId('inspector-file-work-copilot-cli').textContent).toContain('Not written.');
  });

  it('says when a CLI switch waits for the next start', async () => {
    vi.mocked(api().instructions).mockResolvedValue({ ...INSTRUCTIONS, sessions: sessions({ work: { saved: 'codex-cli', running: 'claude-code', startedAt: START } }) });
    render(<DispatcherInspector />);
    expect((await screen.findByTestId('inspector-role-work-session')).textContent).toContain('It moves to Codex at its next start.');
  });

  it('shows a refused file inline, with nothing to open, and the other files still load', async () => {
    render(<DispatcherInspector />);
    const refused = await screen.findByTestId('inspector-file-work-codex-cli');
    expect(within(refused).getByTestId('inspector-file-work-codex-cli-error').textContent).toContain('the inspector never follows links');
    expect(within(refused).queryByRole('button', { name: 'Show' })).toBeNull();
    expect(screen.getByTestId('inspector-skills-chat-error').textContent).toBe('Couldn’t be read.');
    expect(screen.getByTestId('inspector-skill-work-check-ins')).toBeTruthy();
  });

  it('shows a failed section by itself and keeps the rest', async () => {
    vi.mocked(api().skills).mockRejectedValue(new Error('Error invoking remote method: dispatcher_inspector:unreadable'));
    render(<DispatcherInspector />);
    const skills = await screen.findByTestId('inspector-skills');
    await waitFor(() => expect(within(skills).getByTestId('inspector-section-error').textContent).toBe('Couldn’t be read.'));
    expect(await screen.findByTestId('inspector-file-work-claude-code')).toBeTruthy();
    expect(screen.getByTestId('inspector-memory-index')).toBeTruthy();
  });

  it('opens a file and copies its whole content', async () => {
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    render(<DispatcherInspector />);
    fireEvent.click(await screen.findByTestId('inspector-file-work-claude-code-toggle'));
    expect(screen.getByTestId('inspector-file-work-claude-code-content').textContent).toContain('work instructions text');
    fireEvent.click(screen.getByRole('button', { name: 'Copy Claude Code instructions' }));
    expect(write).toHaveBeenCalledWith('work instructions text');
    expect(await screen.findByText('Copied')).toBeTruthy();
  });

  it('caps long content until asked, and Copy still takes all of it', async () => {
    const long = `${'a'.repeat(SHOWN_CHARS)}TAIL`;
    vi.mocked(api().instructions).mockResolvedValue({ ...INSTRUCTIONS, files: [{ ...INSTRUCTIONS.files[0], content: long, truncated: true, size: 300_000 }] });
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    render(<DispatcherInspector />);
    fireEvent.click(await screen.findByTestId('inspector-file-work-claude-code-toggle'));
    const block = screen.getByTestId('inspector-file-work-claude-code-content');
    expect(block.querySelector('pre')!.textContent).not.toContain('TAIL');
    expect(block.textContent).toContain('Cut at the inspector’s read limit. The file is 293 KB.');
    fireEvent.click(screen.getByRole('button', { name: 'Copy Claude Code instructions' }));
    expect(write).toHaveBeenCalledWith(long);
    fireEvent.click(screen.getByTestId('inspector-file-work-claude-code-content-all'));
    expect(block.querySelector('pre')!.textContent).toContain('TAIL');
  });

  it('fetches a skill only when it is opened', async () => {
    const skill = vi.spyOn(api(), 'skill').mockResolvedValue({ path: '/p', exists: true, content: 'skill body' });
    render(<DispatcherInspector />);
    const row = await screen.findByTestId('inspector-skill-work-check-ins');
    expect(row.textContent).toContain('Installed by Clubhouse');
    expect(skill).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByTestId('inspector-skill-work-check-ins-toggle'));
    expect(skill).toHaveBeenCalledWith('work', 'check-ins');
    expect(await within(row).findByText('skill body')).toBeTruthy();
  });

  it('marks the pages read or written this session and lists them first, with the since label', async () => {
    render(<DispatcherInspector />);
    expect((await screen.findByTestId('inspector-session-label')).textContent).toBe(`This session since ${formatWhen(START)}.`);
    const sessionList = await screen.findByTestId('inspector-memory-session');
    expect(within(sessionList).getAllByRole('listitem').map((li) => li.querySelector('p')!.textContent)).toEqual(['index.md', 'topics/release.md']);
    const all = screen.getByTestId('inspector-memory-pages');
    const release = within(all).getByTestId('inspector-page-all-topics/release.md');
    expect(release.getAttribute('data-session')).toBe('true');
    expect(within(release).getByTestId('inspector-page-all-topics/release.md-mark').textContent).toBe('Read and written this session');
    expect(within(all).getByTestId('inspector-page-all-index.md-mark').textContent).toBe('Read this session');
    const old = within(all).getByTestId('inspector-page-all-topics/old.md');
    expect(old.getAttribute('data-session')).toBe('false');
    expect(old.textContent).toContain('Last read');
  });

  it('marks nothing while the Dispatcher isn’t running', async () => {
    const off = { work: { saved: 'claude-code', running: null, startedAt: null }, chat: { saved: null, running: null, startedAt: null } };
    vi.mocked(api().memoryAccess).mockResolvedValue({ ...ACCESS, sessions: off });
    render(<DispatcherInspector />);
    await waitFor(() => expect(screen.getByTestId('inspector-session-label').textContent).toBe('The Dispatcher isn’t running, so no page is marked as read or written this session.'));
    expect(screen.queryByTestId('inspector-memory-session')).toBeNull();
    expect(screen.getByTestId('inspector-page-all-topics/release.md').getAttribute('data-session')).toBe('false');
  });

  it('opens a memory page with its Created and Updated, and shows a page that went missing inline', async () => {
    const page = vi.spyOn(api(), 'memoryPage').mockImplementation(async (name) => {
      if (name === 'topics/old.md') throw new Error('dispatcher_inspector:missing');
      return { page: name, text: 'release notes', created: '2026-11-01T10:00:00Z', updated: '2026-11-20T09:30:00Z' };
    });
    render(<DispatcherInspector />);
    const all = await screen.findByTestId('inspector-memory-pages');
    fireEvent.click(within(all).getByTestId('inspector-page-all-topics/release.md-toggle'));
    expect(page).toHaveBeenCalledWith('topics/release.md');
    expect((await within(all).findByTestId('inspector-page-all-topics/release.md-dates')).textContent).toBe('Created 2026-11-01T10:00:00Z, updated 2026-11-20T09:30:00Z');
    expect(within(all).getByText('release notes')).toBeTruthy();
    fireEvent.click(within(all).getByTestId('inspector-page-all-topics/old.md-toggle'));
    expect(await within(all).findByText('It isn’t there any more. Refresh to see what is.')).toBeTruthy();
  });

  it('shows an access record it couldn’t read, and still lists the pages', async () => {
    vi.mocked(api().memoryAccess).mockResolvedValue({ sessions: sessions(), entries: [], total: 0, error: 'invalid' });
    render(<DispatcherInspector />);
    expect((await screen.findByTestId('inspector-access-error')).textContent).toBe('The record couldn’t be read as a valid access record.');
    expect(await screen.findByTestId('inspector-page-all-topics/release.md')).toBeTruthy();
  });

  it('loads again on Refresh', async () => {
    render(<DispatcherInspector />);
    await screen.findByTestId('inspector-file-work-claude-code');
    fireEvent.click(screen.getByTestId('inspector-refresh'));
    await waitFor(() => expect(api().instructions).toHaveBeenCalledTimes(2));
    expect(api().memoryAccess).toHaveBeenCalledTimes(2);
    expect(api().helpers).toHaveBeenCalledTimes(2);
  });

  it('lists controller helpers and scribes under Helpers & Scribes, loads scribe detail lazily, and opens streams', async () => {
    useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, enabled: true, flagOn: true, agentId: 'disp-work', path: 'd', chatAgentId: 'disp', chatPath: 'c', config: null });
    useDispatcherDebugStore.setState({ on: true });
    const detailSpy = vi.spyOn(api(), 'scribeDetail').mockResolvedValue({
      scribe: { ...HELPERS_AND_SCRIBES.scribes[0], rawEventCount: 24, episodeCount: 2 },
      recentEpisodes: [{
        id: 'ep_2',
        pass: 2,
        ts: START + 60_000,
        cursorFrom: 10,
        cursorTo: 18,
        summary: 'All agents healthy.',
        observedCounts: { turns: 4 },
        openThreads: [],
        findingIds: [],
        spend: { inputTokens: 450, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 120, reasoningTokens: null, turns: 1 },
      }],
      passHelpers: [],
    });

    render(<DispatcherInspector />);
    const section = await screen.findByTestId('inspector-helpers-scribes');
    expect(within(section).getByRole('heading', { name: 'Helpers & Scribes' })).toBeInTheDocument();
    const helperRow = await screen.findByTestId('inspector-helper-ctrl_h1');
    expect(helperRow.textContent).toContain('ci-triage');
    expect(helperRow.textContent).toContain('Claude Code · sonnet · medium');

    const scribeRow = screen.getByTestId('inspector-scribe-watch-1');
    expect(scribeRow.textContent).toContain('Overnight watch');
    expect(scribeRow.textContent).toContain('Cursor 18, 2 passes, 1 open finding');
    expect(scribeRow.textContent).toContain('Spend 2 turns, 900 input, 250 output');
    expect(detailSpy).not.toHaveBeenCalled();

    fireEvent.click(within(scribeRow).getByTestId('inspector-scribe-watch-1-toggle'));
    expect(detailSpy).toHaveBeenCalledWith('watch-1');
    const detail = await within(scribeRow).findByTestId('inspector-scribe-watch-1-detail');
    expect(detail.textContent).toContain('24 raw events, 2 episodes');
    expect(detail.textContent).toContain('Watch agents overnight.');
    expect(detail.textContent).toContain('All quiet.');
    expect(detail.textContent).toContain('All agents healthy.');

    fireEvent.click(within(helperRow).getByTestId('inspector-helper-ctrl_h1-open'));
    expect(useDispatcherDebugStore.getState().debugTarget).toEqual({ kind: 'helper', agentId: 'ctrl_h1' });
  });
});

describe('inspector rules', () => {
  it('starts this session at the earliest running role', () => {
    expect(sessionSince(sessions({ chat: { saved: 'x', running: 'x', startedAt: START - 10 } }))).toBe(START - 10);
    expect(sessionSince(sessions({ work: { saved: 'x', running: null, startedAt: null } }))).toBeNull();
    expect(sessionSince(null)).toBeNull();
  });

  it('counts a read or write at the start itself as this session', () => {
    expect(sessionMarks({ page: 'a', reads: 1, writes: 0, lastRead: START }, START)).toEqual({ read: true, written: false });
    expect(sessionMarks({ page: 'a', reads: 1, writes: 1, lastRead: START - 1, lastWrite: START - 1 }, START)).toEqual({ read: false, written: false });
    expect(sessionMarks(undefined, START)).toEqual({ read: false, written: false });
  });

  it('reads only the code from a rejection', () => {
    expect(requestErrorText(new Error("Error invoking remote method 'x': Error: dispatcher_inspector:debug_off"))).toBe('Dispatcher debug is off.');
    expect(requestErrorText(new Error('something else'))).toBe('Couldn’t load this.');
  });
});
