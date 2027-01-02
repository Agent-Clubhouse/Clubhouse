import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ActionDryRunReport, ActionInput, ActionOwnerUsage, ActionRun, ActionView } from '../../../shared/actions';
import type { ActionsHostContext, HumanActionChange, RemoteActionIntent, RemoteActionReceipt, RemoteActionsCatalog, RemoteActionView } from '../../../shared/remote-actions';
import { Button } from '../../components/Button';
import { remoteHumanLifetime, useRemoteHumanLifetime } from './remoteHumanLifetime';

export interface ActionsApi {
  list(): Promise<ActionView[]>;
  create(input: ActionInput, groupProjectId?: string, reviewedLifetime?: string): Promise<ActionView>;
  update(id: string, input: ActionInput, original?: ActionView): Promise<ActionView>;
  setEnabled(id: string, enabled: boolean, original?: ActionView): Promise<ActionView>;
  delete(id: string, original?: ActionView): Promise<void>;
  runNow(id: string, original?: ActionView): Promise<{ runId: string }>;
  dryRun?(id: string): Promise<ActionDryRunReport>;
  dryRunDraft?(input: ActionInput, id?: string, groupProjectId?: string): Promise<ActionDryRunReport>;
  history(id: string): Promise<ActionRun[]>;
  usage(): Promise<ActionOwnerUsage[]>;
  onChanged(callback: () => void): () => void;
  review?(): Promise<{ lifetime: string; actions: ActionView[] }>;
}
const local: ActionsApi = {
  list: () => window.clubhouse.actions.list(), create: (input, group) => group ? window.clubhouse.actions.create(input, group) : window.clubhouse.actions.create(input),
  update: (id, input) => window.clubhouse.actions.update(id, input), setEnabled: (id, on) => window.clubhouse.actions.setEnabled(id, on),
  delete: id => window.clubhouse.actions.delete(id), runNow: id => window.clubhouse.actions.runNow(id),
  dryRun: id => window.clubhouse.actions.dryRun(id),
  dryRunDraft: (input, id, group) => window.clubhouse.actions.dryRunDraft(input, id, group),
  history: id => window.clubhouse.actions.history(id), usage: () => window.clubhouse.actions.usage(), onChanged: cb => window.clubhouse.actions.onChanged(cb),
};
const context = createContext<{ api: ActionsApi; host: string; lifetime: string; currentLifetime(): string; options?: ActionsHostContext } | null>(null);
export const useActionsApi = () => useContext(context)?.api ?? local;
export const useActionsHost = () => useContext(context);

// A lost reply remains attached to its original selected host; status checks never resubmit it.
const uncertain = new Map<string, RemoteActionIntent>();
export function RemoteActionsSurface({ host, label, children }: { host: string; label: string; children: ReactNode }) {
  const lifetime = useRemoteHumanLifetime(host);
  const [catalog, setCatalog] = useState<{ value: RemoteActionsCatalog; lifetime: string }>();
  const [pending, setPending] = useState(() => uncertain.get(host));
  const [notice, setNotice] = useState('');
  const [review, setReview] = useState<{ intent: RemoteActionIntent; catalog: RemoteActionsCatalog; lifetime: string }>();
  const live = useRef(true), active = useRef(false), pendingRef = useRef(pending);
  const viewed = useRef(new WeakMap<ActionView, string>()), catalogLifetime = useRef<string | undefined>(undefined);
  const listeners = useRef(new Set<() => void>());
  const api = useMemo<ActionsApi>(() => {
    const notify = () => { for (const listener of listeners.current) listener(); };
    const load = async () => {
      const admitted = remoteHumanLifetime(host);
      const next = await window.clubhouse.annexClient.actionsCatalog(host);
      if (!live.current || admitted !== remoteHumanLifetime(host)) throw new ConfirmedActionRefusal('Host connection changed. Read its current state again.');
      for (const action of next.actions) viewed.current.set(action, admitted);
      catalogLifetime.current = admitted; setCatalog({ value: next, lifetime: admitted });
      return { value: next, lifetime: admitted };
    };
    const revision = (original?: ActionView) => {
      const expected = (original as RemoteActionView | undefined)?.revision;
      if (!expected || !original || viewed.current.get(original) !== remoteHumanLifetime(host)) throw new ConfirmedActionRefusal('Host connection changed. Review current host state before applying this draft.');
      return expected;
    };
    const mutate = async (change: HumanActionChange, reviewedLifetime: string | undefined) => {
      if (!reviewedLifetime || reviewedLifetime !== remoteHumanLifetime(host) || catalogLifetime.current !== reviewedLifetime) throw new ConfirmedActionRefusal('Host connection changed. Review current host state before applying this draft.');
      if (active.current || pendingRef.current) throw new Error('Check the previous host outcome before another change.');
      if (uncertain.size >= 128 && !uncertain.has(host)) throw new Error('Too many unconfirmed host outcomes.');
      active.current = true;
      let intent: RemoteActionIntent | undefined;
      try {
        const admission = await window.clubhouse.annexClient.actionsAdmission(host);
        if (!live.current || reviewedLifetime !== remoteHumanLifetime(host) || !admission || !/^[a-f0-9-]{36}$/.test(admission.operation) || typeof admission.admission !== 'string' || !admission.admission || admission.admission.length > 2048) throw new ConfirmedActionRefusal('Host admission is unavailable or the selected computer changed. Review current host state again.');
        intent = { ...admission, change };
        uncertain.set(host, intent); pendingRef.current = intent;
        const result = await window.clubhouse.annexClient.actionsSubmit(host, intent);
        if (result.operation !== intent.operation || !['completed', 'rejected'].includes(result.state)) throw new Error('Host outcome is unconfirmed.');
        if (uncertain.get(host)?.operation !== intent.operation) return result;
        uncertain.delete(host); pendingRef.current = undefined;
        if (live.current) { setPending(undefined); setNotice(''); }
        notify();
        if (result.state === 'rejected') throw new ConfirmedActionRefusal(result.detail ?? result.error ?? 'action_change_refused');
        return result;
      } catch (err) {
        if (intent && !(err instanceof ConfirmedActionRefusal) && live.current) { setPending(intent); setNotice('The host outcome is unconfirmed. Check its status before making another change.'); }
        throw err;
      } finally { active.current = false; }
    };
    return {
      list: async () => (await load()).value.actions,
      review: async () => { const read = await load(); return { lifetime: read.lifetime, actions: read.value.actions }; },
      create: async (input, groupProjectId, reviewedLifetime) => (await mutate({ type: 'create', input, ...(groupProjectId && { groupProjectId }) }, reviewedLifetime)).action!,
      update: async (id, input, original) => (await mutate({ type: 'update', id, input, expected: revision(original) }, original && viewed.current.get(original))).action!,
      setEnabled: async (id, enabled, original) => (await mutate({ type: 'enable', id, enabled, expected: revision(original) }, original && viewed.current.get(original))).action!,
      delete: async (id, original) => { await mutate({ type: 'delete', id, expected: revision(original) }, original && viewed.current.get(original)); },
      runNow: async (id, original) => ({ runId: (await mutate({ type: 'run', id, expected: revision(original) }, original && viewed.current.get(original))).runId! }),
      history: id => window.clubhouse.annexClient.actionsHistory(host, id), usage: async () => (await load()).value.usage,
      onChanged: callback => { listeners.current.add(callback); return () => { listeners.current.delete(callback); }; },
    };
  }, [host]);
  useEffect(() => {
    live.current = true;
    const notify = () => { for (const listener of listeners.current) listener(); };
    const onVisibilityChange = () => { if (!document.hidden) notify(); };
    const timer = setInterval(() => { if (!document.hidden) notify(); }, 3000);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => { live.current = false; clearInterval(timer); document.removeEventListener('visibilitychange', onVisibilityChange); };
  }, [host]);
  const check = async () => {
    if (!pending) return;
    try {
      const receipt: RemoteActionReceipt = await window.clubhouse.annexClient.actionsOutcome(host, pending.operation);
      if (!live.current || pendingRef.current?.operation !== pending.operation || uncertain.get(host)?.operation !== pending.operation) return;
      if (receipt.operation !== pending.operation || receipt.state === 'pending') { setNotice('The host is still processing this change.'); return; }
      uncertain.delete(host); pendingRef.current = undefined; setPending(undefined);
      setNotice(receipt.state === 'completed' ? 'The host completed the original change.' : `The host refused the change: ${receipt.error}`);
      for (const listener of listeners.current) listener();
    } catch {
      // telemetry-exempt: checking the original operation failed; its outcome stays unknown and the pending operation is retained.
      if (live.current && pendingRef.current?.operation === pending.operation && uncertain.get(host)?.operation === pending.operation) setNotice('The original outcome is still unknown. Refresh and inspect this host before starting a new change.');
    }
  };
  const newIntent = async () => {
    const original = pendingRef.current;
    if (!original) return;
    const admitted = remoteHumanLifetime(host);
    try {
      const next = await window.clubhouse.annexClient.actionsCatalog(host);
      if (!live.current || admitted !== remoteHumanLifetime(host) || pendingRef.current?.operation !== original.operation || uncertain.get(host)?.operation !== original.operation) return;
      setReview({ intent: original, catalog: next, lifetime: admitted });
    } catch {
      // telemetry-exempt: the host state could not be refreshed; the previous outcome remains unknown.
      if (live.current && pendingRef.current?.operation === original.operation && uncertain.get(host)?.operation === original.operation) setNotice('This host is unavailable. The previous outcome remains unknown.');
    }
  };
  const options = catalog?.lifetime === lifetime ? catalog.value.context : undefined;
  const contextValue = useMemo(
    () => ({ api, host, lifetime, currentLifetime: () => remoteHumanLifetime(host), options }),
    [api, host, lifetime, options],
  );
  return <context.Provider value={contextValue}>
    <p className="text-xs text-ctp-subtext0">Managing Actions on {label}. Targets are resolved by that computer.</p>
    {catalog && catalog.lifetime !== lifetime && <p role="alert">The host connection changed. Previously shown Actions and drafts need a fresh host-state review before they can be applied.</p>}
    {notice && <div role="status">{notice}</div>}
    {pending && <div><Button onClick={() => void check()}>Check original outcome on {label}</Button><Button onClick={() => void newIntent()}>Review current host state for a new change</Button></div>}
    {review && <div role="dialog" aria-label="Review host Actions after unknown outcome">
      <p>Fresh Actions on {label}. The original outcome remains unknown; nothing has been resubmitted.</p>
      <ul>{review.catalog.actions.slice(0, 30).map(action => <li key={action.id}>{action.name} · {action.enabled ? 'On' : 'Off'}</li>)}</ul>
      {!review.catalog.actions.length && <p>No saved Actions on this host.</p>}
      <Button onClick={() => {
        if (pendingRef.current?.operation !== review.intent.operation || uncertain.get(host)?.operation !== review.intent.operation || review.lifetime !== remoteHumanLifetime(host)) { setReview(undefined); return; }
        for (const action of review.catalog.actions) viewed.current.set(action, review.lifetime);
        catalogLifetime.current = review.lifetime;
        setCatalog({ value: review.catalog, lifetime: review.lifetime }); uncertain.delete(host); pendingRef.current = undefined; setPending(undefined); setReview(undefined);
        setNotice('Current host state loaded. The previous outcome remains unknown; a new click starts a separate change.');
        for (const listener of listeners.current) listener();
      }}>Use this host review for a new change</Button>
      <Button onClick={() => setReview(undefined)}>Keep original outcome unresolved</Button>
    </div>}
    {children}
  </context.Provider>;
}
class ConfirmedActionRefusal extends Error {}
