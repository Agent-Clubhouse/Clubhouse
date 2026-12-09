/**
 * Which Azure resource Voice Live uses (#5296): paste a full resource ID, or
 * browse the ones the Azure CLI sign-in can read, grouped by subscription and
 * resource group. Main does the reading and the checking; nothing is listed
 * until the person asks.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { VoiceSettingsState } from '../../../shared/voice';
import {
  azureLoginCommand,
  parseAzureResourceId,
  type AzureVoiceResourceList,
  type AzureVoiceResourceRef,
  type AzureVoiceResourceSummary,
} from '../../../shared/voice-azure-resource';
import { Button } from '../../components/Button';
import { SettingsField, settingsError, settingsHelp, settingsInput } from './SettingsLayout';

/** The most resources drawn at once; searching narrows the rest. */
const MAX_SHOWN = 200;

interface SubscriptionGroup {
  id: string;
  name: string;
  groups: Array<{ name: string; resources: AzureVoiceResourceSummary[] }>;
}

function matching(resources: readonly AzureVoiceResourceSummary[], query: string): AzureVoiceResourceSummary[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return resources.filter((r) => {
    const text = `${r.name} ${r.resourceGroup} ${r.subscriptionName} ${r.subscriptionId} ${r.location}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Main sends the list ordered by subscription, then resource group. */
function grouped(resources: readonly AzureVoiceResourceSummary[]): SubscriptionGroup[] {
  const out: SubscriptionGroup[] = [];
  for (const r of resources) {
    let subscription = out[out.length - 1];
    if (subscription?.id !== r.subscriptionId) {
      subscription = { id: r.subscriptionId, name: r.subscriptionName, groups: [] };
      out.push(subscription);
    }
    let group = subscription.groups[subscription.groups.length - 1];
    if (group?.name !== r.resourceGroup) {
      group = { name: r.resourceGroup, resources: [] };
      subscription.groups.push(group);
    }
    group.resources.push(r);
  }
  return out;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Main's own message, without Electron's wrapper around a refused call. */
function refusal(err: unknown): string {
  const text = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '') : '';
  return text || 'Couldn’t use that resource.';
}

export interface AzureVoiceResourceFieldProps {
  resource: AzureVoiceResourceRef | undefined;
  disabled: boolean;
  onChanged: (next: VoiceSettingsState) => void;
}

export function AzureVoiceResourceField({ resource, disabled, onChanged }: AzureVoiceResourceFieldProps) {
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [list, setList] = useState<AzureVoiceResourceList | null>(null);
  const [listing, setListing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const inputId = useId();

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const shown = useMemo(() => (list?.ok ? matching(list.resources, query) : []), [list, query]);
  const chosen = resource ? parseAzureResourceId(resource.resourceId) : null;
  const locked = disabled || saving;

  const select = async (resourceId: string) => {
    setSaving(true);
    setError(null);
    try {
      const next = await window.clubhouse.voice.selectAzureResource({ resourceId });
      if (!live.current) return;
      setDraft('');
      onChanged(next);
    } catch (err) {
      // telemetry-exempt: main's fixed refusal, shown to the person; the saved choice stays as it was.
      if (live.current) setError(refusal(err));
    } finally {
      if (live.current) setSaving(false);
    }
  };

  const useDraft = () => {
    if (!parseAzureResourceId(draft)) {
      setError('Enter a full resource ID: /subscriptions/…/resourceGroups/…/providers/Microsoft.CognitiveServices/accounts/…');
      return;
    }
    void select(draft.trim());
  };

  const browse = async (refresh: boolean) => {
    setListing(true);
    setError(null);
    try {
      const next = await window.clubhouse.voice.listAzureResources(refresh);
      if (live.current) setList(next);
    } catch {
      // telemetry-exempt: shown to the person, who can paste the resource ID instead.
      if (live.current) setList({ ok: false, message: 'Couldn’t list Azure resources. Paste the resource ID instead.' });
    } finally {
      if (live.current) setListing(false);
    }
  };

  return (
    <SettingsField label="Azure resource" htmlFor={inputId}>
      <div className="flex flex-col gap-2 w-72 min-w-0" data-testid="voice-azure-resource">
        {resource && chosen && (
          <div className="flex items-start gap-2" data-testid="voice-azure-resource-chosen">
            <div className="flex-1 min-w-0 break-all">
              <p className="text-xs text-ctp-text">{chosen.name}</p>
              <p className={settingsHelp}>Resource group {chosen.resourceGroup}</p>
              <p className={settingsHelp}>Subscription {chosen.subscriptionId}</p>
              <p className={settingsHelp}>Tenant {resource.tenantId}</p>
            </div>
            <Button kind="ghost" disabled={locked} onClick={() => void select('')}>Stop using</Button>
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            id={inputId}
            type="text"
            className={`${settingsInput} flex-1 min-w-0`}
            placeholder="Paste a resource ID"
            aria-label="Azure resource ID"
            spellCheck={false}
            disabled={locked}
            value={draft}
            onChange={(e) => { setDraft(e.target.value); setError(null); }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !locked && draft.trim()) useDraft(); }}
          />
          <Button kind="ghost" disabled={locked || !draft.trim()} onClick={useDraft}>Use</Button>
        </div>
        <div className="flex items-center gap-2">
          {!list && (
            <Button kind="ghost" disabled={locked || listing} onClick={() => void browse(false)}>
              {listing ? 'Looking…' : 'Browse resources'}
            </Button>
          )}
          {list && (
            <Button kind="ghost" disabled={locked || listing} onClick={() => void browse(true)}>
              {listing ? 'Looking…' : 'Refresh'}
            </Button>
          )}
          {saving && <span className={settingsHelp} role="status">Checking with Azure…</span>}
        </div>
        {error && <p className={settingsError} role="alert">{error}</p>}
        {list?.ok === false && <p className={settingsError} role="alert">{list.message}</p>}
        {list?.ok && (
          <>
            <input
              type="search"
              className={settingsInput}
              placeholder="Search resources…"
              aria-label="Search resources"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="max-h-64 overflow-y-auto flex flex-col gap-2" data-testid="voice-azure-resource-list">
              {grouped(shown.slice(0, MAX_SHOWN)).map((subscription) => (
                <div key={subscription.id} role="group" aria-label={subscription.name} className="flex flex-col gap-1">
                  <p className="text-xs font-semibold text-ctp-text break-all">{subscription.name}</p>
                  {subscription.groups.map((group) => (
                    <div key={group.name} className="flex flex-col pl-2">
                      <p className={`${settingsHelp} break-all`}>{group.name}</p>
                      {group.resources.map((r) => {
                        const selected = r.resourceId.toLowerCase() === resource?.resourceId.toLowerCase();
                        return (
                          <button
                            key={r.resourceId}
                            type="button"
                            aria-pressed={selected}
                            disabled={locked}
                            className={`flex items-center gap-2 px-2 py-1 rounded-md text-xs text-left focus-ring disabled:opacity-60 ${selected ? 'bg-surface-1 text-ctp-text font-semibold ring-1 ring-inset ring-ctp-overlay1' : 'text-ctp-subtext1'}`}
                            onClick={() => { if (!selected) void select(r.resourceId); }}
                          >
                            <span className="break-all">{r.name}</span>
                            <span className="text-ctp-overlay1">{r.location}</span>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ))}
              {shown.length === 0 && (
                <p className={settingsHelp}>{list.resources.length === 0 ? 'No Azure AI Foundry resources found. Paste a resource ID instead.' : 'No resource matches.'}</p>
              )}
            </div>
            {shown.length > MAX_SHOWN && <p className={settingsHelp}>Showing the first {MAX_SHOWN} of {shown.length}. Search to narrow the list.</p>}
            {list.unreadableSubscriptions > 0 && (
              <p className={settingsHelp}>{count(list.unreadableSubscriptions, 'subscription')} couldn’t be read.</p>
            )}
            {list.signInTenants.map((tenantId) => (
              <p key={tenantId} className={`${settingsHelp} break-all`}>To include another tenant, run {azureLoginCommand(tenantId)}, then Refresh.</p>
            ))}
            {list.uncheckedSubscriptions > 0 && (
              <p className={settingsHelp}>{count(list.uncheckedSubscriptions, 'subscription')} {list.uncheckedSubscriptions === 1 ? 'wasn’t' : 'weren’t'} checked. Paste the resource ID if yours is missing.</p>
            )}
          </>
        )}
        <p className={settingsHelp}>
          Read with your Azure CLI sign-in; your az default subscription isn’t changed and no keys are stored.
        </p>
      </div>
    </SettingsField>
  );
}
