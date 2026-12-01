import { useEffect, useMemo, useState } from 'react';
import { RetainedDeletePatches, type RetainedDeletePatchPort } from '../agents/RetainedDeletePatches';
/** Local host-human entry, deliberately independent from selected remote host/project/agent. */
export function RecoveredPatchesSection({ platform }: { platform?: string }) {
  const [open, setOpen] = useState(false), [available, setAvailable] = useState(false);
  const port = useMemo<RetainedDeletePatchPort>(() => ({
    list: () => window.clubhouse.agent.listRecoveredPatches(),
    read: (id, offset, length) => window.clubhouse.agent.readRecoveredPatch(id, offset, length),
    // Main resolves the retained reference again after the native picker. No renderer bytes/path authorizes a write.
    save: (_bytes, _name, reference) => window.clubhouse.agent.saveRecoveredPatch(reference),
  }), []);
  useEffect(() => {
    let live = true; setAvailable(false);
    if (platform && platform !== 'win32') void (async () => {
      try { const rows = await port.list(); if (live) setAvailable(Array.isArray(rows) && rows.length > 0); }
      catch { /* Read-only recovery unavailable: do not advertise an empty or unsupported action. */ }
    })();
    return () => { live = false; };
  }, [platform, port]);
  if (!available || !platform || platform === 'win32') return null;
  return <div className="mt-6 border-t border-surface-0 pt-4">
    <h3 className="text-sm font-medium">Recovered patches on this computer</h3>
    <p className="mt-1 text-xs text-ctp-subtext0">Retained recovery files remain available until expiry even after their original agent is gone.</p>
    <button type="button" className="mt-2 text-xs text-ctp-accent" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? 'Hide recovered patches' : 'Show recovered patches'}</button>
    {open && <RetainedDeletePatches hostLifetime="local-human-window" port={port} />}
  </div>;
}
