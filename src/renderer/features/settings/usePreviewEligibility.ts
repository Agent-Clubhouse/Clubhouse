import { useEffect, useState } from 'react';
import { useUpdateStore } from '../../stores/updateStore';

export function usePreviewEligibility(): boolean {
  const previewChannel = useUpdateStore((s) => s.settings.previewChannel);
  const previewSaveRevision = useUpdateStore((s) => s.previewSaveRevision);
  const [showExperimental, setShowExperimental] = useState(false);
  useEffect(() => {
    let readVersion = 0;
    const refresh = () => {
      const version = ++readVersion;
      void window.clubhouse.app.isPreviewEligible().then(
        (isPreview) => { if (version === readVersion) setShowExperimental(isPreview); },
        () => { if (version === readVersion) setShowExperimental(false); },
      );
    };
    // Paired-host saves may change eligibility without mutating this window's update store.
    const unsubscribe = window.clubhouse.app.onThemeChanged(refresh);
    refresh();
    return () => { ++readVersion; unsubscribe(); };
  }, [previewChannel, previewSaveRevision]);
  return showExperimental;
}
