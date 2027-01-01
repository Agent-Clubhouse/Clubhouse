import React, { useEffect, useRef, useState } from 'react';
import type { RemoteMarketplaceCatalog, RemoteMarketplaceEntry, RemoteMarketplaceOperation, MarketplaceWarning } from '../../../shared/annex-marketplace';
import { textRole } from '../../components/typography';
import { PERMISSION_DESCRIPTIONS, type PluginPermission } from '../../../shared/plugin-types';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
const warningText: Record<MarketplaceWarning, string> = {
  incompatible: 'This plugin cannot load with the host’s plugin API.', deprecated: 'This plugin uses a deprecated API.',
  'pending-permissions': 'New permissions are pending approval on the host.', 'activation-failed': 'Plugin activation failed on the host.',
  disabled: 'This plugin is disabled on the host.', 'safe-mode': 'The host is in safe mode.',
  'external-plugins-disabled': 'External plugins are disabled on the host.', 'runtime-unavailable': 'Host runtime warnings are unavailable.',
  'inspection-unavailable': 'This installation cannot be safely inspected for a remote update.',
  'reload-needed': 'Files were installed; the host still needs to reload the plugin.',
};
type Outcome = RemoteMarketplaceOperation | { operation: string; pluginId: string; version: string; state: 'unconfirmed'; error: string };
const retained = new Map<string, Map<string, Outcome>>();
const currentOperations = new Map<string, string>();
/** Deliberately no install retry effect: every submission comes from a new human click. */
export function RemotePluginMarketplaceDialog({ host, hostLabel, hostSelector, onClose }: { host: string; hostLabel: string; hostSelector: React.ReactNode; onClose(): void }) {
  const [catalog, setCatalog] = useState<RemoteMarketplaceCatalog | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [outcomes, setOutcomes] = useState<Map<string, Outcome>>(() => new Map(retained.get(host)));
  const [reconciliation, setReconciliation] = useState<{ outcome: Outcome; fresh: RemoteMarketplaceCatalog } | null>(null);
  const mounted = useRef(true); const submitting = useRef(new Set<string>());
  const publish = (result: Outcome) => {
    const key = `${host}\0${result.pluginId}`;
    if (currentOperations.has(key) && currentOperations.get(key) !== result.operation) return;
    currentOperations.set(key, result.operation);
    const next = new Map(retained.get(host)); next.set(result.pluginId, result); retained.set(host, next);
    if (mounted.current) setOutcomes(next);
  };
  const load = async () => {
    setLoading(true); setError('');
    try { const value = await window.clubhouse.annexClient.marketplaceCatalog(host); if (mounted.current) setCatalog(value); }
    catch (err) { /* telemetry-exempt: the host catalog failure is shown in the dialog. */ if (mounted.current) setError(err instanceof Error ? err.message : 'Host marketplace is unavailable'); }
    finally { if (mounted.current) setLoading(false); }
  };
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false; }; }, [host]);
  const check = async (outcome: Outcome) => {
    try {
      const result = await window.clubhouse.annexClient.marketplaceStatus(host, outcome.operation);
      if (result.operation !== outcome.operation || result.pluginId !== outcome.pluginId) throw new Error('marketplace_outcome_mismatch');
      publish(result);
    } catch (err) { /* telemetry-exempt: an unconfirmed reviewed-operation outcome is shown with a check button. */ publish({ ...outcome, state: 'unconfirmed', error: err instanceof Error ? err.message : 'Outcome is unconfirmed' }); }
  };
  useEffect(() => {
    const running = [...outcomes.values()].filter(o => o.state === 'running');
    if (!running.length) return;
    const timer = setTimeout(() => { for (const outcome of running) void check(outcome); }, 700);
    return () => clearTimeout(timer);
  }, [host, outcomes]);
  const submit = async (entry: RemoteMarketplaceEntry) => {
    if (submitting.current.has(entry.id) || ['running', 'unconfirmed', 'unknown'].includes(outcomes.get(entry.id)?.state ?? '')) return;
    submitting.current.add(entry.id);
    const operation = crypto.randomUUID();
    currentOperations.set(`${host}\0${entry.id}`, operation);
    // Retain identity before sending, including when no response arrives. A later check never resends it.
    publish({ operation, pluginId: entry.id, version: entry.version, state: 'running', phase: 'resolving', warnings: [] });
    try {
      const result = await window.clubhouse.annexClient.marketplaceSubmit(host, { operation, review: entry.review });
      if (result.operation !== operation || result.pluginId !== entry.id || result.version !== entry.version) throw new Error('marketplace_outcome_mismatch');
      publish(result);
    } catch (err) {
      // telemetry-exempt: a host refusal or unconfirmed outcome of a reviewed operation is shown on the plugin row.
      const error = err instanceof Error ? err.message : 'Submission outcome is unconfirmed';
      if (['marketplace_review_expired', 'marketplace_action_unavailable', 'marketplace_plugin_busy', 'marketplace_operation_budget', 'invalid_marketplace_intent', 'marketplace_intent_conflict'].includes(error)) {
        publish({ operation, pluginId: entry.id, version: entry.version, state: 'failed', phase: 'complete', warnings: [], error: `Host refused the reviewed action (${error}). Refresh the host catalog before trying again.` });
      } else publish({ operation, pluginId: entry.id, version: entry.version, state: 'unconfirmed', error });
    }
    finally { submitting.current.delete(entry.id); }
  };
  return <Modal open title={`Plugin Marketplace · ${hostLabel}`} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
    <div data-testid="remote-marketplace-dialog">
      {hostSelector}
      <p>Plugins and warnings on {hostLabel}. Existing host permission and activation controls still apply.</p>
      <Button onClick={() => void load()} disabled={loading}>Refresh host catalog</Button>
      {loading && <p>Loading host marketplace…</p>}
      {error && <p role="alert">{error}</p>}
      {reconciliation && <div role="dialog" aria-label="Review host marketplace after uncertain outcome">
        <p>The previous operation remains unresolved. This is a fresh read from {hostLabel}; no installation has been submitted.</p>
        <p>Installed version: {reconciliation.fresh.installedPlugins.find(p => p.id === reconciliation.outcome.pluginId)?.version ?? 'Not installed'}</p>
        <p>New available version: {reconciliation.fresh.entries.find(p => p.id === reconciliation.outcome.pluginId)?.version ?? 'Unavailable'}</p>
        <Button onClick={() => {
          if (retained.get(host)?.get(reconciliation.outcome.pluginId)?.operation !== reconciliation.outcome.operation) { setError('Outcome changed; review the host again.'); return; }
          currentOperations.set(`${host}\0${reconciliation.outcome.pluginId}`, `reviewed-new-intent:${reconciliation.outcome.operation}`);
          const next = new Map(retained.get(host)); next.delete(reconciliation.outcome.pluginId); retained.set(host, next); setOutcomes(next); setCatalog(reconciliation.fresh); setReconciliation(null);
        }}>Use this host review for a new action</Button>
        <Button onClick={() => setReconciliation(null)}>Keep outcome unresolved</Button>
      </div>}
      {catalog?.warnings.map(w => <p key={w}>{warningText[w]}</p>)}
      {catalog?.installedPlugins?.filter(p => !catalog.entries.some(e => e.id === p.id)).map(p => <section key={p.id}><p>{p.id} · {p.version} installed on {hostLabel}</p>{p.warnings.map(w => <p key={w}>{warningText[w]}</p>)}</section>)}
      {catalog?.entries.map(entry => {
        const outcome = outcomes.get(entry.id);
        const blocked = outcome?.state === 'running' || outcome?.state === 'unconfirmed' || outcome?.state === 'unknown' || outcome?.version === entry.version && (outcome.state === 'installed' || outcome.state === 'installed-reload-needed');
        return <section key={`${entry.source}:${entry.id}:${entry.version}`} data-testid={`remote-marketplace-plugin-${entry.id}`} className="py-3 border-t border-surface-1">
          <p>{entry.name} · {entry.version} · {entry.source} · by {entry.author}</p>
          <p className={`${textRole.body} text-ctp-subtext1 leading-snug break-words`}>{entry.description}</p>
          <p>{entry.installedVersion ? `Installed on ${hostLabel}: ${entry.installedVersion}` : `Not installed on ${hostLabel}`}</p>
          {entry.warnings.map((w, i) => <p key={`${w}:${i}`}>{warningText[w]}</p>)}
          <details><summary>View permissions ({entry.permissions.length})</summary>{entry.permissions.map(p => <p key={p} className={`${textRole.label} leading-snug break-words py-0.5`}>{p}: {PERMISSION_DESCRIPTIONS[p as PluginPermission] ?? 'Unknown permission'}</p>)}</details>
          {entry.action && <Button onClick={() => void submit(entry)} disabled={blocked}>{entry.action === 'update' ? `Update to ${entry.version}` : 'Install'}</Button>}
          {outcome && <div role="status">
            {outcome.state === 'running' ? `${hostLabel}: ${outcome.phase}…` : outcome.state === 'unconfirmed' ? `${hostLabel}: outcome unconfirmed. No install was resubmitted.` : `${hostLabel}: ${outcome.state}`}
            {'error' in outcome && outcome.error && <p>{outcome.error}</p>}
            {'warnings' in outcome && outcome.warnings.map(w => <p key={w}>{warningText[w]}</p>)}
            {(outcome.state === 'unconfirmed' || outcome.state === 'unknown') && <Button onClick={() => void check(outcome)}>Check outcome on {hostLabel}</Button>}
            {(outcome.state === 'unconfirmed' || outcome.state === 'unknown') && <Button onClick={async () => {
              try { const fresh = await window.clubhouse.annexClient.marketplaceCatalog(host); if (mounted.current) setReconciliation({ outcome, fresh }); }
              catch (err) { /* telemetry-exempt: the reconciliation failure is shown in the dialog. */ if (mounted.current) setError(err instanceof Error ? err.message : 'Host reconciliation failed'); }
            }}>Review current host state</Button>}
          </div>}
        </section>;
      })}
    </div>
  </Modal>;
}
