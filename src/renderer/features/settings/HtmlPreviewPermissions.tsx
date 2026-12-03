import { useEffect, useState } from 'react';
import type { HtmlPreviewPermission } from '../../../shared/html-preview';
import { SettingsSection } from './SettingsLayout';
export function HtmlPreviewPermissions() {
  const api = window.clubhouse?.htmlPreview;
  const [choices, setChoices] = useState<HtmlPreviewPermission[]>([]);
  const [failure, setFailure] = useState(false);
  useEffect(() => {
    let cancelled = false;
    if (api)
      void api.permissions().then(
        (result) => {
          if (!cancelled) {
            setChoices(result.choices);
            setFailure(!!result.unavailable);
          }
        },
        () => {
          if (!cancelled) setFailure(true);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [api]);
  const revoke = async (id: string) => {
    try {
      await api.revoke(id);
      const result = await api.permissions();
      setChoices(result.choices);
      setFailure(!!result.unavailable);
    } catch {
      // telemetry-exempt: private HTML/source/identity errors are represented by bounded UI reasons.
      setFailure(true);
    }
  };
  return (
    <SettingsSection title="HTML previews">
      <p className="text-xs text-ctp-subtext0">
        Remote content is blocked by default. Only choices you remember for a file or project appear here. Revoking also
        blocks affected open previews.
      </p>
      {failure ? (
        <p role="status">Saved HTML preview choices are unavailable.</p>
      ) : choices.length === 0 ? (
        <p className="text-xs">No remembered choices.</p>
      ) : (
        <ul>
          {choices.map((choice) => (
            <li key={choice.id} className="flex gap-2 text-xs py-2">
              <span>
                {choice.scope === 'file' ? 'File' : 'Project'}: {choice.label}
              </span>
              <button type="button" onClick={() => void revoke(choice.id)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
