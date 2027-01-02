import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AntigravityByteBudgetPreview,
  InertManagedPartSummary,
  ManagedNativeInputPreflightReport,
  ManagedPluginProjectionSummary,
  ManagedPluginSelection,
} from '../../../shared/managed-agents-types';
import { BUILTIN_PROVIDER_IDS } from '../../../shared/providers/descriptors';
import {
  AntigravityBudgetBanner,
  PluginProjectionDiagnostics,
  PluginSelectionSection,
  ProjectionProblems,
} from './PluginBuilderSection';

const m = () => window.clubhouse.managed;

function makeBudget(overrides: Partial<AntigravityByteBudgetPreview> = {}): AntigravityByteBudgetPreview {
  const bytes = overrides.bytes ?? 12_345;
  const maxBytes = overrides.maxBytes ?? 24_000;
  return {
    file: 'AGENTS.md',
    bytes,
    maxBytes,
    remainingBytes: maxBytes - bytes,
    fits: bytes <= maxBytes,
    estimated: false,
    status: bytes <= maxBytes ? 'within_per_file_limit_aggregate_unverified' : 'exceeds_per_file_limit',
    contributions: [],
    ...overrides,
  };
}

function makeProjection(overrides: Partial<ManagedPluginProjectionSummary> = {}): ManagedPluginProjectionSummary {
  return {
    target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
    executionPlanDigest: { version: 1, algorithm: 'sha256', sha256: 'a'.repeat(64) },
    blocked: false,
    reasons: [],
    plugins: [],
    constituents: [],
    inertConstituents: [],
    ...overrides,
  };
}

function makePlugin(overrides: Partial<InertManagedPartSummary> = {}): InertManagedPartSummary {
  return {
    id: 'plugin-alpha',
    kind: 'plugin',
    name: 'Alpha Bundle',
    description: 'Shared team plugin',
    builtin: false,
    revision: 2,
    updatedAt: '2026-12-20T12:00:00.000Z',
    usedBy: [],
    templates: [],
    preview: 'Managed plugin',
    projection: {
      kind: 'plugin',
      scope: { kind: 'app' },
      constituents: [
        { key: 'skill:review', kind: 'skill', assetId: 'asset-s1', revision: 1, sha256: 'a'.repeat(64) },
        { key: 'rule:style', kind: 'rule', assetId: 'asset-r1', revision: 1, sha256: 'b'.repeat(64) },
      ],
      bundleSha256: 'f'.repeat(64),
    },
    inert: true,
    activation: 'skills_and_always_on_rules_only',
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(cleanup);

describe('AntigravityBudgetBanner', () => {
  it('renders nothing when budget is undefined', () => {
    const { container } = render(<AntigravityBudgetBanner budget={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders a status banner with formatted counts and contributions when within limit', () => {
    render(
      <AntigravityBudgetBanner
        testId="custom-budget"
        budget={makeBudget({
          bytes: 12_345,
          estimated: true,
          contributions: [
            { source: 'block', id: 'b1', name: 'Identity', bytes: 1_200 },
            { source: 'plugin_rule', id: 'r1', name: 'Style rule', bytes: 11_145 },
          ],
        })}
      />,
    );

    const banner = screen.getByTestId('custom-budget');
    expect(banner).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('custom-budget-count')).toHaveTextContent('12,345 / 24,000 bytes (UTF-8)');
    expect(banner).toHaveTextContent('Antigravity instruction budget (AGENTS.md)');
    expect(banner).toHaveTextContent('Within limit');
    expect(banner).toHaveTextContent('(template estimate; wildcards expand per agent)');
    expect(banner).toHaveTextContent('Identity: 1,200 B');
    expect(banner).toHaveTextContent('Style rule: 11,145 B');
    expect(screen.queryByTestId('custom-budget-remediation')).not.toBeInTheDocument();
  });

  it.each([
    [24_001, 'Exceeds Antigravity limit by 1 byte'],
    [24_250, 'Exceeds Antigravity limit by 250 bytes'],
  ])('renders an alert banner with remediation copy when over limit (%i bytes)', (bytes, expectedBadge) => {
    render(<AntigravityBudgetBanner budget={makeBudget({ bytes })} />);

    const banner = screen.getByTestId('antigravity-budget-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent(expectedBadge);
    expect(screen.getByTestId('antigravity-budget-banner-remediation')).toHaveTextContent(
      'Saving or creating is refused while over 24,000 UTF-8 bytes.',
    );
    expect(screen.getByTestId('antigravity-budget-banner-remediation')).toHaveTextContent(
      'Clubhouse never cuts text to fit.',
    );
  });
});

describe('PluginProjectionDiagnostics', () => {
  it('renders nothing when there are no projection reasons or native preflight findings', () => {
    const { container } = render(
      <PluginProjectionDiagnostics
        projection={makeProjection()}
        nativePreflight={{ provider: BUILTIN_PROVIDER_IDS[0], status: 'clean', findings: [], isolatedPaths: [] }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders projection reasons and refused native preflight findings as alerts', () => {
    const projection = makeProjection({
      blocked: true,
      reasons: [
        { code: 'hook_execution_disabled', message: 'Hook is inert in Phase 1.', affectedItems: ['hook:pre'] },
        { code: 'bundled_mcp_disabled', message: 'Bundled MCP is disabled.', affectedItems: ['mcp:linear'] },
      ],
    });
    const nativePreflight: ManagedNativeInputPreflightReport = {
      provider: BUILTIN_PROVIDER_IDS[0],
      status: 'refused',
      refusalMessage: 'Tracked hooks file blocks launch.',
      isolatedPaths: [],
      findings: [
        {
          provider: BUILTIN_PROVIDER_IDS[0],
          family: 'hooks',
          relativePath: '.claude/settings.json',
          action: 'refused',
          reason: 'Cannot isolate tracked repository file.',
        },
      ],
    };

    render(<PluginProjectionDiagnostics projection={projection} nativePreflight={nativePreflight} />);

    const reasons = screen.getByTestId('managed-projection-reasons');
    expect(reasons).toHaveAttribute('role', 'alert');
    expect(reasons).toHaveTextContent('Projection blocked (2)');
    expect(reasons).toHaveTextContent('Hook is inert in Phase 1.');
    expect(reasons).toHaveTextContent('Bundled MCP is disabled.');

    const preflight = screen.getByTestId('managed-native-preflight');
    expect(preflight).toHaveAttribute('role', 'alert');
    expect(preflight).toHaveTextContent('Native workspace files (refused)');
    expect(preflight).toHaveTextContent('Tracked hooks file blocks launch.');
    expect(preflight).toHaveTextContent('.claude/settings.json (refused): Cannot isolate tracked repository file.');
  });

  it('renders isolated native preflight findings with role status', () => {
    const nativePreflight: ManagedNativeInputPreflightReport = {
      provider: BUILTIN_PROVIDER_IDS[0],
      status: 'isolated',
      isolatedPaths: ['.mcp.json'],
      findings: [
        {
          provider: BUILTIN_PROVIDER_IDS[0],
          family: 'mcp',
          relativePath: '.mcp.json',
          action: 'isolated',
          reason: 'Isolated automatically for this session.',
        },
      ],
    };

    render(<PluginProjectionDiagnostics nativePreflight={nativePreflight} />);
    const preflight = screen.getByTestId('managed-native-preflight');
    expect(preflight).toHaveAttribute('role', 'status');
    expect(preflight).toHaveTextContent('Native workspace files (isolated)');
    expect(preflight).toHaveTextContent('.mcp.json (isolated): Isolated automatically for this session.');
  });
});

describe('ProjectionProblems', () => {
  it('renders budget only when showBudget is true and diagnostics only when value is blocked', () => {
    const projectionValue = {
      pluginProjection: makeProjection({
        blocked: true,
        reasons: [{ code: 'missing_plugin', message: 'Plugin missing from catalog.', affectedItems: ['p1'] }],
      }),
      antigravityBudget: makeBudget({ bytes: 24_500 }),
      blocked: true,
    };

    const { rerender } = render(
      <ProjectionProblems
        projection={{ value: projectionValue, showBudget: false, blocked: true }}
        className="mt-3"
        testId="proj-budget"
      />,
    );

    expect(screen.queryByTestId('proj-budget')).not.toBeInTheDocument();
    expect(screen.getByTestId('managed-projection-reasons')).toHaveTextContent('Plugin missing from catalog.');

    rerender(
      <ProjectionProblems
        projection={{ value: { ...projectionValue, blocked: false }, showBudget: true, blocked: false }}
        className="mt-3"
        testId="proj-budget"
      />,
    );

    expect(screen.getByTestId('proj-budget')).toBeInTheDocument();
    expect(screen.queryByTestId('managed-projection-reasons')).not.toBeInTheDocument();
  });
});

describe('PluginSelectionSection', () => {
  it('shows loading state while plugins are fetched and empty notice when none are imported', async () => {
    let resolvePlugins!: (v: { ok: true; value: InertManagedPartSummary[] }) => void;
    vi.spyOn(m(), 'listPlugins').mockReturnValue(new Promise((r) => { resolvePlugins = r; }));

    render(<PluginSelectionSection selections={[]} onChange={vi.fn()} />);
    expect(screen.getByText('Loading plugins…')).toBeInTheDocument();

    await act(async () => { resolvePlugins({ ok: true, value: [] }); });
    expect(await screen.findByTestId('managed-plugins-empty')).toHaveTextContent(
      'No managed plugins imported yet. Import one from Settings › Agent parts › Plugins.',
    );
    expect(screen.queryByText('Loading plugins…')).not.toBeInTheDocument();
  });

  it('shows an error alert when loading plugins fails', async () => {
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({
      ok: false,
      code: 'failed',
      message: 'Catalog could not be read.',
    });

    render(<PluginSelectionSection selections={[]} onChange={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Catalog could not be read.');
    expect(screen.queryByText('Loading plugins…')).not.toBeInTheDocument();
    expect(screen.queryByTestId('managed-plugins-empty')).not.toBeInTheDocument();
  });

  it('toggles plugins on and off, preserving existing exclusions when re-enabling a disabled selection', async () => {
    const alpha = makePlugin({ id: 'plugin-alpha', name: 'Alpha Bundle', revision: 2 });
    const beta = makePlugin({
      id: 'plugin-beta',
      name: 'Beta Single',
      revision: 1,
      projection: {
        kind: 'plugin',
        scope: { kind: 'app' },
        constituents: [{ key: 'skill:only', kind: 'skill', assetId: 'asset-s2', revision: 1, sha256: 'c'.repeat(64) }],
        bundleSha256: 'e'.repeat(64),
      },
    });
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({ ok: true, value: [alpha, beta] });

    const onChange = vi.fn();
    const initialSelections: ManagedPluginSelection[] = [
      { id: 'plugin-beta', enabled: false, excludedConstituents: ['hook:keep-me'] },
    ];
    const { rerender } = render(<PluginSelectionSection selections={initialSelections} onChange={onChange} />);

    const alphaItem = await screen.findByTestId('managed-plugin-item-plugin-alpha');
    expect(alphaItem).toHaveTextContent('2 constituents · immutable snapshot r2');
    const betaItem = screen.getByTestId('managed-plugin-item-plugin-beta');
    expect(betaItem).toHaveTextContent('1 constituent · immutable snapshot r1');

    // Enabling an unselected plugin appends a fresh selection
    fireEvent.click(screen.getByTestId('managed-plugin-toggle-plugin-alpha'));
    expect(onChange).toHaveBeenLastCalledWith([
      { id: 'plugin-beta', enabled: false, excludedConstituents: ['hook:keep-me'] },
      { id: 'plugin-alpha', enabled: true, excludedConstituents: [] },
    ]);

    // Enabling a previously disabled selection flips enabled while retaining excludedConstituents
    fireEvent.click(screen.getByTestId('managed-plugin-toggle-plugin-beta'));
    expect(onChange).toHaveBeenLastCalledWith([
      { id: 'plugin-beta', enabled: true, excludedConstituents: ['hook:keep-me'] },
    ]);

    // Disabling an enabled plugin removes it from selections
    rerender(
      <PluginSelectionSection
        selections={[{ id: 'plugin-alpha', enabled: true, excludedConstituents: [] }]}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByTestId('managed-plugin-toggle-plugin-alpha'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('displays active skill/rule counts and inert constituent exclusion controls with MCP block notice', async () => {
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({ ok: true, value: [makePlugin()] });
    const projection = makeProjection({
      constituents: [
        {
          pluginId: 'plugin-alpha', pluginName: 'Alpha Bundle', pluginRevision: 2,
          constituentKey: 'skill:review', constituentKind: 'skill', constituentAssetId: 'a1',
          constituentRevision: 1, sha256: '1'.repeat(64),
          target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
          compatibility: 'supported', reasons: [], projection: { destination: '.claude/skills/review' },
          selected: true, excluded: false, approval: 'not_required', delivery: 'not_materialized', providerLoaded: 'not_confirmed',
        },
        {
          pluginId: 'plugin-alpha', pluginName: 'Alpha Bundle', pluginRevision: 2,
          constituentKey: 'rule:style', constituentKind: 'rule', constituentAssetId: 'a2',
          constituentRevision: 1, sha256: '2'.repeat(64),
          target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
          compatibility: 'supported', reasons: [], projection: {},
          selected: true, excluded: false, approval: 'not_required', delivery: 'not_materialized', providerLoaded: 'not_confirmed',
        },
        {
          pluginId: 'plugin-alpha', pluginName: 'Alpha Bundle', pluginRevision: 2,
          constituentKey: 'rule:extra', constituentKind: 'rule', constituentAssetId: 'a3',
          constituentRevision: 1, sha256: '3'.repeat(64),
          target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
          compatibility: 'unsupported', reasons: [], projection: {},
          selected: true, excluded: false, approval: 'not_required', delivery: 'not_materialized', providerLoaded: 'not_confirmed',
        },
      ],
      inertConstituents: [
        {
          pluginId: 'plugin-alpha',
          constituentKey: 'mcp:linear',
          kind: 'mcp',
          excluded: false,
          reason: 'bundled_mcp_disabled',
          message: 'Bundled MCP servers are not activated in Phase 1.',
        },
        {
          pluginId: 'plugin-alpha',
          constituentKey: 'hook:pre-tool',
          kind: 'hook',
          excluded: true,
          reason: 'hook_execution_disabled',
          message: 'Hooks are inert in Phase 1.',
        },
      ],
    });

    const onChange = vi.fn();
    render(
      <PluginSelectionSection
        selections={[{ id: 'plugin-alpha', enabled: true, excludedConstituents: ['hook:pre-tool'] }]}
        onChange={onChange}
        projection={projection}
        showAntigravityBudget
        antigravityBudget={makeBudget({ bytes: 500 })}
      />,
    );

    expect(screen.getByTestId('antigravity-budget-banner')).toBeInTheDocument();

    const item = await screen.findByTestId('managed-plugin-item-plugin-alpha');
    expect(item).toHaveTextContent('Active in Phase 1: 1 skill, 1 always-on rule');

    const inertBox = screen.getByTestId('managed-plugin-inert-plugin-alpha');
    expect(inertBox).toHaveTextContent('Inert in Phase 1 (2 constituents not activated)');
    expect(inertBox).toHaveTextContent('Inert mcp');
    expect(inertBox).toHaveTextContent('Blocked — installation route disabled.');
    expect(inertBox).toHaveTextContent('Inert hook');

    const mcpCheckbox = within(inertBox).getByRole('checkbox', { name: 'Exclude inert mcp mcp:linear' });
    const hookCheckbox = within(inertBox).getByRole('checkbox', { name: 'Exclude inert hook hook:pre-tool' });
    expect(mcpCheckbox).not.toBeChecked();
    expect(hookCheckbox).toBeChecked();

    // Check MCP exclusion
    fireEvent.click(mcpCheckbox);
    expect(onChange).toHaveBeenLastCalledWith([
      { id: 'plugin-alpha', enabled: true, excludedConstituents: ['hook:pre-tool', 'mcp:linear'] },
    ]);

    // Uncheck hook exclusion
    fireEvent.click(hookCheckbox);
    expect(onChange).toHaveBeenLastCalledWith([
      { id: 'plugin-alpha', enabled: true, excludedConstituents: [] },
    ]);
  });

  it('manages draft save/discard actions, blocked canSave, and saving disabled states', async () => {
    vi.spyOn(m(), 'listPlugins').mockResolvedValue({ ok: true, value: [makePlugin()] });
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    const projection = makeProjection({
      inertConstituents: [{
        pluginId: 'plugin-alpha',
        constituentKey: 'rule:scoped',
        kind: 'rule',
        excluded: false,
        reason: 'scoped_rule_unsupported',
        message: 'Scoped rules are inert.',
      }],
    });
    const selections: ManagedPluginSelection[] = [
      { id: 'plugin-alpha', enabled: true, excludedConstituents: [] },
    ];

    const { rerender } = render(
      <PluginSelectionSection
        selections={selections}
        onChange={vi.fn()}
        projection={projection}
        draftDirty={false}
        onSave={onSave}
        onDiscard={onDiscard}
      />,
    );

    await screen.findByTestId('managed-plugin-item-plugin-alpha');
    expect(screen.queryByTestId('managed-plugins-draft-actions')).not.toBeInTheDocument();

    // Dirty + blocked (canSave = false)
    rerender(
      <PluginSelectionSection
        selections={selections}
        onChange={vi.fn()}
        projection={projection}
        draftDirty
        canSave={false}
        onSave={onSave}
        onDiscard={onDiscard}
      />,
    );
    expect(screen.getByTestId('managed-plugins-save')).toBeDisabled();
    expect(screen.getByTestId('managed-plugins-draft-actions')).toHaveTextContent('Resolve blocked items above before saving.');
    fireEvent.click(screen.getByTestId('managed-plugins-discard'));
    expect(onDiscard).toHaveBeenCalledTimes(1);

    // Dirty + unblocked (canSave = true)
    rerender(
      <PluginSelectionSection
        selections={selections}
        onChange={vi.fn()}
        projection={projection}
        draftDirty
        canSave
        onSave={onSave}
        onDiscard={onDiscard}
      />,
    );
    expect(screen.getByTestId('managed-plugins-save')).toBeEnabled();
    expect(screen.getByTestId('managed-plugins-draft-actions')).toHaveTextContent('Unsaved plugin selection changes.');
    fireEvent.click(screen.getByTestId('managed-plugins-save'));
    expect(onSave).toHaveBeenCalledTimes(1);

    // Saving state disables toggles, exclusion checkboxes, and action buttons
    rerender(
      <PluginSelectionSection
        selections={selections}
        onChange={vi.fn()}
        projection={projection}
        draftDirty
        saving
        canSave
        onSave={onSave}
        onDiscard={onDiscard}
      />,
    );
    expect(screen.getByTestId('managed-plugin-toggle-plugin-alpha')).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Exclude inert rule rule:scoped' })).toBeDisabled();
    expect(screen.getByTestId('managed-plugins-save')).toBeDisabled();
    expect(screen.getByTestId('managed-plugins-save')).toHaveTextContent('Saving…');
    expect(screen.getByTestId('managed-plugins-discard')).toBeDisabled();
  });
});
