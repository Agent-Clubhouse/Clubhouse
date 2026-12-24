import { useState } from 'react';
import { usePluginStore } from '../../plugins/plugin-store';
import { NoticeBar } from '../../components/NoticeBar';
import { NoticeCard } from '../../components/NoticeCard';
import { Button } from '../../components/Button';

/** `bar` is the classic strip; `card` is the new chrome's sidebar notice (#2014). */
export function PermissionViolationBanner({ variant = 'bar' }: { variant?: 'bar' | 'card' } = {}) {
  const violations = usePluginStore((s) => s.permissionViolations);
  const clearPermissionViolation = usePluginStore((s) => s.clearPermissionViolation);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  const visible = violations.filter((v) => !dismissed.has(v.pluginId));
  if (visible.length === 0) return null;

  const dismissOne = (pluginId: string) => {
    setDismissed((prev) => new Set(prev).add(pluginId));
    clearPermissionViolation(pluginId);
  };

  if (variant === 'card') {
    return (
      <>
        {visible.map((v) => (
          <NoticeCard key={v.pluginId} urgent tone="error" title="Plugin disabled" meta={v.pluginName} testId="permission-violation-banner"
            actions={<Button kind="quiet" onClick={() => dismissOne(v.pluginId)}>Dismiss</Button>}>
            {v.pluginName} tried to use <code className="font-mono text-ctp-subtext1">api.{v.apiName}</code> without
            the <code className="font-mono text-ctp-subtext1">{v.permission}</code> permission.
          </NoticeCard>
        ))}
      </>
    );
  }

  return (
    <>
      {visible.map((v) => (
        <NoticeBar key={v.pluginId} tone="error" icon="blocked" testId="permission-violation-banner" onDismiss={() => dismissOne(v.pluginId)}>
          Plugin <strong>{v.pluginName}</strong> was disabled: it tried to use{' '}
          <code className="text-xs font-mono bg-ctp-error/20 px-1 py-0.5 rounded">api.{v.apiName}</code>{' '}
          without the required{' '}
          <code className="text-xs font-mono bg-ctp-error/20 px-1 py-0.5 rounded">{v.permission}</code>{' '}
          permission.
        </NoticeBar>
      ))}
    </>
  );
}
