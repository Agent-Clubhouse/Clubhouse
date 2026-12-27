import { useEffect, useState } from 'react';
import { readThen } from '../../hooks/useRead';
import { useBusy } from '../../hooks/useSaving';
import type { HandoffTransferBounds } from '../../../shared/handoff-manifest';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { SettingsSection, settingsInput } from './SettingsLayout';

const MiB = 1024 ** 2;
export function HandoffTransferSettingsSection({ projectId }: { projectId: string }) {
  const [saved, setSaved] = useState<HandoffTransferBounds>();
  const [total, setTotal] = useState('');
  const [perFile, setPerFile] = useState('');
  const { busy, error, setError, run } = useBusy();
  function loaded(value: HandoffTransferBounds) { setSaved(value); setTotal(String(value.totalBytes / MiB)); setPerFile(String(value.perFileBytes / MiB)); }
  useEffect(() => {
    setSaved(undefined); setError(null);
    return readThen(() => window.clubhouse.project.getHandoffTransferBounds(projectId), loaded, () => setError('Handoff transfer limits could not be loaded.'));
  }, [projectId]);
  async function save() {
    if (!saved) return;
    // Not reported here: this covers validation, host refusal, a failed write and the read after commit, so it
    // can't tell a rejected save from an applied one. Failed writes are counted in main.
    await run(async () => loaded(await window.clubhouse.project.setHandoffTransferBounds(projectId, { totalBytes: Number(total) * MiB, perFileBytes: Number(perFile) * MiB, maxFiles: saved.maxFiles })),
      () => 'Limits were not saved. Choose positive values up to 16,384 MiB, with the per-file limit no greater than the total.');
  }
  const changed = saved && (Number(total) * MiB !== saved.totalBytes || Number(perFile) * MiB !== saved.perFileBytes);
  return <SettingsSection title="Handoff transfer limits">
    <p className={`${textRole.help} pb-2`}>Limits apply to handoffs sent or received in this project. Only you can change them. The default total is 1 GiB, with 256 MiB per file.</p>
    <label className={textRole.label} htmlFor="handoff-total-mib">Total limit (MiB)</label>
    <input id="handoff-total-mib" type="number" min="1" max="16384" className={settingsInput} value={total} disabled={!saved || busy} onChange={(event) => setTotal(event.target.value)} />
    <label className={textRole.label} htmlFor="handoff-per-file-mib">Per-file limit (MiB)</label>
    <input id="handoff-per-file-mib" type="number" min="1" max="16384" className={settingsInput} value={perFile} disabled={!saved || busy} onChange={(event) => setPerFile(event.target.value)} />
    <Button kind="primary" disabled={!changed || busy} onClick={() => void save()}>Save transfer limits</Button>
    {error && <p role="alert" className={textRole.error}>{error}</p>}
  </SettingsSection>;
}
