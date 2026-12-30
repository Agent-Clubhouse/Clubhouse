import { useEffect, useState } from 'react';
import { useUpdateStore } from '../../stores/updateStore';

export function usePreviewEligibility(): boolean | undefined {
  const previewChannel = useUpdateStore((s) => s.settings.previewChannel);
  const previewSaveRevision = useUpdateStore((s) => s.previewSaveRevision);
  const [eligible, setEligible] = useState<boolean>();
  useEffect(() => {
    let readVersion = 0;
    const refresh = () => {
      // Keep the last confirmed eligibility while ordinary theme changes are checked.
      const version = ++readVersion;
      void window.clubhouse.app.isPreviewEligible().then(
        (isPreview) => { if (version === readVersion) setEligible(isPreview); },
        () => { if (version === readVersion) setEligible(false); },
      );
    };
    // Paired-host saves may change eligibility without mutating this window's update store.
    const unsubscribe = window.clubhouse.app.onThemeChanged(refresh);
    refresh();
    return () => { ++readVersion; unsubscribe(); };
  }, [previewChannel, previewSaveRevision]);
  return eligible;
}
