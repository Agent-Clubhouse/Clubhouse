import { useEffect, useRef, useState } from 'react';
import type { TerminalDropReceipt } from '../../../shared/terminal-file-drop';
import { remoteHumanLifetime, useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { uploadTerminalDrop } from './remoteTerminalDrop';
interface Pending { operation: string }
const pending = new Map<string, Pending>();
export function useRemoteTerminalDrop(host: string | undefined, terminal: string, owner: unknown, ownerCurrent?: () => boolean) {
  const lifetime = useRemoteHumanLifetime(host ?? '');
  const ownerCheck = useRef(ownerCurrent); ownerCheck.current = ownerCurrent;
  const key = JSON.stringify([host, terminal]), latest = useRef<object>({}), active = useRef(true);
  const [feedback, setFeedback] = useState(''), [busy, setBusy] = useState(false), [outcome, setOutcome] = useState<Pending | undefined>(() => pending.get(key));
  const context = useRef({ host, terminal, owner, lifetime });
  if (context.current.host !== host || context.current.terminal !== terminal || context.current.owner !== owner || context.current.lifetime !== lifetime) {
    context.current = { host, terminal, owner, lifetime }; latest.current = {};
  }
  useEffect(() => { active.current = true; setOutcome(pending.get(key)); setFeedback(''); setBusy(false); return () => { active.current = false; latest.current = {}; }; }, [key, owner, lifetime]);
  const report = (receipt: TerminalDropReceipt, original: Pending) => {
    if (pending.get(key) !== original) return;
    if (receipt.state === 'inserted' || receipt.state === 'refused') { pending.delete(key); setOutcome(undefined); }
    setFeedback(receipt.state === 'inserted' ? 'Files inserted. Paths remain available for 30 minutes.' : receipt.state === 'refused' ? 'File drop refused.' : 'File drop outcome is uncertain. Check status before another drop.');
  };
  const drop = async (files: File[]) => {
    if (!host || busy || pending.has(key)) { setFeedback('Check the existing file drop status before another drop.'); return; }
    const request = {}, captured = context.current; latest.current = request;
    const current = () => active.current && latest.current === request && context.current === captured && remoteHumanLifetime(host) === lifetime && (ownerCheck.current?.() ?? true);
    setBusy(true); setFeedback('Uploading files…'); let original: Pending | undefined;
    try {
      const receipt = await uploadTerminalDrop(window.clubhouse.annexClient, host, terminal, files, current, operation => {
        if (pending.size >= 128) throw new Error('terminal_drop_busy');
        original = { operation }; pending.set(key, original); if (current()) setOutcome(original);
      });
      if (current() && original) report(receipt, original);
    } catch {
      if (current()) setFeedback(original ? 'File drop outcome is uncertain. Check status; the insertion will not be retried.' : 'Files were not inserted. Drop again after checking the selected terminal connection.');
    } finally { if (current()) setBusy(false); }
  };
  const checkStatus = async () => {
    const original = pending.get(key); if (!host || !original || busy) return;
    const request = {}, captured = context.current; latest.current = request; setBusy(true);
    const live = () => active.current && latest.current === request && context.current === captured && (ownerCheck.current?.() ?? true);
    const current = () => live() && pending.get(key) === original;
    try { const receipt = await window.clubhouse.annexClient.terminalDropStatus(host, original.operation); if (current()) report(receipt, original); }
    catch { if (current()) setFeedback('Status is unavailable. No insertion was retried.'); }
    finally { if (live()) setBusy(false); }
  };
  return { drop, feedback, busy, canCheck: !!outcome, checkStatus };
}
