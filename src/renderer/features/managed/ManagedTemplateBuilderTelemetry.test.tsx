import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ManagedPartSummary, ManagedTemplate } from '../../../shared/managed-agents-types';
import { parseRendererBatch, type RendererBatch, type RendererItem } from '../../../shared/telemetry/renderer-protocol';
import {
  _resetRendererTelemetryForTests,
  _setStateForTests,
  flushTelemetry,
  initRendererTelemetry,
} from '../../telemetry/facade';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { TemplatesSettingsView } from './TemplatesSettingsView';
import { ManagedBuilder, PreviewPane } from './ManagedBuilder';

function createTelemetryBridge(initialState = { enabled: true, level: 'standard' as const }) {
  return {
    emit: vi.fn<(batch: RendererBatch) => void>(),
    rendererReady: vi.fn(),
    getState: vi.fn(() => Promise.resolve(initialState)),
    onStateChanged: vi.fn(() => () => {}),
  };
}

function flushEmitted(bridge: ReturnType<typeof createTelemetryBridge>): RendererItem[] {
  flushTelemetry();
  return bridge.emit.mock.calls.flatMap(([batch]) => parseRendererBatch(batch));
}

function expectActionFailed(
  items: RendererItem[],
  action: string,
  secretCanary: string,
  errorType: string = 'ManagedUiError',
): void {
  expect(items.map((item) => item.t)).toEqual(['event', 'exception']);
  const [eventItem, exceptionItem] = items;
  expect(eventItem).toMatchObject({
    t: 'event',
    name: 'clubhouse.ui.action_failed',
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: action },
      { key: 'error.type', kind: 'enum', value: 'unknown' },
    ]),
  });
  expect(exceptionItem).toMatchObject({
    t: 'exception',
    handled: true,
    errorType,
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: action },
    ]),
  });
  expect(JSON.stringify(items)).not.toContain(secretCanary);
}

function makeTemplate(id: string, over: Partial<ManagedTemplate & { usedBy: number }> = {}): ManagedTemplate & { usedBy: number } {
  return {
    id,
    name: id,
    description: '',
    builtin: false,
    setup: { blocks: [], skills: [], mcps: [] },
    settings: {},
    usedBy: 0,
    ...over,
  };
}

function makePart(id: string, over: Partial<ManagedPartSummary> = {}): ManagedPartSummary {
  return {
    id,
    kind: 'block',
    name: id,
    description: '',
    builtin: false,
    revision: 1,
    updatedAt: '2026-10-18T09:00:00Z',
    usedBy: [],
    templates: [],
    preview: `${id} text`,
    ...over,
  };
}

const AGENT = { projectPath: '/p', agentId: 'release-lead', agentName: 'release-lead' };

describe('Managed TemplatesSettingsView and ManagedBuilder telemetry (#4729)', () => {
  let telemetryBridge: ReturnType<typeof createTelemetryBridge>;

  beforeEach(async () => {
    _resetRendererTelemetryForTests();
    telemetryBridge = createTelemetryBridge();
    initRendererTelemetry(telemetryBridge);
    await Promise.resolve();
    await Promise.resolve();
    _setStateForTests({ enabled: true, level: 'standard' });

    useOrchestratorStore.setState({ allOrchestrators: [], enabled: [] });
    vi.spyOn(window.clubhouse.managed, 'listTemplates').mockResolvedValue({
      ok: true,
      value: [makeTemplate('mine', { name: 'Release lead', usedBy: 1 })],
    });
    vi.spyOn(window.clubhouse.managed, 'projectTemplates').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(window.clubhouse.managed, 'projectParts').mockResolvedValue({
      ok: true,
      value: { projectId: 'p1', projectName: 'Project', items: [], gone: [], notes: [] },
    });
    vi.spyOn(window.clubhouse.managed, 'listParts').mockResolvedValue({ ok: true, value: [] });
  });

  afterEach(() => {
    cleanup();
    _resetRendererTelemetryForTests();
  });

  it('reports managed_template_save on save and preview-push failures while keeping Cancel and name_taken refusals silent', async () => {
    const saveSpy = vi.spyOn(window.clubhouse.managed, 'saveTemplate');
    render(<TemplatesSettingsView />);

    // Cancel new template: no IPC, no telemetry.
    fireEvent.click(await screen.findByTestId('managed-template-new'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(saveSpy).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Expected domain refusal (name_taken): inline alert, 0 telemetry.
    saveSpy.mockResolvedValueOnce({ ok: false, code: 'name_taken', message: 'That name is taken.' });
    fireEvent.click(await screen.findByTestId('managed-template-new'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Release lead' } });
    fireEvent.click(screen.getByTestId('managed-template-save'));
    expect(await screen.findByRole('alert')).toHaveTextContent('That name is taken.');
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Operational failure (code: 'failed') on saveTemplate: reports managed_template_save and redacts secret.
    saveSpy.mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Disk failed: secret-template-save-canary' });
    fireEvent.click(screen.getByTestId('managed-template-save'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Disk failed: secret-template-save-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'managed_template_save', 'secret-template-save-canary', 'ManagedUiError');
    telemetryBridge.emit.mockClear();

    // Return to list, edit existing template, and fail previewTemplatePush with a thrown IPC error.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    vi.spyOn(window.clubhouse.managed, 'previewTemplatePush').mockRejectedValueOnce(
      new Error('Preview push threw: secret-preview-push-canary'),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Release lead' }));
    fireEvent.click(screen.getByTestId('managed-template-save'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expectActionFailed(flushEmitted(telemetryBridge), 'managed_template_save', 'secret-preview-push-canary', 'Error');
  });

  it('reports managed_template_push on operational failure while keeping not_permitted refusal and partial failed summary silent', async () => {
    vi.spyOn(window.clubhouse.managed, 'previewTemplatePush').mockResolvedValue({
      ok: true,
      value: {
        changes: [{ kind: 'setting', key: 'orchestration.orchestrate', from: 'unset', to: 'true' }],
        targets: [{ projectPath: '/p', agentId: 'ada', agentName: 'ada', color: 'indigo', running: false, applicable: 1, total: 1 }],
      },
    });
    const pushSpy = vi.spyOn(window.clubhouse.managed, 'pushTemplate');
    const saveSpy = vi.spyOn(window.clubhouse.managed, 'saveTemplate').mockResolvedValue({
      ok: true,
      value: makeTemplate('mine', { name: 'Release lead' }),
    });

    render(<TemplatesSettingsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Release lead' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Orchestration' }));
    fireEvent.click(screen.getByTestId('managed-template-save'));
    const dialog = await screen.findByTestId('managed-template-push-dialog');

    // Expected permission refusal: inline alert in dialog, 0 telemetry.
    pushSpy.mockResolvedValueOnce({ ok: false, code: 'not_permitted', message: 'Push refused by grant.' });
    fireEvent.click(within(dialog).getByTestId('managed-template-save-apply'));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('Push refused by grant.'));
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Operational failure: reports managed_template_push and redacts secret.
    pushSpy.mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Push failed: secret-template-push-canary' });
    fireEvent.click(within(dialog).getByTestId('managed-template-save-apply'));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('Push failed: secret-template-push-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'managed_template_push', 'secret-template-push-canary', 'ManagedUiError');
    telemetryBridge.emit.mockClear();

    // Structured partial per-agent failure (non-throwing): shows notice, 0 telemetry.
    pushSpy.mockResolvedValueOnce({ ok: true, value: { failed: [{ agentId: 'ada', message: 'Skill clash' }] } });
    fireEvent.click(within(dialog).getByTestId('managed-template-save-apply'));
    expect(await screen.findByTestId('managed-template-notice')).toHaveTextContent("Saved Release lead. Couldn't apply it to ada (Skill clash).");
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });

  it('reports managed_template_copy and managed_template_delete with consent, errors-only, cancel, and refusal controls', async () => {
    const saveSpy = vi.spyOn(window.clubhouse.managed, 'saveTemplate')
      .mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Copy failed 1: secret-copy-canary' })
      .mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Copy failed 2: secret-copy-canary' })
      .mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Copy failed 3: secret-copy-canary' });
    const deleteSpy = vi.spyOn(window.clubhouse.managed, 'deleteTemplate');

    render(<TemplatesSettingsView />);
    const forkBtn = await screen.findByRole('button', { name: 'Fork Release lead' });

    // Operational copy failure under standard consent.
    fireEvent.click(forkBtn);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Copy failed 1: secret-copy-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'managed_template_copy', 'secret-copy-canary', 'ManagedUiError');
    telemetryBridge.emit.mockClear();

    // Consent off: 0 telemetry emitted while inline error still renders.
    _setStateForTests({ enabled: false, level: null });
    fireEvent.click(forkBtn);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Copy failed 2: secret-copy-canary'));
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Errors-only level: failure still reported.
    _setStateForTests({ enabled: true, level: 'errors' });
    fireEvent.click(forkBtn);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Copy failed 3: secret-copy-canary'));
    expect(saveSpy).toHaveBeenCalledTimes(3);
    expectActionFailed(flushEmitted(telemetryBridge), 'managed_template_copy', 'secret-copy-canary', 'ManagedUiError');
    telemetryBridge.emit.mockClear();

    // Delete confirmation cancel: no IPC, 0 telemetry.
    _setStateForTests({ enabled: true, level: 'standard' });
    fireEvent.click(screen.getByRole('button', { name: 'More for Release lead' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(screen.getByTestId('confirm-destructive-cancel'));
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Delete expected refusal (in_use): inline alert, 0 telemetry.
    deleteSpy.mockResolvedValueOnce({ ok: false, code: 'in_use', message: 'Still in use.' });
    fireEvent.click(screen.getByRole('button', { name: 'More for Release lead' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Still in use.'));
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Delete operational failure: reports managed_template_delete and redacts secret.
    deleteSpy.mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Delete failed: secret-delete-canary' });
    fireEvent.click(screen.getByRole('button', { name: 'More for Release lead' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Delete failed: secret-delete-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'managed_template_delete', 'secret-delete-canary', 'ManagedUiError');
  });

  it('reports managed_setup_save, managed_part_fork, and managed_part_back_to_shared while keeping domain refusals silent', async () => {
    const initialSetup = { ok: true as const, value: { version: 1 as const, blocks: ['shared', 'forked'], skills: [], mcps: [] } };
    let resolveReload1!: (v: typeof initialSetup) => void;
    let resolveReload2!: (v: typeof initialSetup) => void;
    const getSetupSpy = vi.spyOn(window.clubhouse.managed, 'getSetup')
      .mockResolvedValueOnce(initialSetup)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveReload1 = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveReload2 = resolve; }));
    vi.spyOn(window.clubhouse.managed, 'listParts').mockResolvedValue({
      ok: true,
      value: [
        makePart('shared', { name: 'Shared rules', usedBy: [{ projectPath: '/p', projectName: 'P', agentId: 'release-lead', agentName: 'release-lead', color: 'indigo', running: false }, { projectPath: '/p', projectName: 'P', agentId: 'ada', agentName: 'ada', color: 'teal', running: false }] }),
        makePart('forked', { name: 'Forked rules', forkedFrom: 'shared', usedBy: [{ projectPath: '/p', projectName: 'P', agentId: 'release-lead', agentName: 'release-lead', color: 'indigo', running: false }] }),
      ],
    });
    const saveSetupSpy = vi.spyOn(window.clubhouse.managed, 'saveSetup');
    const forkSpy = vi.spyOn(window.clubhouse.managed, 'forkPart');
    const backSpy = vi.spyOn(window.clubhouse.managed, 'backToShared');

    render(<ManagedBuilder target={{ kind: 'agent', agent: AGENT }} tab="instructions" />);
    await screen.findByRole('button', { name: 'Remove Shared rules' });

    // 1. saveSetup expected stale refusal: inline alert + reload, 0 telemetry.
    saveSetupSpy.mockResolvedValueOnce({ ok: false, code: 'stale', message: 'Setup changed elsewhere.' });
    fireEvent.click(screen.getByRole('button', { name: 'Remove Shared rules' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Setup changed elsewhere.'));
    expect(getSetupSpy).toHaveBeenCalledTimes(2);
    expect(flushEmitted(telemetryBridge)).toEqual([]);
    await act(async () => { resolveReload1(initialSetup); });
    // The re-read puts the saved values back, and the message stays to say why (#5421).
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save. Showing the setup that's saved now. Setup changed elsewhere.");
    expect(screen.getByRole('button', { name: 'Remove Shared rules' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // 2. saveSetup operational failure: reports managed_setup_save and redacts secret.
    saveSetupSpy.mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Save setup failed: secret-setup-canary' });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Shared rules' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Save setup failed: secret-setup-canary'));
    expect(getSetupSpy).toHaveBeenCalledTimes(3);
    expectActionFailed(flushEmitted(telemetryBridge), 'managed_setup_save', 'secret-setup-canary', 'ManagedUiError');
    telemetryBridge.emit.mockClear();
    await act(async () => { resolveReload2(initialSetup); });
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save. Showing the setup that's saved now. Save setup failed: secret-setup-canary");
    // Showing and dismissing it reports nothing more.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // 3. forkPart expected not_found refusal: inline alert, 0 telemetry.
    forkSpy.mockResolvedValueOnce({ ok: false, code: 'not_found', message: 'Part missing.' });
    fireEvent.click(await screen.findByRole('button', { name: 'Fork Shared rules' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Part missing.'));
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // 4. forkPart operational failure: reports managed_part_fork and redacts secret.
    forkSpy.mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Fork failed: secret-fork-canary' });
    fireEvent.click(screen.getByRole('button', { name: 'Fork Shared rules' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Fork failed: secret-fork-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'managed_part_fork', 'secret-fork-canary', 'ManagedUiError');
    telemetryBridge.emit.mockClear();

    // 5. backToShared operational failure: reports managed_part_back_to_shared and redacts secret.
    backSpy.mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Back failed: secret-back-canary' });
    fireEvent.click(screen.getByRole('button', { name: 'Put Forked rules back to shared' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Back failed: secret-back-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'managed_part_back_to_shared', 'secret-back-canary', 'ManagedUiError');
  });

  describe('after a failed setup save (#5421)', () => {
    const saved = { ok: true as const, value: { version: 1 as const, blocks: ['shared', 'other'], skills: [], mcps: [] } };
    const refused = { ok: false as const, code: 'failed' as const, message: 'Disk full.' };

    async function renderBuilder() {
      vi.spyOn(window.clubhouse.managed, 'listParts').mockResolvedValue({
        ok: true,
        value: [makePart('shared', { name: 'Shared rules' }), makePart('other', { name: 'Other rules' }), makePart('third', { name: 'Third rules' })],
      });
      render(<ManagedBuilder target={{ kind: 'agent', agent: AGENT }} tab="instructions" />);
      await screen.findByRole('button', { name: 'Remove Shared rules' });
    }
    const remove = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name: `Remove ${name}` })); });

    it('says the values may not be saved when the re-read fails too, until a save succeeds', async () => {
      vi.spyOn(window.clubhouse.managed, 'getSetup')
        .mockResolvedValueOnce(saved)
        .mockResolvedValue({ ok: false, code: 'failed', message: 'Read failed.' });
      const save = vi.spyOn(window.clubhouse.managed, 'saveSetup').mockResolvedValueOnce(refused);
      await renderBuilder();

      await remove('Shared rules');
      expect(screen.getAllByRole('alert').map((a) => a.textContent)).toEqual(["Couldn't save. Disk full.", 'Read failed.']);
      expect(screen.getByText('These values may not be saved.')).toBeInTheDocument();
      // The edit is still on screen, and there is no dismissing a state that isn't settled.
      expect(screen.queryByRole('button', { name: 'Remove Shared rules' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();

      save.mockResolvedValueOnce(saved);
      await remove('Other rules');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByText('These values may not be saved.')).not.toBeInTheDocument();
    });

    it('keeps the message until the next successful save', async () => {
      vi.spyOn(window.clubhouse.managed, 'getSetup').mockResolvedValue(saved);
      vi.spyOn(window.clubhouse.managed, 'saveSetup').mockResolvedValueOnce(refused).mockResolvedValue(saved);
      await renderBuilder();

      await remove('Shared rules');
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save. Showing the setup that's saved now. Disk full.");
      expect(screen.queryByText('These values may not be saved.')).not.toBeInTheDocument();
      await remove('Shared rules');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    /** Two removals: the first save is still out when the second is refused. */
    async function refuseSecondSave() {
      let finishFirst!: (v: typeof saved) => void;
      vi.spyOn(window.clubhouse.managed, 'saveSetup')
        .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
        .mockResolvedValueOnce(refused);
      await renderBuilder();
      await remove('Shared rules');
      await remove('Other rules');
      return () => act(async () => { finishFirst(saved); });
    }
    /** What is on disk once the first save has applied. */
    const afterFirst = { ok: true as const, value: { ...saved.value, blocks: ['other'] } };
    const expectSavedAfterFirst = () => {
      expect(screen.getByRole('button', { name: 'Remove Other rules' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Remove Shared rules' })).not.toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save. Showing the setup that's saved now. Disk full.");
    };

    it('reads again when an earlier save answers while the re-read is still out', async () => {
      let finishReread!: (v: typeof saved) => void;
      vi.spyOn(window.clubhouse.managed, 'getSetup')
        .mockResolvedValueOnce(saved)
        .mockImplementationOnce(() => new Promise((resolve) => { finishReread = resolve; }))
        .mockResolvedValue(afterFirst);
      const answerFirst = await refuseSecondSave();
      // Before any re-read lands, the message already says the save failed.
      expect(screen.getByRole('alert').textContent).toBe("Couldn't save. Disk full.");

      await answerFirst();
      expectSavedAfterFirst();
      // The overtaken read answers late and changes nothing.
      await act(async () => { finishReread(saved); });
      expectSavedAfterFirst();
    });

    it('reads again when an earlier save answers after the re-read has landed', async () => {
      const read = vi.spyOn(window.clubhouse.managed, 'getSetup')
        .mockResolvedValueOnce(saved)
        .mockResolvedValueOnce(saved)
        .mockResolvedValue(afterFirst);
      const answerFirst = await refuseSecondSave();
      expect(read).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: 'Remove Shared rules' })).toBeInTheDocument();

      await answerFirst();
      expectSavedAfterFirst();
      expect(read).toHaveBeenCalledTimes(3);
    });

    it('keeps the newest refusal when an older one answers late and a middle save then succeeds', async () => {
      const three = { ok: true as const, value: { ...saved.value, blocks: ['shared', 'other', 'third'] } };
      const read = vi.spyOn(window.clubhouse.managed, 'getSetup')
        .mockResolvedValueOnce(three)
        .mockResolvedValueOnce(three)
        .mockResolvedValueOnce(three)
        .mockResolvedValue({ ok: true, value: { ...saved.value, blocks: ['third'] } });
      let answerOldest!: (v: typeof refused) => void;
      let answerMiddle!: (v: typeof saved) => void;
      vi.spyOn(window.clubhouse.managed, 'saveSetup')
        .mockImplementationOnce(() => new Promise((resolve) => { answerOldest = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { answerMiddle = resolve; }))
        .mockResolvedValueOnce(refused);
      await renderBuilder();
      await remove('Shared rules');
      await remove('Other rules');
      await remove('Third rules');

      await act(async () => { answerOldest({ ...refused, message: 'Older refusal.' }); });
      await act(async () => { answerMiddle(saved); });
      // Still there after the middle save succeeds, and still about the newest edit.
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save. Showing the setup that's saved now. Disk full.");
      expect(screen.getByRole('button', { name: 'Remove Third rules' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Remove Shared rules' })).not.toBeInTheDocument();
      expect(read).toHaveBeenCalledTimes(4);
    });

    it('keeps it when an earlier save finishes after the failed one', async () => {
      vi.spyOn(window.clubhouse.managed, 'getSetup').mockResolvedValue(saved);
      let finishFirst!: (v: typeof saved) => void;
      vi.spyOn(window.clubhouse.managed, 'saveSetup')
        .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
        .mockResolvedValueOnce(refused);
      await renderBuilder();

      await remove('Shared rules');
      await remove('Other rules');
      await act(async () => { finishFirst(saved); });
      expect(screen.getByTestId('managed-save-failure')).toHaveTextContent('Disk full.');
    });
  });

  it('keeps background mount reads in ManagedBuilder and PreviewPane exempt from action_failed telemetry', async () => {
    vi.spyOn(window.clubhouse.managed, 'getSetup').mockResolvedValue({
      ok: false,
      code: 'failed',
      message: 'mount-setup-read-failed',
    });
    vi.spyOn(window.clubhouse.managed, 'preview').mockResolvedValue({
      ok: false,
      code: 'failed',
      message: 'mount-preview-read-failed',
    });

    await act(async () => {
      render(
        <>
          <ManagedBuilder target={{ kind: 'agent', agent: AGENT }} tab="instructions" />
          <PreviewPane agent={AGENT} />
        </>,
      );
    });

    await waitFor(() => {
      expect(screen.getByText('mount-setup-read-failed')).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent('mount-preview-read-failed');
    });
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });
});
