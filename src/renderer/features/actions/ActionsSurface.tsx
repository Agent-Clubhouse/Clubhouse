import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ActionInput, ActionOwnerUsage, ActionRun, ActionView } from '../../../shared/actions';
import type { ActionsHostContext, HumanActionChange, RemoteActionIntent, RemoteActionReceipt, RemoteActionsCatalog, RemoteActionView } from '../../../shared/remote-actions';
import { Button } from '../../components/Button';

interface ActionsApi {
  list(): Promise<ActionView[]>;
  create(input: ActionInput, groupProjectId?: string): Promise<ActionView>;
  update(id: string, input: ActionInput, original?: ActionView): Promise<ActionView>;
  setEnabled(id: string, enabled: boolean, original?: ActionView): Promise<ActionView>;
  delete(id: string, original?: ActionView): Promise<void>;
  runNow(id: string, original?: ActionView): Promise<{ runId: string }>;
  history(id: string): Promise<ActionRun[]>;
  usage(): Promise<ActionOwnerUsage[]>;
  onChanged(callback: () => void): () => void;
}
const local: ActionsApi = {
  list: () => window.clubhouse.actions.list(), create: (input, group) => group ? window.clubhouse.actions.create(input, group) : window.clubhouse.actions.create(input),
  update: (id, input) => window.clubhouse.actions.update(id, input), setEnabled: (id, on) => window.clubhouse.actions.setEnabled(id, on),
  delete: id => window.clubhouse.actions.delete(id), runNow: id => window.clubhouse.actions.runNow(id),
  history: id => window.clubhouse.actions.history(id), usage: () => window.clubhouse.actions.usage(), onChanged: cb => window.clubhouse.actions.onChanged(cb),
};
const context = createContext<{ api: ActionsApi; host: string; options?: ActionsHostContext } | null>(null);
export const useActionsApi = () => useContext(context)?.api ?? local;
export const useActionsHost = () => useContext(context);

// A lost reply remains attached to its original selected host; status checks never resubmit it.
const uncertain = new Map<string, RemoteActionIntent>();
export function RemoteActionsSurface({ host, label, children }: { host: string; label: string; children: ReactNode }) {
  const [catalog, setCatalog] = useState<RemoteActionsCatalog>();
  const [pending, setPending] = useState(() => uncertain.get(host));
  const [notice, setNotice] = useState('');
  const [review, setReview] = useState<{ intent: RemoteActionIntent; catalog: RemoteActionsCatalog }>();
  const live = useRef(true), active = useRef(false), pendingRef = useRef(pending);
  const listeners = useRef(new Set<() => void>());
  const api = useMemo<ActionsApi>(() => {
    const notify = () => { for (const listener of listeners.current) listener(); };
    const load = async () => {
      const next = await window.clubhouse.annexClient.actionsCatalog(host);
      if (live.current) setCatalog(next);
      return next;
    };
    const revision = (original?: ActionView) => {
      const expected = (original as RemoteActionView | undefined)?.revision;
      if (!expected) throw new Error('Reload this host’s Actions before changing it.');
      return expected;
    };
    const mutate = async (change: HumanActionChange) => {
      if (active.current || pendingRef.current) throw new Error('Check the previous host outcome before another change.');
      if (uncertain.size >= 128 && !uncertain.has(host)) throw new Error('Too many unconfirmed host outcomes.');
      active.current = true;
      let intent: RemoteActionIntent | undefined;
      try {
        const admission = await window.clubhouse.annexClient.actionsAdmission(host);
        if (!live.current || !admission || !/^[a-f0-9-]{36}$/.test(admission.operation) || typeof admission.admission !== 'string' || !admission.admission || admission.admission.length > 2048) throw new ConfirmedActionRefusal('Host admission is unavailable or the selected computer changed.');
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
      list: async () => (await load()).actions,
      create: async (input, groupProjectId) => (await mutate({ type: 'create', input, ...(groupProjectId && { groupProjectId }) })).action!,
      update: async (id, input, original) => (await mutate({ type: 'update', id, input, expected: revision(original) })).action!,
      setEnabled: async (id, enabled, original) => (await mutate({ type: 'enable', id, enabled, expected: revision(original) })).action!,
      delete: async (id, original) => { await mutate({ type: 'delete', id, expected: revision(original) }); },
      runNow: async (id, original) => ({ runId: (await mutate({ type: 'run', id, expected: revision(original) })).runId! }),
      history: id => window.clubhouse.annexClient.actionsHistory(host, id), usage: async () => (await load()).usage,
      onChanged: callback => { listeners.current.add(callback); return () => { listeners.current.delete(callback); }; },
    };
  }, [host]);
  useEffect(() => {
    live.current = true;
    const timer = setInterval(() => { for (const listener of listeners.current) listener(); }, 3000);
    return () => { live.current = false; clearInterval(timer); };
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
    } catch { if (live.current && pendingRef.current?.operation === pending.operation && uncertain.get(host)?.operation === pending.operation) setNotice('The original outcome is still unknown. Refresh and inspect this host before starting a new change.'); }
  };
  const newIntent = async () => {
    const original = pendingRef.current;
    if (!original) return;
    try {
      const next = await window.clubhouse.annexClient.actionsCatalog(host);
      if (!live.current || pendingRef.current?.operation !== original.operation || uncertain.get(host)?.operation !== original.operation) return;
      setReview({ intent: original, catalog: next });
    } catch { if (live.current && pendingRef.current?.operation === original.operation && uncertain.get(host)?.operation === original.operation) setNotice('This host is unavailable. The previous outcome remains unknown.'); }
  };
  return <context.Provider value={{ api, host, options: catalog?.context }}>
    <p className="text-xs text-ctp-subtext0">Managing Actions on {label}. Targets are resolved by that computer.</p>
    {notice && <div role="status">{notice}</div>}
    {pending && <div><Button onClick={() => void check()}>Check original outcome on {label}</Button><Button onClick={() => void newIntent()}>Review current host state for a new change</Button></div>}
    {review && <div role="dialog" aria-label="Review host Actions after unknown outcome">
      <p>Fresh Actions on {label}. The original outcome remains unknown; nothing has been resubmitted.</p>
      <ul>{review.catalog.actions.slice(0, 30).map(action => <li key={action.id}>{action.name} · {action.enabled ? 'On' : 'Off'}</li>)}</ul>
      {!review.catalog.actions.length && <p>No saved Actions on this host.</p>}
      <Button onClick={() => {
        if (pendingRef.current?.operation !== review.intent.operation || uncertain.get(host)?.operation !== review.intent.operation) { setReview(undefined); return; }
        setCatalog(review.catalog); uncertain.delete(host); pendingRef.current = undefined; setPending(undefined); setReview(undefined);
        setNotice('Current host state loaded. The previous outcome remains unknown; a new click starts a separate change.');
        for (const listener of listeners.current) listener();
      }}>Use this host review for a new change</Button>
      <Button onClick={() => setReview(undefined)}>Keep original outcome unresolved</Button>
    </div>}
    {children}
  </context.Provider>;
}
class ConfirmedActionRefusal extends Error {}
