import { useEffect, useState } from 'react';
import { useAnnexStore } from '../../stores/annexStore';
import { Button } from '../../components/Button';
import { SettingsField } from './SettingsLayout';

/** The reporting computer's name, as this computer knows it. */
export function reportedByLabel(name: string | undefined): string {
  return name?.trim() || 'Another computer';
}

/**
 * Another computer said this one was removed from the Annex Network (C1). Nothing
 * has changed yet: the person here decides whether this computer leaves.
 */
export function AnnexReportedRemovalNotice() {
  const removal = useAnnexStore((s) => s.reportedRemoval);
  const loadReportedRemoval = useAnnexStore((s) => s.loadReportedRemoval);
  const resolveReportedRemoval = useAnnexStore((s) => s.resolveReportedRemoval);
  const [busy, setBusy] = useState(false);

  useEffect(() => { void loadReportedRemoval(); }, [loadReportedRemoval]);

  if (!removal) return null;
  const answer = async (choice: 'leave' | 'keep') => {
    setBusy(true);
    try { await resolveReportedRemoval(choice); } finally { setBusy(false); }
  };
  return (
    <div data-testid="annex-reported-removal">
      <SettingsField
        label="This computer was reported removed"
        help={`${reportedByLabel(removal.reportedByName)} reported that this computer was removed from your Annex Network. Leave the network on this computer, or keep it as it is?`}
      >
        <div className="flex gap-2">
          <Button kind="ghost" disabled={busy} onClick={() => { void answer('keep'); }}>Keep</Button>
          <Button kind="danger" disabled={busy} onClick={() => { void answer('leave'); }}>Leave network</Button>
        </div>
      </SettingsField>
    </div>
  );
}
