import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { AgentArtifactMetadata, AgentArtifactPin } from '../../shared/agent-artifact-types';
import { DEFAULT_PANEL } from './agentPanelStore';
import { ArtifactToolbar } from './ArtifactToolbar';

const row = (artifactId: string, createdAt: number, versions = [1]): AgentArtifactMetadata => ({
  hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'owner', artifactId, title: artifactId, versions,
  latestVersion: Math.max(...versions), versionDetails: [{ version: Math.max(...versions), createdAt, bytes: 1 }],
});
const anchor = { selector: 'body > div:nth-child(2)', textQuote: '', offset: 0, rect: { x: 0, y: 0, width: 1, height: 1 } };
const pin: AgentArtifactPin = { id: 'pin', version: 2, anchor, detached: false, comment: 'First' };
const reply = { id: 'r', authorKind: 'agent' as const, authorName: 'Scout', body: 'Done', createdAt: 1 };
function show(change: Partial<ComponentProps<typeof ArtifactToolbar>>) {
  const props: ComponentProps<typeof ArtifactToolbar> = { artifacts: [], choose: vi.fn(), panel: DEFAULT_PANEL, patch: vi.fn(), canSplit: true, overlay: false, menu: null,
    setMenu: vi.fn(), ready: true, busy: false, pins: [], openPin: vi.fn(), commentMode: false, toggleComment: vi.fn(),
    hasRemoteUrls: false, blocked: 0, consent: false, pending: null, changeConsent: vi.fn(), ...change };
  render(<ArtifactToolbar {...props} />);
  return props;
}
afterEach(cleanup);

describe('ArtifactToolbar', () => {
  it('lists the most recently edited artifact first', () => {
    const artifacts = [row('Oldest', 1000), row('Newest', 3000), row('Middle', 2000)];
    show({ artifacts, selected: artifacts[0], version: 1, menu: 'switcher' });
    const names = screen.getAllByRole('button').map(button => button.textContent!).filter(text => /^(Oldest|Newest|Middle).+v1$/.test(text));
    expect(names.map(name => name.slice(0, 6))).toEqual(['Newest', 'Middle', 'Oldest']);
  });
  it('names who published a shared artifact in the switcher and the title, and no one on its own', () => {
    const own = row('Mine', 1000), theirs: AgentArtifactMetadata = { ...row('Theirs', 2000), agentId: 'worker', shared: true, ownerName: 'webapp-lead', projectName: 'Web' };
    show({ artifacts: [own, theirs], selected: theirs, version: 1, menu: 'switcher' });
    const title = screen.getByRole('button', { name: 'Switch artifact, Theirs, From webapp-lead · Web' });
    expect(title).toHaveAttribute('title', 'Theirs\nFrom webapp-lead · Web');
    expect(screen.getAllByText(/^From /).map(item => item.textContent)).toEqual(['From webapp-lead', 'From webapp-lead · Web']);
    cleanup();
    show({ artifacts: [own, theirs], selected: own, version: 1 });
    expect(screen.getByRole('button', { name: 'Switch artifact, Mine' })).toHaveAttribute('title', 'Mine');
  });
  it('shows who published the only artifact without opening a menu, and nothing for its own', () => {
    const theirs: AgentArtifactMetadata = { ...row('Theirs', 1), agentId: 'worker', shared: true, ownerName: 'webapp-lead', projectName: 'Web' };
    show({ artifacts: [theirs], selected: theirs, version: 1 });
    expect(screen.queryByRole('button', { name: /Switch artifact/ })).toBeNull();
    expect(screen.getByText('From webapp-lead')).toBeVisible();
    cleanup();
    const own = row('Mine', 1);
    show({ artifacts: [own], selected: own, version: 1 });
    expect(screen.queryByText(/^From /)).toBeNull();
  });
  it('lists versions newest first and steps older and newer whatever order they arrive in', () => {
    const selected = row('Report', 1, [2, 10, 1]);
    const props = show({ artifacts: [selected], selected, version: 2, menu: 'versions' });
    expect(screen.getAllByText(/^v\d+$/, { selector: '.font-medium' }).map(item => item.textContent)).toEqual(['v10', 'v2', 'v1']);
    fireEvent.click(screen.getByRole('button', { name: 'Previous version' }));
    expect(props.choose).toHaveBeenLastCalledWith('Report', 1);
    fireEvent.click(screen.getByRole('button', { name: 'Next version' }));
    expect(props.choose).toHaveBeenLastCalledWith('Report', 10);
  });
  it('stops stepping at the oldest and newest version', () => {
    const selected = row('Report', 1, [1, 2]);
    show({ artifacts: [selected], selected, version: 2, menu: 'versions' });
    expect(screen.getByRole('button', { name: 'Next version' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous version' })).toBeEnabled();
  });
  it('shows pin status and reply counts without a selector, and opens the thread', () => {
    const selected = row('Report', 1, [1, 2]);
    const props = show({ artifacts: [selected], selected, version: 2, menu: 'pins', pins: [
      { ...pin, replies: [reply, { ...reply, id: 'r2' }] }, { ...pin, id: 'old', version: 1, detached: true, comment: 'Second', replies: [reply] },
    ] });
    expect(screen.getByText('Pinned · v2')).toBeInTheDocument();
    expect(screen.getByText('Detached · v1')).toBeInTheDocument();
    expect(screen.getByText('2 replies')).toBeInTheDocument(); expect(screen.getByText('1 reply')).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('nth-child'); expect(document.querySelector('code')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Second/ }));
    expect(props.setMenu).toHaveBeenCalledWith(null); expect(props.openPin).toHaveBeenCalledExactlyOnceWith('old');
  });
  it('offers drafts of every version only when there are some', () => {
    const selected = row('Report', 1, [1, 2]);
    show({ artifacts: [selected], selected, version: 2 });
    expect(screen.queryByRole('button', { name: /Drafts/ })).toBeNull();
    cleanup();
    const openDraft = vi.fn();
    const props = show({ artifacts: [selected], selected, version: 2, menu: 'drafts', openDraft, drafts: [
      { key: 'a', version: 1, reply: true, text: '<b>Later</b>', status: 'Unsent', available: true },
      { key: 'b', version: 7, reply: false, text: '', status: 'Not saved', available: false },
    ] });
    const drafts = screen.getByRole('button', { name: 'Drafts (2)' });
    expect(drafts).toHaveAttribute('aria-expanded', 'true');
    expect(drafts).toHaveAttribute('title', 'Drafts (2)');
    expect(drafts).toHaveAttribute('aria-label', 'Drafts (2)');
    expect(screen.getByRole('button', { name: /v7 · Comment · Not saved · Version unavailable/ })).toBeDisabled();
    expect(screen.getByText('Empty draft')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /v1 · Reply · Unsent/ }));
    expect(props.setMenu).toHaveBeenCalledWith(null); expect(openDraft).toHaveBeenCalledExactlyOnceWith('a');
    expect(document.querySelector('b')).toBeNull();
  });
  it('says when there are no comments', () => {
    const selected = row('Report', 1);
    show({ artifacts: [selected], selected, version: 1, menu: 'pins' });
    expect(screen.getByText('No comments yet.')).toBeInTheDocument();
  });
});
