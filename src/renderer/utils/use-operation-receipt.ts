import { useEffect, useRef, useState } from 'react';
import { isOperationOutcome, type OperationOutcome } from '../../shared/operation-receipt';
import { ipcErrorMessage } from './ipc-error';

/** An uncertain action stays bound to its original selection and terminal callback. */
export function useOperationReceipt(scope: string) {
  const identity = useRef({ scope });
  if (identity.current.scope !== scope) identity.current = { scope };
  const live = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const attempt = useRef<{ identity: object; pending?: OperationOutcome; busy: boolean; terminal?: (value: unknown) => void } | null>(null);
  const [view, setView] = useState<{ identity: object; message: string; pending?: OperationOutcome; busy: boolean } | null>(null);
  const shown = view?.identity === identity.current ? view : null;
  const current = (token: object) => live.current && identity.current === token;
  const apply = (value: unknown, token: object, terminal?: (value: unknown) => void) => {
    if (!current(token)) return;
    if (isOperationOutcome(value)) {
      const pending = value.operationReceipt.state === 'not-sent' ? undefined : value;
      attempt.current = { identity: token, busy: false, pending, terminal };
      setView({ identity: token, message: value.message, pending, busy: false });
    } else {
      attempt.current = { identity: token, busy: false };
      const result = value as { ok?: boolean; message?: string; error?: string } | null;
      setView({ identity: token, message: result?.ok === false ? result.message ?? result.error ?? 'Operation failed.' : '', busy: false });
      terminal?.(value);
    }
  };
  const run = async <T>(send: (current: () => boolean) => Promise<T>, terminal?: (value: T) => void) => {
    const token = identity.current;
    if (attempt.current?.identity === token && (attempt.current.busy || attempt.current.pending)) return;
    attempt.current = { identity: token, busy: true };
    setView({ identity: token, message: '', busy: true });
    try {
      const value = await send(() => current(token));
      apply(value, token, terminal ? (result) => terminal(result as T) : undefined);
      return value;
    }
    catch (error) {
      // telemetry-exempt: the action error is displayed at its originating control.
      if (!current(token)) return;
      attempt.current = { identity: token, busy: false };
      setView({ identity: token, message: ipcErrorMessage(error), busy: false });
    }
  };
  const check = async () => {
    const retained = attempt.current, token = identity.current;
    if (!retained || retained.identity !== token || retained.busy || !retained.pending) return;
    retained.busy = true;
    setView(v => v?.identity === token ? { ...v, busy: true } : v);
    try {
      const { host, id } = retained.pending.operationReceipt;
      apply(await window.clubhouse.annexClient.operationReceipt(host, id), token, retained.terminal);
    } catch (error) {
      // telemetry-exempt: lookup failures keep the original uncertain handle and are displayed.
      if (!current(token)) return;
      retained.busy = false;
      setView({ identity: token, message: `Outcome unknown. ${ipcErrorMessage(error)}`, pending: retained.pending, busy: false });
    }
  };
  return { run, check, message: shown?.message ?? '', pending: shown?.pending,
    busy: shown?.busy ?? false, blocked: !!shown?.busy || !!shown?.pending };
}
