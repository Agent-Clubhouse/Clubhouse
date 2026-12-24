import { usePluginUpdateStore } from '../../stores/pluginUpdateStore';
import { NoticeBar, NoticeBarButton } from '../../components/NoticeBar';
import { NoticeCard } from '../../components/NoticeCard';
import { Button } from '../../components/Button';

/** `bar` is the classic strip; `card` is the new chrome's sidebar notice (#2014). */
export function PluginUpdateBanner({ variant = 'bar' }: { variant?: 'bar' | 'card' } = {}) {
  const updates = usePluginUpdateStore((s) => s.updates);
  const incompatibleUpdates = usePluginUpdateStore((s) => s.incompatibleUpdates);
  const dismissed = usePluginUpdateStore((s) => s.dismissed);
  const updating = usePluginUpdateStore((s) => s.updating);
  const updateErrors = usePluginUpdateStore((s) => s.updateErrors);
  const dismiss = usePluginUpdateStore((s) => s.dismiss);
  const updateAll = usePluginUpdateStore((s) => s.updateAll);
  const updatePlugin = usePluginUpdateStore((s) => s.updatePlugin);
  const clearUpdateError = usePluginUpdateStore((s) => s.clearUpdateError);

  const hasErrors = Object.keys(updateErrors).length > 0;
  const isUpdating = Object.keys(updating).length > 0;
  const hasIncompatible = incompatibleUpdates.length > 0;

  // Show banner if there are updates available, incompatible updates, or unresolved errors
  if ((updates.length === 0 && !hasErrors && !hasIncompatible) || dismissed) return null;

  const pluginNames = updates.map((u) => u.pluginName);

  const handleUpdate = () => {
    if (updates.length === 1) {
      updatePlugin(updates[0].pluginId);
    } else {
      updateAll();
    }
  };

  if (variant === 'card') {
    const errorCount = Object.keys(updateErrors).length;
    if (updates.length === 0 && hasErrors) {
      return (
        <NoticeCard tone="error" title={errorCount === 1 ? 'Plugin reload failed' : `${errorCount} plugins failed to reload`} testId="plugin-update-banner"
          actions={<Button kind="quiet" onClick={() => Object.keys(updateErrors).forEach((id) => clearUpdateError(id))} data-testid="plugin-update-dismiss-btn">Dismiss</Button>}>
          <span data-testid="plugin-update-message">A restart may be needed.</span>
        </NoticeCard>
      );
    }
    if (updates.length === 0 && hasIncompatible) {
      const one = incompatibleUpdates.length === 1 ? incompatibleUpdates[0] : null;
      return (
        <NoticeCard tone="neutral" title={one ? 'Plugin update needs a newer Clubhouse' : `${incompatibleUpdates.length} plugin updates need a newer Clubhouse`} testId="plugin-update-banner"
          actions={<Button kind="quiet" onClick={dismiss} data-testid="plugin-update-dismiss-btn">Dismiss</Button>}>
          <span data-testid="plugin-update-message">
            {one ? `${one.pluginName} v${one.latestVersion} requires API ${one.requiredApi}.` : incompatibleUpdates.map((u) => u.pluginName).join(', ')}
          </span>
        </NoticeCard>
      );
    }
    return (
      <NoticeCard tone="success" title={updates.length === 1 ? 'Plugin update' : `${updates.length} plugin updates`}
        meta={updates.length === 1 ? `v${updates[0].latestVersion}` : undefined} testId="plugin-update-banner"
        actions={<>
          <Button kind="primary" onClick={handleUpdate} disabled={isUpdating} data-testid="plugin-update-btn">
            {isUpdating ? 'Updating…' : hasErrors ? 'Retry' : 'Update'}
          </Button>
          <Button kind="quiet" onClick={dismiss} data-testid="plugin-update-dismiss-btn">Later</Button>
        </>}>
        <span data-testid="plugin-update-message">{pluginNames.join(', ')}</span>
        {hasErrors && <span className="block text-ctp-error">{errorCount} failed to reload</span>}
        {hasIncompatible && (
          <span className="block" data-testid="plugin-incompatible-note">{incompatibleUpdates.length} more need a newer Clubhouse</span>
        )}
      </NoticeCard>
    );
  }

  const bar = { testId: 'plugin-update-banner', messageTestId: 'plugin-update-message', dismissTestId: 'plugin-update-dismiss-btn' };

  // If there are only errors (no pending updates), show error-only banner
  if (updates.length === 0 && hasErrors) {
    const errorIds = Object.keys(updateErrors);
    return (
      <NoticeBar {...bar} tone="peach" icon="warning" onDismiss={() => errorIds.forEach((id) => clearUpdateError(id))}>
        {errorIds.length === 1
          ? `Plugin reload failed — restart may be needed`
          : `${errorIds.length} plugins failed to reload — restart may be needed`}
      </NoticeBar>
    );
  }

  // Incompatible-only banner (no compatible updates, no errors)
  if (updates.length === 0 && !hasErrors && hasIncompatible) {
    const [first] = incompatibleUpdates;
    return (
      <NoticeBar {...bar} tone="neutral" icon="info" onDismiss={dismiss}>
        {incompatibleUpdates.length === 1
          ? `${first.pluginName} v${first.latestVersion} requires a newer version of Clubhouse (API ${first.requiredApi})`
          : `${incompatibleUpdates.length} plugin updates require a newer version of Clubhouse`}
      </NoticeBar>
    );
  }

  return (
    <NoticeBar {...bar} tone="success" icon="package" onDismiss={dismiss}
      actions={(
        <NoticeBarButton tone="success" onClick={handleUpdate} disabled={isUpdating}
          className="disabled:opacity-50 disabled:cursor-not-allowed" data-testid="plugin-update-btn">
          {isUpdating ? 'Updating...' : hasErrors ? 'Retry' : 'Update now'}
        </NoticeBarButton>
      )}
    >
      {updates.length === 1
        ? `Plugin update available: ${pluginNames[0]} v${updates[0].latestVersion}`
        : `${updates.length} plugin updates available: ${pluginNames.join(', ')}`}
      {hasErrors && (
        <span className="text-ctp-peach ml-2">
          ({Object.keys(updateErrors).length} failed to reload)
        </span>
      )}
      {hasIncompatible && (
        <span className="text-ctp-subtext0 ml-2" data-testid="plugin-incompatible-note">
          ({incompatibleUpdates.length} more need a newer Clubhouse)
        </span>
      )}
    </NoticeBar>
  );
}
