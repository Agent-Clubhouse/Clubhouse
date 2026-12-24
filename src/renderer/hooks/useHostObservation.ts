import { useRef, useState } from 'react';

/** Local observation owner only, never execution authority. Each explicit GET gets one attempt. */
export function useHostObservation(context: string) {
  const owner = useRef({ context, token: Symbol() }), serial = useRef(0);
  if (owner.current.context !== context) owner.current = { context, token: Symbol() };
  const [read, setRead] = useState<{ owner: symbol; loading: boolean; value?: unknown }>();
  return {
    loading: read?.owner === owner.current.token && read.loading,
    value: read?.owner === owner.current.token ? read.value : undefined,
    begin() {
      const original = owner.current.token, attempt = ++serial.current;
      setRead({ owner: original, loading: true });
      const current = () => owner.current.token === original && serial.current === attempt;
      return { accept(value: unknown) { if (current()) setRead({ owner: original, loading: false, value }); },
        reject() { if (current()) setRead({ owner: original, loading: false }); } };
    },
  };
}
