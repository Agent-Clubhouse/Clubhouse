import React, { useState } from 'react';
import { useRemoteSaveReview, type HostSaveReview } from './remote-files';

/** Resolving an uncertain intent never overwrites the open Monaco draft or submits a save. */
export function RemoteSaveReconciliation({ files, filePath }: { files?: object; filePath: string }) {
  const pending = useRemoteSaveReview(files, filePath);
  const [review, setReview] = useState<HostSaveReview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (!pending.session) return null;
  return <div className="px-3 py-2 text-xs border-t border-surface-1">
    <p>The previous save is unresolved. Your draft remains open.</p>
    <button type="button" disabled={busy} onClick={async () => {
      setBusy(true); setError('');
      try { setReview(await pending.reread!()); } catch (err) { /* telemetry-exempt: the host read failure is shown to the user in the alert. */ setError(err instanceof Error ? err.message : 'Host read failed'); }
      finally { setBusy(false); }
    }}>Review current host file</button>
    {error && <p role="alert">{error}</p>}
    {review && review.session === pending.session && <div role="dialog" aria-label="Review host before a new save" className="p-3 border border-surface-1">
      <p>This is a fresh host read. Your current draft has not changed. You can use this host version as the base for a distinct save intent, then press Save to send your draft. The old save will not be repeated.</p>
      <textarea aria-label="Current host file" readOnly value={review.text} className="w-full h-48 rounded-md border border-surface-1 bg-ctp-crust px-2.5 py-2 font-mono text-xs text-ctp-text focus-ring" />
      <button type="button" onClick={() => {
        try { review.confirmNewIntent(); setReview(null); setError(''); }
        catch (err) { /* telemetry-exempt: a changed review is shown to the user in the alert. */ setError(err instanceof Error ? err.message : 'Review changed'); }
      }}>Use this host version for a new save</button>
      <button type="button" onClick={() => setReview(null)}>Keep draft unresolved</button>
    </div>}
  </div>;
}
