import { useEffect, useMemo, useState } from 'react';
import type { ManagedPluginFormat } from '../../../shared/asset-catalog-types';
import type {
  InertManagedPartSummary,
  ManagedPluginConstituentDetail,
  ManagedPluginDiscoveryCandidate,
  ManagedPluginDiscoveryResult,
  ManagedPluginImportPreview,
  ManagedPluginInspection,
} from '../../../shared/managed-agents-types';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { TabList } from '../../components/TabList';
import { formatAgo } from '../agents/states/format';
import { settingsError, settingsHelp, settingsInput } from '../settings/SettingsLayout';
import { errorText, managed, unwrap, useManagedPlugins } from './managedApi';
import { AgentDot, DroppedEnvNote } from './parts-ui';

const GRID = 'grid grid-cols-[minmax(0,1fr)_minmax(0,140px)_minmax(0,140px)] gap-x-4 items-center';

function formatLabel(format: ManagedPluginFormat): string {
  if (format === 'claude-code') return 'Claude Code';
  if (format === 'antigravity') return 'Antigravity';
  return 'Clubhouse / Copilot';
}

function shortDigest(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

function updatedText(updatedAt: string): string {
  const t = Date.parse(updatedAt);
  return Number.isFinite(t) ? formatAgo(t) : '';
}

function ConstituentGroup({ title, items, inert, testId }: {
  title: string;
  items: ManagedPluginConstituentDetail[];
  inert?: boolean;
  testId: string;
}) {
  if (items.length === 0) return null;
  return (
    <div data-testid={testId} className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <h5 className="text-xs font-medium text-ctp-subtext1">{title}</h5>
        {inert ? (
          <span className="px-1.5 py-0.5 rounded text-[11px] bg-ctp-warning/15 text-ctp-warning border border-ctp-warning/30">
            Inert / Not activated in Phase 1
          </span>
        ) : (
          <span className="px-1.5 py-0.5 rounded text-[11px] bg-ctp-success/15 text-ctp-success border border-ctp-success/30">
            Active in Phase 1
          </span>
        )}
      </div>
      <ul className="rounded-md border border-surface-0">
        {items.map((c) => (
          <li key={c.key} data-testid={`plugin-constituent-${c.key}`} className="flex flex-col gap-0.5 px-2.5 py-1.5 border-b border-surface-0 last:border-b-0 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-mono text-ctp-text truncate">{c.key}</span>
              {c.skillName && <span className="text-ctp-overlay1 font-mono truncate">folder: {c.skillName} ({c.fileCount ?? 0} file{c.fileCount === 1 ? '' : 's'})</span>}
              {c.activation && <span className="text-ctp-overlay1">trigger: {c.activation}</span>}
              {c.serverKey && <span className="text-ctp-overlay1 font-mono">server: {c.serverKey} ({c.transport ?? 'stdio'})</span>}
              {c.sourceEvent && <span className="text-ctp-overlay1 font-mono">event: {c.sourceEvent}</span>}
              <span className="ml-auto font-mono text-[11px] text-ctp-overlay1 flex-shrink-0">r{c.revision} · {shortDigest(c.sha256)}</span>
            </div>
            {c.exclusionReason && (
              <p className="text-[11px] text-ctp-warning" data-testid={`plugin-constituent-reason-${c.key}`}>{c.exclusionReason}</p>
            )}
            {c.corrupt && c.corruptMessage && (
              <p className="text-[11px] text-ctp-error">{c.corruptMessage}</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Expandable inspection view for one imported managed plugin (#6004 Phase 1). */
export function PluginInspectionDetail({ plugin }: { plugin: InertManagedPartSummary }) {
  const [detail, setDetail] = useState<ManagedPluginInspection | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void unwrap(managed().inspectPlugin(plugin.id))
      .then((d) => { if (!cancelled) { setDetail(d); setError(null); } })
      .catch((err) => { /* telemetry-exempt: shown in the inspection panel */ if (!cancelled) setError(errorText(err)); });
    return () => { cancelled = true; };
  }, [plugin.id, plugin.revision]);

  if (error) return <p role="alert" className={`${settingsError} px-3 py-2`}>{error}</p>;
  if (!detail) return <p className={`${settingsHelp} px-3 py-2`}>Loading plugin details…</p>;

  const activeSkills = detail.constituents.filter((c) => c.kind === 'skill' && c.phase1Status === 'active');
  const activeRules = detail.constituents.filter((c) => c.kind === 'rule' && c.phase1Status === 'active');
  const inertScopedRules = detail.constituents.filter((c) => c.kind === 'rule' && c.phase1Status === 'inert');
  const inertMcps = detail.constituents.filter((c) => c.kind === 'mcp');
  const inertHooks = detail.constituents.filter((c) => c.kind === 'hook');

  return (
    <div data-testid="managed-plugin-detail" className="flex flex-col gap-3 px-3 pt-1 pb-3">
      {detail.description && <p className="text-xs text-ctp-subtext0">{detail.description}</p>}

      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span data-testid="plugin-immutable-badge" className="px-1.5 py-0.5 rounded bg-surface-1 text-ctp-subtext1 border border-surface-2">
          Immutable snapshot · r{detail.revision}
        </span>
        <span data-testid="plugin-format-badge" className="px-1.5 py-0.5 rounded bg-surface-1 text-ctp-subtext1 border border-surface-2">
          Format: {formatLabel(detail.provenance.format)}
        </span>
        <span className="px-1.5 py-0.5 rounded bg-surface-1 text-ctp-subtext1 border border-surface-2">
          Scope: {detail.scope.kind === 'app' ? 'App library' : `Project (${detail.scope.projectId})`}
        </span>
        {detail.upstreamVersion && (
          <span className="px-1.5 py-0.5 rounded bg-surface-1 text-ctp-subtext1 border border-surface-2">
            v{detail.upstreamVersion}
          </span>
        )}
      </div>

      <dl data-testid="managed-plugin-provenance" className="grid grid-cols-[130px_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        <dt className="text-ctp-overlay1">Source key</dt>
        <dd className="font-mono text-ctp-text truncate">{detail.provenance.sourceKey}</dd>
        <dt className="text-ctp-overlay1">Bundle digest</dt>
        <dd className="font-mono text-ctp-text truncate">{detail.bundleSha256}</dd>
        <dt className="text-ctp-overlay1">Manifest digest</dt>
        <dd className="font-mono text-ctp-text truncate">{detail.provenance.manifestSha256}</dd>
        {detail.provenance.commit && (
          <>
            <dt className="text-ctp-overlay1">Commit</dt>
            <dd className="font-mono text-ctp-text truncate">{detail.provenance.commit}</dd>
          </>
        )}
        {detail.provenance.repositoryUrl && (
          <>
            <dt className="text-ctp-overlay1">Repository</dt>
            <dd className="font-mono text-ctp-text truncate">{detail.provenance.repositoryUrl}</dd>
          </>
        )}
        <dt className="text-ctp-overlay1">Remote capability</dt>
        <dd className="text-ctp-subtext0" data-testid="managed-plugin-remote-capability">
          Metadata read: {detail.remoteCapability.metadataRead} · Remote mutation: {detail.remoteCapability.mutation} (no implicit fallback)
        </dd>
      </dl>

      <div className="flex flex-col gap-2.5" data-testid="managed-plugin-constituents">
        <ConstituentGroup title="Skills" items={activeSkills} testId="plugin-group-skills" />
        <ConstituentGroup title="Always-on rules" items={activeRules} testId="plugin-group-always-rules" />
        <ConstituentGroup title="Scoped rules" items={inertScopedRules} inert testId="plugin-group-scoped-rules" />
        <ConstituentGroup title="Bundled MCPs" items={inertMcps} inert testId="plugin-group-mcps" />
        <ConstituentGroup title="Bundled Hooks" items={inertHooks} inert testId="plugin-group-hooks" />
        {detail.constituents.length === 0 && (
          <p className={settingsHelp}>This plugin snapshot contains no constituents.</p>
        )}
      </div>

      <div>
        <h4 className="text-xs font-medium text-ctp-subtext1 mb-1">Used by</h4>
        {detail.usedBy.length === 0 && detail.templates.length === 0 ? (
          <p className={settingsHelp}>No agent or template selects this plugin yet.</p>
        ) : (
          <ul data-testid="managed-plugin-consumers" className="flex flex-col">
            {detail.usedBy.map((u) => (
              <li key={`${u.projectPath}:${u.agentId}`} className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-x-2.5 items-center py-1.5 border-t border-surface-0 text-[13px]">
                <AgentDot name={u.agentName} color={u.color} />
                <span className="min-w-0 truncate"><span className="text-ctp-text">{u.agentName}</span> <span className="text-xs text-ctp-overlay1">{u.projectName}</span></span>
                <span className="text-xs text-ctp-overlay1">{u.running ? 'Running' : 'Sleeping'}</span>
              </li>
            ))}
            {detail.templates.map((t) => (
              <li key={`template:${t.id}`} className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-x-2.5 items-center py-1.5 border-t border-surface-0 text-[13px]">
                <span aria-hidden />
                <span className="min-w-0 truncate text-ctp-text">{t.name}</span>
                <span className="text-xs text-ctp-overlay1">Template</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/**
 * Discover and import managed plugins from registered project sources (#6004 Phase 1).
 * Imported plugins always land inert and unselected. Re-import into an already-referenced
 * shared plugin is disabled in Phase 1; independent disabled copies are offered instead.
 */
export function PluginImportDialog({ open, projectPath, onClose, onImported }: {
  open: boolean;
  projectPath?: string;
  onClose: () => void;
  onImported: (plugin: InertManagedPartSummary) => void;
}) {
  const [results, setResults] = useState<ManagedPluginDiscoveryResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ projectPath: string; projectName: string; candidate: ManagedPluginDiscoveryCandidate } | null>(null);
  const [preview, setPreview] = useState<ManagedPluginImportPreview | null>(null);
  const [copyName, setCopyName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setResults(null);
    setError(null);
    setSelected(null);
    setPreview(null);
    let cancelled = false;
    void unwrap(managed().discoverPlugins(projectPath))
      .then((r) => { if (!cancelled) setResults(r); })
      .catch((err) => { /* telemetry-exempt: shown in the dialog */ if (!cancelled) setError(errorText(err)); });
    return () => { cancelled = true; };
  }, [open, projectPath]);

  const inspectCandidate = async (projPath: string, projName: string, candidate: ManagedPluginDiscoveryCandidate) => {
    setSelected({ projectPath: projPath, projectName: projName, candidate });
    setPreview(null);
    setError(null);
    setBusy(true);
    try {
      const p = await unwrap(managed().previewPluginImport(projPath, candidate.id));
      setPreview(p);
      setCopyName(p.suggestedName);
    } catch (err) {
      // telemetry-exempt: shown in the dialog
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const commitImport = async () => {
    if (!selected || !copyName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const imported = await unwrap(managed().importPlugin(selected.projectPath, selected.candidate.id, copyName.trim()));
      onImported(imported);
      onClose();
    } catch (err) {
      // telemetry-exempt: shown in the dialog
      setError(errorText(err));
      setBusy(false);
    }
  };

  const hasReferencedMatch = (preview?.matches ?? []).some((m) => m.consumers > 0 || m.templates > 0);
  const totalCandidates = (results ?? []).reduce((sum, r) => sum + r.candidates.length, 0);

  return (
    <Modal
      open={open}
      onClose={onClose}
      busy={busy}
      title={selected ? `Import plugin: ${selected.candidate.nativeName}` : 'Import managed plugins'}
      width="w-[660px] max-w-[calc(100vw-32px)]"
      testId="managed-plugin-import-dialog"
      footer={(dismiss) => selected ? (
        <>
          <Button onClick={() => { setSelected(null); setPreview(null); setError(null); }} disabled={busy}>Back</Button>
          <Button onClick={dismiss} disabled={busy}>Cancel</Button>
          <Button
            kind="primary"
            onClick={() => void commitImport()}
            disabled={busy || !preview || !copyName.trim()}
            data-testid="plugin-import-confirm-copy"
          >
            Import as independent disabled copy
          </Button>
        </>
      ) : (
        <Button onClick={dismiss} disabled={busy}>Close</Button>
      )}
    >
      <div className="flex flex-col gap-3 text-[13px]">
        {!selected && (
          <>
            <p className="text-xs text-ctp-subtext0">
              Scans registered project folders for Claude Code, Antigravity, and Clubhouse/Copilot plugin bundles.
              Imported plugins always land inert and unselected; no script, hook, or MCP runs during import.
            </p>
            {results === null && !error && <p className={settingsHelp}>Discovering plugins…</p>}
            {results !== null && totalCandidates === 0 && (
              <p className={settingsHelp} data-testid="plugin-import-empty">
                No plugin bundles were found in your registered projects.
              </p>
            )}
            {results?.map((proj) => proj.candidates.length > 0 && (
              <div key={proj.projectId} className="flex flex-col gap-1.5" data-testid="plugin-discovery-project">
                <h4 className="text-xs font-medium text-ctp-subtext1">{proj.projectName}</h4>
                <ul className="rounded-md border border-surface-0">
                  {proj.candidates.map((c) => (
                    <li key={c.id} data-testid="plugin-discovery-candidate" className="flex items-center gap-2.5 px-2.5 py-2 border-b border-surface-0 last:border-b-0">
                      <div className="flex-1 min-w-0">
                        <div className="text-[13px] text-ctp-text truncate">{c.nativeName}</div>
                        <div className="text-xs text-ctp-overlay1">
                          {formatLabel(c.format)}
                          {c.state === 'refused' && c.problem ? ` · Refused: ${c.problem}` : ''}
                        </div>
                      </div>
                      {c.state === 'available' ? (
                        <Button onClick={() => void inspectCandidate(proj.projectPath, proj.projectName, c)} disabled={busy}>
                          Review
                        </Button>
                      ) : (
                        <span className="text-xs text-ctp-error">Refused</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </>
        )}

        {selected && !preview && !error && <p className={settingsHelp}>Reading plugin snapshot…</p>}

        {selected && preview && (
          <div className="flex flex-col gap-3" data-testid="plugin-import-preview">
            <p className="text-xs text-ctp-subtext0">{preview.note}</p>
            <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
              <dt className="text-ctp-overlay1">Source format</dt>
              <dd className="text-ctp-text">{formatLabel(preview.provenance.format)}</dd>
              <dt className="text-ctp-overlay1">Bundle digest</dt>
              <dd className="font-mono text-ctp-text truncate">{preview.bundleSha256}</dd>
              <dt className="text-ctp-overlay1">Constituents</dt>
              <dd className="text-ctp-text">
                {preview.constituents.length === 0
                  ? 'None'
                  : preview.constituents.map((c) => `${c.key} (${c.kind})`).join(', ')}
              </dd>
            </dl>

            <DroppedEnvNote names={preview.droppedEnvValues} testId="plugin-import-dropped-env" />

            {preview.matches.length > 0 && (
              <div
                data-testid="plugin-reimport-guard"
                className="rounded-md border border-ctp-warning/40 bg-ctp-warning/10 p-2.5 flex flex-col gap-1.5 text-xs"
              >
                <div className="font-medium text-ctp-warning">
                  Matching library plugin{preview.matches.length === 1 ? '' : 's'} found
                </div>
                <p className="text-ctp-subtext1">
                  {hasReferencedMatch
                    ? 'Re-importing into an already-referenced shared plugin is disabled in Phase 1. Shared plugin re-import and consumer update review arrive in Phase 2. Import an independent disabled copy instead.'
                    : 'Re-importing into a shared plugin is disabled in Phase 1 (shared re-import arrives in Phase 2). Import an independent disabled copy instead.'}
                </p>
                <label className="flex items-center gap-2 text-ctp-overlay1 cursor-not-allowed">
                  <input type="radio" name="plugin-import-mode" disabled checked={false} readOnly />
                  <span>Re-import into shared plugin (available in Phase 2)</span>
                </label>
                <label className="flex items-center gap-2 text-ctp-text">
                  <input type="radio" name="plugin-import-mode" checked readOnly />
                  <span>Import as independent disabled copy</span>
                </label>
              </div>
            )}

            <label className="flex flex-col gap-1 text-xs text-ctp-subtext1">
              Library name (independent disabled copy)
              <input
                className={settingsInput}
                value={copyName}
                onChange={(e) => setCopyName(e.target.value)}
                aria-label="Plugin copy name"
                data-testid="plugin-import-copy-name"
                disabled={busy}
              />
            </label>
          </div>
        )}

        {error && <p role="alert" className={settingsError}>{error}</p>}
      </div>
    </Modal>
  );
}

/** Tab switcher between a part kind and imported managed plugins in PartLibraryView (#6004). */
export function PartLibraryTabs({ value, partsLabel, tabsId, onChange }: {
  value: 'parts' | 'plugins';
  partsLabel: string;
  tabsId: string;
  onChange: (next: 'parts' | 'plugins') => void;
}) {
  return (
    <TabList<'parts' | 'plugins'>
      label="Library section"
      idPrefix={tabsId}
      value={value}
      options={[
        { id: 'parts', label: partsLabel },
        { id: 'plugins', label: 'Plugins' },
      ]}
      onChange={onChange}
      className="flex items-center gap-0.5 mt-3 mb-2 border-b border-surface-0"
      tabClassName={(isSelected) => `h-8 px-2.5 -mb-px border-b-2 text-xs cursor-pointer focus-ring ${isSelected ? 'border-ctp-text text-ctp-text' : 'border-transparent text-ctp-subtext0 hover:text-ctp-text'}`}
    />
  );
}

/**
 * Plugins tab inside Managed Parts Library (#6004 Phase 1).
 * Displays imported managed plugins, their immutable snapshot & provenance inspection,
 * active vs inert Phase 1 constituents, and the inert import dialog.
 */
export function PluginLibrarySection({ onImportOpenChange }: { onImportOpenChange?: (open: boolean) => void } = {}) {
  const { value: plugins, error, reload } = useManagedPlugins(true);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const openImport = (next: boolean) => {
    setImporting(next);
    onImportOpenChange?.(next);
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (plugins ?? []).filter((p) => !q || p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q));
  }, [plugins, query]);

  return (
    <div data-testid="managed-library-plugins" className="flex flex-col">
      <div className="flex items-center gap-2 flex-wrap mt-2 mb-2">
        <input
          className={`${settingsInput} w-[220px] max-w-full`}
          placeholder="Search plugins"
          aria-label="Search plugins"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="text-xs text-ctp-overlay1">
          Phase 1 delivers skills and always-on rules. Scoped rules, bundled MCPs, and hooks stay inert.
        </span>
        <Button kind="primary" className="ml-auto" onClick={() => openImport(true)} data-testid="managed-plugin-import-btn">
          Import plugin
        </Button>
      </div>
      {error && <p role="alert" className={`${settingsError} mb-2`}>{error}</p>}
      <div className={`${GRID} px-3 pb-1 text-xs text-ctp-overlay1`} aria-hidden>
        <span>Name</span><span>Used by</span><span>Updated</span>
      </div>
      <ul className="border-t border-surface-0" data-testid="managed-plugin-rows">
        {plugins === null && !error && <li className={`${settingsHelp} px-3 py-3`}>Loading…</li>}
        {shown.map((p) => {
          const open = selected === p.id;
          const constituentCount = p.projection.kind === 'plugin' ? p.projection.constituents.length : 0;
          return (
            <li key={p.id} className={`border-b border-surface-0 ${open ? 'bg-ctp-mantle' : ''}`} data-testid="managed-plugin-row">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setSelected(open ? null : p.id)}
                className={`${GRID} w-full px-3 py-2 text-left cursor-pointer hover:bg-surface-0/60`}
              >
                <span className="min-w-0">
                  <span className="block text-[13px] text-ctp-text truncate">{p.name}</span>
                  <span className="block text-xs text-ctp-overlay1 truncate">
                    Immutable snapshot · {constituentCount} constituent{constituentCount === 1 ? '' : 's'} · {p.preview}
                  </span>
                </span>
                <span className="text-xs text-ctp-overlay1 truncate">
                  {p.usedBy.length === 0 ? 'No agents' : `${p.usedBy.length} agent${p.usedBy.length === 1 ? '' : 's'}`}
                </span>
                <span className="text-xs text-ctp-overlay1 truncate">{updatedText(p.updatedAt)}</span>
              </button>
              {open && <PluginInspectionDetail plugin={p} />}
            </li>
          );
        })}
        {plugins !== null && shown.length === 0 && (
          <li className={`${settingsHelp} px-3 py-3`}>
            {plugins.length === 0
              ? 'No managed plugins imported yet. Use Import plugin to bring in a Claude Code, Antigravity, or Clubhouse/Copilot bundle.'
              : 'Nothing matches.'}
          </li>
        )}
      </ul>
      <PluginImportDialog
        open={importing}
        onClose={() => openImport(false)}
        onImported={(imported) => {
          setSelected(imported.id);
          reload();
        }}
      />
    </div>
  );
}
