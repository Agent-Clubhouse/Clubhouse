import { PluginHookReviewPanel } from './PluginHookReviewPanel';
import { useEffect, useMemo, useState } from 'react';
import type { ManagedPluginFormat } from '../../../shared/asset-catalog-types';
import type {
  InertManagedPartSummary,
  ManagedPluginConstituentDetail,
  ManagedPluginDiscoveryCandidate,
  ManagedPluginDiscoveryResult,
  ManagedPluginImportPreview,
  ManagedPluginInspection,
  ManagedPluginMcpGovernanceStatus,
  ManagedPluginImpactPreview,
  ManagedPluginForkTarget,
  ManagedPluginLifecycleRequest,
} from '../../../shared/managed-agents-types';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { TabList } from '../../components/TabList';
import { formatAgo } from '../agents/states/format';
import { settingsError, settingsHelp, settingsInput } from '../settings/SettingsLayout';
import { errorText, managed, unwrap, useManagedPlugins } from './managedApi';
import { PluginImpactDialog } from './ImpactDialog';
import { AgentDot, DroppedEnvNote } from './parts-ui';

const GRID = 'grid grid-cols-[minmax(0,1fr)_minmax(0,140px)_minmax(0,140px)] gap-x-4 items-center';

function formatLabel(format: ManagedPluginFormat): string {
  // An import format, not a provider id: `antigravity` has no descriptor.
  if (format === 'antigravity') return 'Antigravity';
  return providerDescriptor(format)?.displayName ?? 'Clubhouse / Copilot';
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
          <span className="px-1.5 py-0.5 rounded text-xs bg-ctp-warning/15 text-ctp-warning border border-ctp-warning/30">
            {items.every(item => item.kind === 'mcp') ? 'Blocked — installation route disabled' : 'Inert / Not activated in Phase 1'}
          </span>
        ) : (
          <span className="px-1.5 py-0.5 rounded text-xs bg-ctp-success/15 text-ctp-success border border-ctp-success/30">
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
              <span className="ml-auto font-mono text-xs text-ctp-overlay1 flex-shrink-0">r{c.revision} · {shortDigest(c.sha256)}</span>
            </div>
            {c.exclusionReason && (
              <p className="text-xs text-ctp-warning" data-testid={`plugin-constituent-reason-${c.key}`}>{c.exclusionReason}</p>
            )}
            {c.corrupt && c.corruptMessage && (
              <p className="text-xs text-ctp-error">{c.corruptMessage}</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Expandable inspection view for one imported managed plugin (#6004 Phase 1). */
export function PluginInspectionDetail({ plugin, onKeepMine }: { plugin: InertManagedPartSummary; onKeepMine?: (target: ManagedPluginForkTarget, name: string) => void }) {
  const [detail, setDetail] = useState<ManagedPluginInspection | null>(null);
  const [ownerIndex, setOwnerIndex] = useState(0);
  const [governance, setGovernance] = useState<ManagedPluginMcpGovernanceStatus[]>([]);
  const [governanceError, setGovernanceError] = useState<string | null>(null);
  const [governanceBusy, setGovernanceBusy] = useState(false);
  const owner = detail?.usedBy[ownerIndex];
  const ownerProjectPath = owner?.projectPath, ownerAgentId = owner?.agentId;

  useEffect(() => {
    let cancelled = false;
    setGovernance([]); setGovernanceError(null);
    if (!ownerProjectPath || !ownerAgentId) return;
    const refresh = () => {
      void unwrap(managed().listPluginMcpGovernance(ownerProjectPath, ownerAgentId))
        .then(rows => { if (!cancelled) { setGovernance(rows.filter(row => row.pluginId === plugin.id)); setGovernanceError(null); } })
        .catch(err => { /* telemetry-exempt: shown in the governance review */ if (!cancelled) { setGovernance([]); setGovernanceError(errorText(err)); } });
    };
    refresh();
    const unsubscribe = managed().onChanged(refresh);
    return () => { cancelled = true; unsubscribe(); };
  }, [ownerProjectPath, ownerAgentId, plugin.id, plugin.revision]);

  const updateGovernance = async (key: string, revoke: boolean) => {
    if (!ownerProjectPath || !ownerAgentId) return;
    setGovernanceBusy(true); setGovernanceError(null);
    try {
      const prior = governance.find(row => row.constituentKey === key);
      let next: ManagedPluginMcpGovernanceStatus;
      if (revoke && prior?.recordId) {
        next = await unwrap(managed().revokePluginMcp(ownerProjectPath, ownerAgentId, plugin.id, key, prior.recordId));
      } else {
        const proposal = await unwrap(managed().proposePluginMcp(ownerProjectPath, ownerAgentId, plugin.id, key));
        if (!proposal.recordId) throw new Error('The host did not issue a proposal.');
        next = await unwrap(managed().reviewPluginMcp(ownerProjectPath, ownerAgentId, plugin.id, key, proposal.recordId, proposal.digest));
      }
      setGovernance(rows => [...rows.filter(row => row.constituentKey !== key), next]);
    } catch (err) { /* telemetry-exempt: shown in the governance review */ setGovernanceError(errorText(err)); }
    finally { setGovernanceBusy(false); }
  };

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
      {ownerProjectPath && ownerAgentId && <PluginHookReviewPanel projectPath={ownerProjectPath} agentId={ownerAgentId} pluginId={plugin.id} disabled={governanceBusy} />}
      {detail.description && <p className="text-xs text-ctp-subtext0">{detail.description}</p>}

      <div className="flex flex-wrap items-center gap-1.5 text-xs">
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
        {inertMcps.length > 0 && <div className="rounded border border-ctp-warning/30 p-2.5 flex flex-col gap-2 text-xs" data-testid="plugin-mcp-governance">
          <p className="text-ctp-warning">Bundled MCPs: blocked — installation route disabled.</p>
          <p>Host-only proposals never activate an MCP. Any future eligible route requires human consent in Needs you. Allow and review tokens cannot bypass that consent.</p>
          <p>Copies, templates and provider moves carry definitions only; approval records stay with their host, owner and session.</p>
          {detail.usedBy.length > 0 ? <label>Review for agent
            <select aria-label="Bundled MCP review agent" value={ownerIndex} disabled={governanceBusy} onChange={event => setOwnerIndex(Number(event.target.value))} className={settingsInput}>
              {detail.usedBy.map((consumer, index) => <option key={`${consumer.projectPath}:${consumer.agentId}`} value={index}>{consumer.agentName} · {consumer.projectName}</option>)}
            </select>
          </label> : <p>Select the plugin for a managed agent to inspect a host-issued proposal. Templates never hold approval records.</p>}
          {inertMcps.map(child => {
            const status = governance.find(row => row.constituentKey === child.key);
            return <div key={child.key} className="border-t border-surface-1 pt-2 flex flex-col gap-1" data-testid={`plugin-mcp-status-${child.key}`}>
              <p>{child.key} · {status?.state ?? 'unapproved'} · {status?.review ?? 'not_requested'} · verification unavailable · admission blocked</p>
              {status && <p className="font-mono break-all">Execution digest: {status.digest}{status.proposalDigest && status.proposalDigest !== status.digest ? ` · Prior proposal: ${status.proposalDigest}` : ''}</p>}
              {status && <p>{status.excluded ? 'Explicitly excluded' : status.enabled ? 'Selected; blocked' : 'Plugin disabled'}</p>}
              <div className="flex gap-2">
                <Button disabled={!status || governanceBusy} onClick={() => void updateGovernance(child.key, false)}>Review blocked proposal</Button>
                <Button disabled={!status?.recordId || status.state === 'retired' || governanceBusy} onClick={() => void updateGovernance(child.key, true)}>Revoke proposal</Button>
              </div>
            </div>;
          })}
          {governanceError && <p role="alert" className={settingsError}>{governanceError}</p>}
        </div>}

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
                <span className="text-xs text-ctp-overlay1">{u.running ? 'Running' : 'Sleeping'}{onKeepMine && <Button onClick={() => onKeepMine({ kind: 'agent', projectPath: u.projectPath, agentId: u.agentId }, `${plugin.name} (${u.agentName})`.slice(0, 120))}>Keep mine</Button>}</span>
              </li>
            ))}
            {detail.templates.map((t) => (
              <li key={`template:${t.id}`} className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-x-2.5 items-center py-1.5 border-t border-surface-0 text-[13px]">
                <span aria-hidden />
                <span className="min-w-0 truncate text-ctp-text">{t.name}</span>
                <span className="text-xs text-ctp-overlay1">Template{onKeepMine && <Button onClick={() => onKeepMine({ kind: 'template', templateId: t.id }, `${plugin.name} (${t.name})`.slice(0, 120))}>Keep mine</Button>}</span>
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
 * Independent imports land disabled; shared re-import requires a complete impact-confirmed revision.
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
  const { value: library } = useManagedPlugins(open);
  const [sharedTarget, setSharedTarget] = useState('');
  const [impact, setImpact] = useState<ManagedPluginImpactPreview | null>(null);

  useEffect(() => {
    if (!open) return;
    setResults(null);
    setError(null);
    setSelected(null);
    setPreview(null);
    setImpact(null);
    setSharedTarget('');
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

  const reviewShared = async () => {
    if (!selected || !sharedTarget) return;
    setBusy(true); setError(null);
    try { setImpact(await unwrap(managed().previewPluginImpact({ operation: 'reimport', pluginId: sharedTarget,
      projectPath: selected.projectPath, candidateId: selected.candidate.id }))); }
    catch (err) { /* telemetry-exempt: shown in import review */ setError(errorText(err)); }
    finally { setBusy(false); }
  };
  const commitShared = async () => {
    if (!impact?.confirmationToken) return;
    setBusy(true); setError(null);
    try {
      const receipt = await unwrap(managed().commitPluginImpact(impact.pluginId, impact.confirmationToken, impact.targetPlanDigest));
      if (receipt.status === 'partial') { setError(`Shared revision ${receipt.revision} committed; cleanup failed for ${receipt.consumers.filter(consumer => consumer.status === 'failed').map(consumer => consumer.id).join(', ')}. Inspect these setups before retrying.`); setImpact(null); return; }
      const plugin = (library ?? []).find(item => item.id === receipt.pluginId);
      if (plugin) onImported({ ...plugin, revision: receipt.revision });
      onClose();
    } catch (err) { /* telemetry-exempt: shown in shared review */ setError(errorText(err)); }
    finally { setBusy(false); }
  };
  const totalCandidates = (results ?? []).reduce((sum, r) => sum + r.candidates.length, 0);

  return (<>
    <Modal
      open={open && !impact}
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

            {(library?.length ?? 0) > 0 && <div className="rounded-md border border-surface-1 p-2.5 flex flex-col gap-2 text-xs">
              <label>Shared plugin to re-import
                <select aria-label="Shared plugin to re-import" className={settingsInput} value={sharedTarget} onChange={event => setSharedTarget(event.target.value)} disabled={busy}>
                  <option value="">Choose a library plugin</option>
                  {library?.map(plugin => <option key={plugin.id} value={plugin.id}>{plugin.name}</option>)}
                </select>
              </label>
              <Button disabled={busy || !sharedTarget} onClick={() => void reviewShared()}>Review shared re-import</Button>
              <p>Reviews every affected agent and template before replacing the shared snapshot.</p>
            </div>}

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
    <PluginImpactDialog preview={impact} busy={busy} error={error} onCancel={() => setImpact(null)} onConfirm={() => void commitShared()} />
  </>);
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
  const [impact, setImpact] = useState<ManagedPluginImpactPreview | null>(null);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const review = async (request: ManagedPluginLifecycleRequest) => {
    setBusy(true); setLifecycleError(null); setNotice(null);
    try { setImpact(await unwrap(managed().previewPluginImpact(request))); }
    catch (err) { /* telemetry-exempt: shown in library */ setLifecycleError(errorText(err)); }
    finally { setBusy(false); }
  };
  const commit = async () => {
    if (!impact?.confirmationToken) return;
    setBusy(true); setLifecycleError(null);
    try {
      const receipt = await unwrap(managed().commitPluginImpact(impact.pluginId, impact.confirmationToken, impact.targetPlanDigest));
      setNotice(`Plugin ${receipt.operation} committed at revision ${receipt.revision}. ${receipt.status === 'partial' ? `Cleanup failed for ${receipt.consumers.filter(consumer => consumer.status === 'failed').map(consumer => consumer.id).join(', ')}; inspect these setups before retrying.` : 'Running agents keep their launch setup until their next start.'}`);
      setImpact(null); reload();
    } catch (err) { /* telemetry-exempt: shown in review */ setLifecycleError(errorText(err)); }
    finally { setBusy(false); }
  };
  const keepMine = async (plugin: InertManagedPartSummary, target: ManagedPluginForkTarget, name: string) => {
    setBusy(true); setLifecycleError(null);
    try {
      const receipt = await unwrap(managed().forkPlugin(plugin.id, target, name));
      setNotice(receipt.status === 'partial' ? `Independent copy ${receipt.forkId} was created, but assignment failed. Inspect it before retrying.` : 'Independent copy assigned. Other consumers keep the shared plugin.');
      reload();
    } catch (err) { /* telemetry-exempt: shown in library */ setLifecycleError(errorText(err)); }
    finally { setBusy(false); }
  };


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
          Delivers skills and always-on rules. Scoped rules, bundled MCPs, and hooks stay inert.
        </span>
        <Button kind="primary" className="ml-auto" onClick={() => openImport(true)} data-testid="managed-plugin-import-btn">
          Import plugin
        </Button>
      </div>
      {error && <p role="alert" className={`${settingsError} mb-2`}>{error}</p>}
      {lifecycleError && <p role="alert" className={settingsError}>{lifecycleError}</p>}
      {notice && <p role="status" className={settingsHelp}>{notice}</p>}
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
              {open && <>
                <div className="flex gap-2 px-3 py-2">
                  <Button disabled={busy || p.revision < 2} onClick={() => void review({ operation: 'rollback', pluginId: p.id, revision: p.revision - 1 })}>Review rollback</Button>
                  <Button disabled={busy} onClick={() => void review({ operation: 'remove', pluginId: p.id })}>Review removal</Button>
                </div>
                <PluginInspectionDetail plugin={p} onKeepMine={(target, name) => { if (!busy) void keepMine(p, target, name); }} />
              </>}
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
      <PluginImpactDialog preview={impact} busy={busy} error={lifecycleError} onConfirm={() => void commit()} onCancel={() => setImpact(null)} />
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
