import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  InertManagedPartSummary,
  ManagedPluginInspection,
  ManagedPluginMcpGovernanceStatus,
  ManagedSetupProjectionPreview,
} from '../../../shared/managed-agents-types';
import { ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import { BUILTIN_PROVIDER_IDS } from '../../../shared/providers/descriptors';
import { ManagedBuilder } from './ManagedBuilder';
import { PartLibraryView } from './PartLibraryView';
import { TemplatesSettingsView } from './TemplatesSettingsView';
import { PluginInspectionDetail } from './PluginLibrarySection';

const m = () => window.clubhouse.managed;

function samplePluginSummary(overrides: Partial<InertManagedPartSummary> = {}): InertManagedPartSummary {
  return {
    id: 'plugin-alpha',
    kind: 'plugin',
    name: 'Alpha Bundle',
    description: 'Team review bundle',
    builtin: false,
    revision: 1,
    updatedAt: '2026-12-20T12:00:00.000Z',
    usedBy: [],
    templates: [],
    preview: 'Managed plugin (skills and always-on rules; hooks/MCPs/scoped rules inert)',
    projection: {
      kind: 'plugin',
      scope: { kind: 'app' },
      constituents: [
        { key: 'skill:review', kind: 'skill', assetId: 'asset-s1', revision: 1, sha256: 'a'.repeat(64) },
        { key: 'rule:always-style', kind: 'rule', assetId: 'asset-r1', revision: 1, sha256: 'b'.repeat(64) },
        { key: 'rule:scoped-ts', kind: 'rule', assetId: 'asset-r2', revision: 1, sha256: 'c'.repeat(64) },
        { key: 'mcp:linear', kind: 'mcp', assetId: 'asset-m1', revision: 1, sha256: 'd'.repeat(64) },
        { key: 'hook:pre-tool', kind: 'hook', assetId: 'asset-h1', revision: 1, sha256: 'e'.repeat(64) },
      ],
      bundleSha256: 'f'.repeat(64),
    },
    inert: true,
    activation: 'skills_and_always_on_rules_only',
    remoteCapability: {
      metadataRead: 'available',
      mutation: 'unavailable',
      executionReview: 'unavailable',
      implicitMutationFallback: false,
    },
    ...overrides,
  };
}

function samplePluginInspection(): ManagedPluginInspection {
  return {
    id: 'plugin-alpha',
    name: 'Alpha Bundle',
    description: 'Team review bundle',
    revision: 1,
    updatedAt: '2026-12-20T12:00:00.000Z',
    usedBy: [],
    templates: [],
    scope: { kind: 'app' },
    bundleSha256: 'f'.repeat(64),
    upstreamVersion: '1.2.0',
    provenance: {
      format: 'claude-code',
      importerVersion: 1,
      sourceKey: 'proj-1',
      manifestSha256: '1'.repeat(64),
      sourceSnapshotSha256: '2'.repeat(64),
      commit: 'abc1234',
    },
    constituents: [
      {
        key: 'skill:review',
        kind: 'skill',
        name: 'Review skill',
        assetId: 'asset-s1',
        revision: 1,
        sha256: 'a'.repeat(64),
        phase1Status: 'active',
        skillName: 'alpha-review',
        fileCount: 2,
      },
      {
        key: 'rule:always-style',
        kind: 'rule',
        name: 'Always style',
        assetId: 'asset-r1',
        revision: 1,
        sha256: 'b'.repeat(64),
        phase1Status: 'active',
        activation: 'always',
      },
      {
        key: 'rule:scoped-ts',
        kind: 'rule',
        name: 'Scoped TS rule',
        assetId: 'asset-r2',
        revision: 1,
        sha256: 'c'.repeat(64),
        phase1Status: 'inert',
        activation: 'glob',
        exclusionReason: 'Scoped (glob) rules are not activated in Phase 1. Exclude explicitly to enable this plugin\'s skills and always-on rules.',
      },
      {
        key: 'mcp:linear',
        kind: 'mcp',
        name: 'Linear MCP',
        assetId: 'asset-m1',
        revision: 1,
        sha256: 'd'.repeat(64),
        phase1Status: 'inert',
        serverKey: 'linear',
        transport: 'http',
        exclusionReason: 'Bundled MCP servers are not activated in Phase 1 (installation routes are disabled).',
      },
      {
        key: 'hook:pre-tool',
        kind: 'hook',
        name: 'Pre-tool hook',
        assetId: 'asset-h1',
        revision: 1,
        sha256: 'e'.repeat(64),
        phase1Status: 'inert',
        sourceEvent: 'PreToolUse',
        event: 'tool.before',
        exclusionReason: 'Bundled hooks are not activated in Phase 1 (hook runner and approval review arrive in a later phase).',
      },
    ],
    remoteCapability: {
      metadataRead: 'available',
      mutation: 'unavailable',
      executionReview: 'unavailable',
      implicitMutationFallback: false,
    },
  };
}

function makeBudgetPreview(bytes: number, blocked: boolean): ManagedSetupProjectionPreview {
  const maxBytes = 24000;
  return {
    pluginProjection: {
      target: { provider: ANTIGRAVITY_PROVIDER_ID, runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
      executionPlanDigest: { version: 1, algorithm: 'sha256', sha256: '9'.repeat(64) },
      blocked,
      reasons: blocked
        ? [{
            code: 'antigravity_instructions_too_large',
            message: `AGENTS.md would be ${bytes.toLocaleString('en-US')} bytes, over Antigravity's 24,000-byte per-file limit.`,
            affectedItems: ['b1'],
          }]
        : [],
      plugins: [],
      constituents: [],
      inertConstituents: [],
    },
    antigravityBudget: {
      file: 'AGENTS.md',
      bytes,
      maxBytes,
      remainingBytes: maxBytes - bytes,
      fits: bytes <= maxBytes,
      estimated: true,
      status: bytes <= maxBytes ? 'within_per_file_limit_aggregate_unverified' : 'exceeds_per_file_limit',
      contributions: [{ source: 'block', id: 'b1', name: 'Unicode rules', bytes }],
    },
    blocked,
    ...(blocked && { refusalMessage: `AGENTS.md would be ${bytes.toLocaleString('en-US')} bytes, over Antigravity's 24,000-byte per-file limit.` }),
  };
}

describe('Managed Plugins library, inspection, import guard, builder & Antigravity budget (#6004 Phase 1B-2)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('lists imported plugins in PartLibraryView Plugins tab and inspects active vs inert constituents', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({ ok: true, value: [samplePluginSummary()] });
    vi.spyOn(m(), 'inspectPlugin').mockResolvedValue({ ok: true, value: samplePluginInspection() });

    render(<PartLibraryView kind="block" />);
    fireEvent.click(screen.getByRole('tab', { name: 'Plugins' }));

    const row = await screen.findByTestId('managed-plugin-row');
    expect(row.textContent).toContain('Alpha Bundle');
    expect(row.textContent).toContain('Immutable snapshot');

    fireEvent.click(within(row).getByRole('button', { expanded: false }));

    const detail = await screen.findByTestId('managed-plugin-detail');
    expect(within(detail).getByTestId('plugin-immutable-badge').textContent).toContain('Immutable snapshot');
    expect(within(detail).getByTestId('plugin-format-badge').textContent).toContain('Claude Code');
    expect(within(detail).getByTestId('managed-plugin-remote-capability').textContent).toContain('Metadata read: available');
    expect(within(detail).getByTestId('managed-plugin-remote-capability').textContent).toContain('Remote mutation: unavailable');

    expect(within(detail).getByTestId('plugin-group-skills').textContent).toContain('Active in Phase 1');
    expect(within(detail).getByTestId('plugin-group-skills').textContent).toContain('skill:review');
    expect(within(detail).getByTestId('plugin-group-always-rules').textContent).toContain('rule:always-style');

    const scopedGroup = within(detail).getByTestId('plugin-group-scoped-rules');
    expect(scopedGroup.textContent).toContain('Inert / Not activated in Phase 1');
    expect(scopedGroup.textContent).toContain('Scoped (glob) rules are not activated in Phase 1');

    const mcpGroup = within(detail).getByTestId('plugin-group-mcps');
    expect(mcpGroup.textContent).toContain('Blocked — installation route disabled');
    expect(mcpGroup.textContent).toContain('Bundled MCP servers are not activated in Phase 1');

    const hookGroup = within(detail).getByTestId('plugin-group-hooks');
    expect(hookGroup.textContent).toContain('Inert / Not activated in Phase 1');
    expect(hookGroup.textContent).toContain('Bundled hooks are not activated in Phase 1');
  });

  it('offers impact-confirmed shared re-import and preserves importing an independent disabled copy', async () => {
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({ ok: true, value: [samplePluginSummary()] });
    vi.spyOn(m(), 'discoverPlugins').mockResolvedValue({
      ok: true,
      value: [{
        projectPath: '/repo/demo',
        projectId: 'proj-1',
        projectName: 'Demo Repo',
        candidates: [{
          id: 'cand-alpha',
          nativeName: 'alpha-bundle',
          format: 'antigravity',
          state: 'available',
          diagnostics: [],
        }],
        notes: [],
      }],
    });
    vi.spyOn(m(), 'previewPluginImport').mockResolvedValue({
      ok: true,
      value: {
        candidate: { id: 'cand-alpha', nativeName: 'alpha-bundle', format: 'antigravity', state: 'available', diagnostics: [] },
        suggestedName: 'alpha-bundle (2)',
        scope: { kind: 'project', projectId: 'proj-1' },
        bundleSha256: 'f'.repeat(64),
        provenance: {
          format: 'antigravity',
          importerVersion: 1,
          projectId: 'proj-1',
          sourceKey: 'proj-1',
          manifestSha256: '1'.repeat(64),
          sourceSnapshotSha256: '2'.repeat(64),
        },
        constituents: [{ key: 'skill:review', kind: 'skill', sha256: 'a'.repeat(64) }],
        matches: [{ id: 'plugin-alpha', name: 'Alpha Bundle', revision: 1, consumers: 2, templates: 1 }],
        sharedReimportDisabled: false,
        droppedEnvValues: [],
        diagnostics: [],
        note: 'Import is inert. Imported plugins start disabled.',
      },
    });
    const importSpy = vi.spyOn(m(), 'importPlugin').mockResolvedValue({
      ok: true,
      value: samplePluginSummary({ id: 'plugin-alpha-2', name: 'alpha-bundle (2)' }),
    });

    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    render(<PartLibraryView kind="block" />);
    fireEvent.click(screen.getByRole('tab', { name: 'Plugins' }));
    await screen.findByTestId('managed-library-plugins');
    fireEvent.click(screen.getByTestId('managed-plugin-import-btn'));

    const candidateRow = await screen.findByTestId('plugin-discovery-candidate');
    fireEvent.click(within(candidateRow).getByRole('button', { name: 'Review' }));

    const select = await screen.findByRole('combobox', { name: 'Shared plugin to re-import' });
    expect(select).toBeTruthy();
    const review = screen.getByRole('button', { name: 'Review shared re-import' }) as HTMLButtonElement;
    expect(review.disabled).toBe(true);
    fireEvent.change(select, { target: { value: 'plugin-alpha' } });
    expect(review.disabled).toBe(false);

    fireEvent.click(screen.getByTestId('plugin-import-confirm-copy'));
    await waitFor(() => {
      expect(importSpy).toHaveBeenCalledWith('/repo/demo', 'cand-alpha', 'alpha-bundle (2)');
    });

    // The next import starts with working buttons.
    await waitFor(() => expect(screen.queryByTestId('managed-plugin-import-dialog')).toBeNull());
    fireEvent.click(screen.getByTestId('managed-plugin-import-btn'));
    const again = await screen.findByTestId('plugin-discovery-candidate');
    expect((within(again).getByRole('button', { name: 'Review' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('holds an editable plugin draft on existing agents so inert constituents can be excluded before atomic save', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({ ok: true, value: [samplePluginSummary()] });
    vi.spyOn(m(), 'getSetup').mockResolvedValue({
      ok: true,
      value: { version: 1, blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
    });
    // Mirror canonical checkSetup: refuse if hook:pre-tool is not excluded.
    const saveSpy = vi.spyOn(m(), 'saveSetup').mockImplementation(async (_p, _id, next) => {
      const sel = next.plugins?.find((pl) => pl.id === 'plugin-alpha');
      if (sel?.enabled && !sel.excludedConstituents.includes('hook:pre-tool')) {
        return { ok: false, code: 'not_permitted', message: 'Hook is inert in Phase 1B.' };
      }
      return {
        ok: true,
        value: { version: 2, ...next },
      };
    });
    vi.spyOn(m(), 'previewSetup').mockImplementation(async (input) => {
      const sel = input.setup.plugins?.find((pl) => pl.id === 'plugin-alpha');
      const excluded = !!sel?.excludedConstituents.includes('hook:pre-tool');
      const blocked = !!sel?.enabled && !excluded;
      return {
        ok: true,
        value: {
          pluginProjection: {
            target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
            executionPlanDigest: { version: 1, algorithm: 'sha256', sha256: '3'.repeat(64) },
            blocked,
            reasons: blocked
              ? [{ code: 'hook_execution_disabled', message: 'Hook is inert in Phase 1B.', affectedItems: ['plugin-alpha:hook:pre-tool'] }]
              : [],
            plugins: sel ? [{ id: 'plugin-alpha', name: 'Alpha Bundle', revision: 1, bundleSha256: 'f'.repeat(64), enabled: sel.enabled, excludedConstituents: sel.excludedConstituents, blocked }] : [],
            constituents: sel ? [
              {
                pluginId: 'plugin-alpha', pluginName: 'Alpha Bundle', pluginRevision: 1,
                constituentKey: 'skill:review', constituentKind: 'skill', constituentAssetId: 'asset-s1',
                constituentRevision: 1, sha256: 'a'.repeat(64),
                target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
                compatibility: 'supported', reasons: [], projection: { destination: '.claude/skills/alpha-review' },
                selected: true, excluded: false, approval: 'not_required', delivery: 'not_materialized', providerLoaded: 'not_confirmed',
              },
            ] : [],
            inertConstituents: sel ? [{
              pluginId: 'plugin-alpha',
              constituentKey: 'hook:pre-tool',
              kind: 'hook',
              excluded,
              reason: 'hook_execution_disabled',
              message: 'Bundled hook is strictly inert in Phase 1B.',
            }] : [],
          },
          antigravityBudget: makeBudgetPreview(120, false).antigravityBudget,
          blocked,
          ...(blocked && { refusalMessage: 'Hook is inert in Phase 1B.' }),
        },
      };
    });

    const agent = { projectPath: '/repo/demo', agentId: 'a1', agentName: 'Ada' };
    render(<ManagedBuilder target={{ kind: 'agent', agent }} tab="plugins" />);

    const toggle = await screen.findByTestId('managed-plugin-toggle-plugin-alpha');
    fireEvent.click(toggle);

    // Toggling ON keeps the local draft without calling saveSetup yet (avoiding immediate checkSetup wipe).
    const inertBox = await screen.findByTestId('managed-plugin-inert-plugin-alpha');
    expect(inertBox.textContent).toContain('Inert in Phase 1');
    expect(saveSpy).not.toHaveBeenCalled();

    // Save button is disabled while the inert hook is not yet excluded.
    const saveBtn = screen.getByTestId('managed-plugins-save') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    // Excluding the inert hook unblocks the live preview and enables atomic save.
    const excludeCheckbox = within(inertBox).getByRole('checkbox', { name: 'Exclude inert hook hook:pre-tool' });
    fireEvent.click(excludeCheckbox);

    await waitFor(() => {
      expect((screen.getByTestId('managed-plugins-save') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(saveSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('managed-plugins-save'));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(saveSpy).toHaveBeenCalledWith('/repo/demo', 'a1', {
        blocks: ['b1'],
        skills: [],
        mcps: ['builtin-mcp-clubhouse'],
        plugins: [{ id: 'plugin-alpha', enabled: true, excludedConstituents: ['hook:pre-tool'] }],
      });
    });
  });

  it('runs live Antigravity UTF-8 budget preview on existing Antigravity agents with zero plugins', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'getSetup').mockResolvedValue({
      ok: true,
      value: { version: 1, blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
    });
    const previewSpy = vi.spyOn(m(), 'previewSetup').mockResolvedValue({
      ok: true,
      value: makeBudgetPreview(24001, true),
    });

    const agent = { projectPath: '/repo/demo', agentId: 'ag-1', agentName: 'Nova', providerId: ANTIGRAVITY_PROVIDER_ID };
    render(<ManagedBuilder target={{ kind: 'agent', agent }} tab="instructions" />);

    const banner = await screen.findByTestId('antigravity-budget-banner');
    expect(banner.textContent).toContain('24,001 / 24,000 bytes (UTF-8)');
    expect(banner.textContent).toContain('Exceeds Antigravity limit by 1 byte');
    expect(previewSpy).toHaveBeenCalledWith({
      setup: { blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
      provider: ANTIGRAVITY_PROVIDER_ID,
      projectPath: '/repo/demo',
      agentId: 'ag-1',
    });
  });

  it('shows live Antigravity 24,000-byte pass vs 24,001-byte refusal before saving a template', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'projectTemplates').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({
      ok: true,
      value: [{
        id: 'tpl-ag',
        name: 'Antigravity Template',
        description: 'Tests byte budget',
        builtin: false,
        usedBy: 0,
        setup: { blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
        settings: { orchestrator: ANTIGRAVITY_PROVIDER_ID },
      }],
    });

    const previewSpy = vi.spyOn(m(), 'previewSetup').mockResolvedValue({
      ok: true,
      value: makeBudgetPreview(24000, false),
    });

    const { unmount } = render(<TemplatesSettingsView />);
    const editBtn = await screen.findByRole('button', { name: 'Edit Antigravity Template' });
    fireEvent.click(editBtn);

    await waitFor(() => {
      const okBanner = screen.getByTestId('template-antigravity-budget');
      expect(okBanner.textContent).toContain('24,000 / 24,000 bytes (UTF-8)');
      expect(okBanner.textContent).toContain('Within limit');
    });
    expect((screen.getByTestId('managed-template-save') as HTMLButtonElement).disabled).toBe(false);
    unmount();

    previewSpy.mockResolvedValue({
      ok: true,
      value: makeBudgetPreview(24001, true),
    });

    render(<TemplatesSettingsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Antigravity Template' }));

    await waitFor(() => {
      const overBanner = screen.getByTestId('template-antigravity-budget');
      expect(overBanner.textContent).toContain('24,001 / 24,000 bytes (UTF-8)');
      expect(overBanner.textContent).toContain('Exceeds Antigravity limit by 1 byte');
    });
    expect(screen.getByTestId('template-antigravity-budget-remediation').textContent).toContain('Clubhouse never cuts text to fit');
    expect((screen.getByTestId('managed-template-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('surfaces projection collision and native preflight refusals cleanly in PreviewPane and save error banner', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'getSetup').mockResolvedValue({
      ok: true,
      value: { version: 2, blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'], plugins: [{ id: 'plugin-alpha', enabled: true, excludedConstituents: [] }] },
    });
    vi.spyOn(m(), 'preview').mockResolvedValue({
      ok: true,
      value: {
        instructions: 'Hello',
        blocks: [],
        skills: [],
        mcps: [],
        missing: [],
        pluginProjection: {
          target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
          executionPlanDigest: { version: 1, algorithm: 'sha256', sha256: '4'.repeat(64) },
          blocked: true,
          reasons: [{
            code: 'skill_folder_collision',
            message: 'Alpha Bundle (skill:review) and Standalone Review both install to review/. Pick one.',
            affectedItems: ['s1', 'plugin-alpha:skill:review'],
          }],
          plugins: [{ id: 'plugin-alpha', name: 'Alpha Bundle', revision: 1, bundleSha256: 'f'.repeat(64), enabled: true, excludedConstituents: [], blocked: true }],
          constituents: [],
          inertConstituents: [],
        },
        nativeInputPreflight: {
          provider: BUILTIN_PROVIDER_IDS[0],
          status: 'refused',
          findings: [{
            provider: BUILTIN_PROVIDER_IDS[0],
            family: 'hooks',
            relativePath: '.claude/settings.json',
            action: 'refused',
            reason: 'Tracked repository hook file cannot be isolated automatically.',
          }],
          isolatedPaths: [],
          refusalMessage: 'Native hook configuration in .claude/settings.json blocks start.',
        },
      },
    });

    const agent = { projectPath: '/repo/demo', agentId: 'a1', agentName: 'Ada', color: 'blue' };
    render(<ManagedBuilder target={{ kind: 'agent', agent }} tab="preview" />);

    const reasons = await screen.findByTestId('managed-projection-reasons');
    expect(reasons.textContent).toContain('both install to review/. Pick one.');

    const preflight = screen.getByTestId('managed-native-preflight');
    expect(preflight.textContent).toContain('Native hook configuration in .claude/settings.json blocks start.');
  });

  it('retains pluginDraft on save failure, clears on Discard, disables inputs while saving, and guards target switch', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({ ok: true, value: [samplePluginSummary()] });
    vi.spyOn(m(), 'getSetup').mockResolvedValue({
      ok: true,
      value: { version: 1, blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
    });
    vi.spyOn(m(), 'previewSetup').mockResolvedValue({
      ok: true,
      value: {
        pluginProjection: {
          target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
          executionPlanDigest: { version: 1, algorithm: 'sha256', sha256: '5'.repeat(64) },
          blocked: false,
          reasons: [],
          plugins: [{ id: 'plugin-alpha', name: 'Alpha Bundle', revision: 1, bundleSha256: 'f'.repeat(64), enabled: true, excludedConstituents: [], blocked: false }],
          constituents: [],
          inertConstituents: [{
            pluginId: 'plugin-alpha',
            constituentKey: 'hook:pre-tool',
            kind: 'hook',
            excluded: false,
            reason: 'hook_execution_disabled',
            message: 'Bundled hook is strictly inert in Phase 1B.',
          }],
        },
        antigravityBudget: makeBudgetPreview(120, false).antigravityBudget,
        blocked: false,
      },
    });

    type SaveResult = { ok: true; value: { version: 2; blocks: string[]; skills: string[]; mcps: string[] } }
      | { ok: false; code: 'not_permitted'; message: string };
    let resolvePending: ((value: SaveResult) => void) | null = null;
    const saveSpy = vi.spyOn(m(), 'saveSetup')
      .mockResolvedValueOnce({ ok: false, code: 'not_permitted', message: 'Save refused by host.' })
      .mockImplementationOnce(() => new Promise<SaveResult>((resolve) => { resolvePending = resolve; }));

    const agentA = { projectPath: '/repo/demo', agentId: 'agent-a', agentName: 'Ada' };
    const agentB = { projectPath: '/repo/demo', agentId: 'agent-b', agentName: 'Grace' };
    const { rerender } = render(<ManagedBuilder target={{ kind: 'agent', agent: agentA }} tab="plugins" />);

    // 1. Toggle ON and fail save -> pluginDraft stays intact and error banner appears.
    fireEvent.click(await screen.findByTestId('managed-plugin-toggle-plugin-alpha'));
    fireEvent.click(await screen.findByTestId('managed-plugins-save'));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('managed-save-failure')).toBeTruthy();
    expect(screen.getByTestId('managed-plugins-draft-actions')).toBeTruthy();

    // 2. Discard clears pluginDraft and hides draft actions.
    fireEvent.click(screen.getByTestId('managed-plugins-discard'));
    expect(screen.queryByTestId('managed-plugins-draft-actions')).toBeNull();

    // 3. Start a deferred save: toggle and exclusion checkbox are disabled while saving.
    fireEvent.click(screen.getByTestId('managed-plugin-toggle-plugin-alpha'));
    await screen.findByTestId('managed-plugin-inert-plugin-alpha');
    fireEvent.click(screen.getByTestId('managed-plugins-save'));

    expect((screen.getByTestId('managed-plugin-toggle-plugin-alpha') as HTMLButtonElement).disabled).toBe(true);
    const inertBox = screen.getByTestId('managed-plugin-inert-plugin-alpha');
    expect((within(inertBox).getByRole('checkbox', { name: 'Exclude inert hook hook:pre-tool' }) as HTMLInputElement).disabled).toBe(true);

    // 4. Switch to agentB while agentA's save is still pending: new target is not stuck saving,
    // and resolving agentA's save later does not wipe agentB's new draft.
    rerender(<ManagedBuilder target={{ kind: 'agent', agent: agentB }} tab="plugins" />);
    const toggleB = await screen.findByTestId('managed-plugin-toggle-plugin-alpha') as HTMLButtonElement;
    expect(toggleB.disabled).toBe(false);

    fireEvent.click(toggleB);
    expect(screen.getByTestId('managed-plugins-draft-actions')).toBeTruthy();

    await act(async () => {
      resolvePending!({ ok: true, value: { version: 2, blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] } });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('managed-plugins-draft-actions')).toBeTruthy();
  });

  it('guards A -> B -> A overlapping saves so stale A1 resolution does not clear savingPlugins while A2 is pending', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({ ok: true, value: [samplePluginSummary()] });
    vi.spyOn(m(), 'getSetup').mockResolvedValue({
      ok: true,
      value: { version: 1, blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
    });
    vi.spyOn(m(), 'previewSetup').mockResolvedValue({
      ok: true,
      value: {
        pluginProjection: {
          target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
          executionPlanDigest: { version: 1, algorithm: 'sha256', sha256: '6'.repeat(64) },
          blocked: false,
          reasons: [],
          plugins: [{ id: 'plugin-alpha', name: 'Alpha Bundle', revision: 1, bundleSha256: 'f'.repeat(64), enabled: true, excludedConstituents: [], blocked: false }],
          constituents: [],
          inertConstituents: [],
        },
        antigravityBudget: makeBudgetPreview(120, false).antigravityBudget,
        blocked: false,
      },
    });

    type SaveOk = { ok: true; value: { version: 2; blocks: string[]; skills: string[]; mcps: string[] } };
    let resolveA1: ((v: SaveOk) => void) | null = null;
    let resolveA2: ((v: SaveOk) => void) | null = null;
    vi.spyOn(m(), 'saveSetup')
      .mockImplementationOnce(() => new Promise<SaveOk>((r) => { resolveA1 = r; }))
      .mockImplementationOnce(() => new Promise<SaveOk>((r) => { resolveA2 = r; }));

    const agentA = { projectPath: '/repo/demo', agentId: 'agent-a', agentName: 'Ada' };
    const agentB = { projectPath: '/repo/demo', agentId: 'agent-b', agentName: 'Grace' };
    const { rerender } = render(<ManagedBuilder target={{ kind: 'agent', agent: agentA }} tab="plugins" />);

    // Start save A1 on A
    fireEvent.click(await screen.findByTestId('managed-plugin-toggle-plugin-alpha'));
    fireEvent.click(await screen.findByTestId('managed-plugins-save'));
    expect((screen.getByTestId('managed-plugin-toggle-plugin-alpha') as HTMLButtonElement).disabled).toBe(true);

    // Switch A -> B -> A while A1 is still pending, then start save A2 on A
    rerender(<ManagedBuilder target={{ kind: 'agent', agent: agentB }} tab="plugins" />);
    await screen.findByTestId('managed-plugin-toggle-plugin-alpha');
    rerender(<ManagedBuilder target={{ kind: 'agent', agent: agentA }} tab="plugins" />);

    const toggleA2 = await screen.findByTestId('managed-plugin-toggle-plugin-alpha') as HTMLButtonElement;
    expect(toggleA2.disabled).toBe(false);
    fireEvent.click(toggleA2);
    fireEvent.click(await screen.findByTestId('managed-plugins-save'));
    expect((screen.getByTestId('managed-plugin-toggle-plugin-alpha') as HTMLButtonElement).disabled).toBe(true);

    // Resolving stale A1 must NOT clear savingPlugins while A2 is still in flight.
    await act(async () => {
      resolveA1!({ ok: true, value: { version: 2, blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] } });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((screen.getByTestId('managed-plugin-toggle-plugin-alpha') as HTMLButtonElement).disabled).toBe(true);

    // Resolving A2 clears savingPlugins cleanly so inputs become enabled again.
    await act(async () => {
      resolveA2!({ ok: true, value: { version: 2, blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] } });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect((screen.getByTestId('managed-plugin-toggle-plugin-alpha') as HTMLButtonElement).disabled).toBe(false);
    });
  });
});


describe('host-only bundled MCP review UI', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('shows blocked digest status, reviews only a host proposal and revokes without offering activation', async () => {
    const detail = samplePluginInspection();
    detail.usedBy = [{ projectPath: '/project', projectName: 'Project', agentId: 'agent', agentName: 'Agent', color: 'blue', running: false }];
    const status: ManagedPluginMcpGovernanceStatus = {
      pluginId: detail.id, constituentKey: 'mcp:linear', digest: 'a'.repeat(64), proposalDigest: null, recordId: null,
      state: 'unapproved', review: 'not_requested', enabled: true, excluded: true,
      route: 'installation_route_disabled', verification: 'unavailable', admission: 'blocked', consent: 'needs_you', routeContractVersion: 1,
    };
    vi.spyOn(m(), 'inspectPlugin').mockResolvedValue({ ok: true, value: detail });
    vi.spyOn(m(), 'onChanged').mockReturnValue(() => {});
    vi.spyOn(m(), 'listPluginMcpGovernance').mockResolvedValue({ ok: true, value: [status] });
    const proposal = { ...status, recordId: 'host-record', proposalDigest: status.digest, state: 'proposed' as const };
    const propose = vi.spyOn(m(), 'proposePluginMcp').mockResolvedValue({ ok: true, value: proposal });
    const review = vi.spyOn(m(), 'reviewPluginMcp').mockResolvedValue({ ok: true, value: { ...proposal, review: 'route_unavailable' } });
    const revoke = vi.spyOn(m(), 'revokePluginMcp').mockResolvedValue({ ok: true, value: { ...proposal, state: 'retired', review: 'revoked' } });
    render(<PluginInspectionDetail plugin={samplePluginSummary()} />);
    const panel = await screen.findByTestId('plugin-mcp-governance');
    const row = await screen.findByTestId('plugin-mcp-status-mcp:linear');
    await waitFor(() => expect(row.textContent).toContain(status.digest));
    expect(panel.textContent).toContain('blocked — installation route disabled');
    expect(row.textContent).toContain('Explicitly excluded');
    expect(panel.textContent).toContain('Needs you');
    expect(within(panel).queryByRole('button', { name: /activate|install|allow/i })).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'Review blocked proposal' }));
    await waitFor(() => expect(review).toHaveBeenCalledWith('/project', 'agent', detail.id, 'mcp:linear', 'host-record', status.digest));
    expect(propose).toHaveBeenCalledWith('/project', 'agent', detail.id, 'mcp:linear');
    await waitFor(() => expect(row.textContent).toContain('route_unavailable'));
    fireEvent.click(within(panel).getByRole('button', { name: 'Revoke proposal' }));
    await waitFor(() => expect(row.textContent).toContain('retired'));
    expect(revoke).toHaveBeenCalledWith('/project', 'agent', detail.id, 'mcp:linear', 'host-record');
  });

  it('shows unavailable evidence as unapproved and never starts a proposal automatically', async () => {
    const detail = samplePluginInspection();
    detail.usedBy = [{ projectPath: '/project', projectName: 'Project', agentId: 'agent', agentName: 'Agent', color: 'blue', running: false }];
    vi.spyOn(m(), 'inspectPlugin').mockResolvedValue({ ok: true, value: detail });
    vi.spyOn(m(), 'onChanged').mockReturnValue(() => {});
    vi.spyOn(m(), 'listPluginMcpGovernance').mockResolvedValue({ ok: false, code: 'failed', message: 'Host evidence is unavailable.' });
    const propose = vi.spyOn(m(), 'proposePluginMcp');
    render(<PluginInspectionDetail plugin={samplePluginSummary()} />);
    const panel = await screen.findByTestId('plugin-mcp-governance');
    await waitFor(() => expect(panel.textContent).toContain('Host evidence is unavailable.'));
    expect((within(panel).getByRole('button', { name: 'Review blocked proposal' }) as HTMLButtonElement).disabled).toBe(true);
    expect(panel.textContent).toContain('unapproved');
    expect(propose).not.toHaveBeenCalled();
  });
});
