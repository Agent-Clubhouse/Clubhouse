/** Another computer's own actions, plugin marketplace, helper settings, app settings and sleep settings, as a person changes them there. */
import type { RemoteMarketplaceCatalog, RemoteMarketplaceIntent, RemoteMarketplaceOperation } from '../../shared/annex-marketplace';
import { isHostAvailability, type HostAvailability, type HostAvailabilityChange, type HostAvailabilityResult } from '../../shared/host-availability';
import type { RemoteActionsCatalog, RemoteActionHistory, RemoteActionIntent, RemoteActionReceipt, RemoteActionAdmission } from '../../shared/remote-actions';
import { parseRemoteAppSettings, type RemoteAppSettings, type RemoteAppSettingsPatch } from '../../shared/remote-app-settings';
import type { HelperSettingsAdmission, HelperSettingsIntent, HelperSettingsReceipt, RemoteHelperSettings } from '../../shared/remote-helper-settings';
import type { AnnexSend } from './annex-parity-call';
import { selectedHostRequest, selectedHostErrorCode, marketplaceErrorCode } from './annex-selected-host-request';

export function appRequestCalls(send: AnnexSend) {
  async function requestHumanActions<T>(fingerprint: string, route: string, intent?: RemoteActionIntent): Promise<T> {
    return selectedHostRequest<T>(send, fingerprint, `/api/v1/actions/${route}`, intent, !!intent, { timeoutMs: 30000, maxResponseBytes: 3 * 1024 * 1024, okStatuses: [200], notFoundCode: 'actions_not_supported_or_outcome_unknown', refusedCode: 'actions_request_refused', errorCode: selectedHostErrorCode(/^[a-z_]{1,100}$/) });
  }

  async function marketplaceRequest<T>(fingerprint: string, route: string, body?: RemoteMarketplaceIntent): Promise<T> {
    return selectedHostRequest<T>(send, fingerprint, `/api/v1/marketplace/${route}`, body, !!body, { timeoutMs: 30000, maxResponseBytes: 4 * 1024 * 1024, okStatuses: [200, 202], notFoundCode: 'marketplace_not_supported_or_outcome_unknown', refusedCode: 'marketplace_request_refused', errorCode: marketplaceErrorCode });
  }
  const requestActionsCatalog = (host: string) => requestHumanActions<RemoteActionsCatalog>(host, 'catalog');
  const requestActionsAdmission = (host: string) => requestHumanActions<RemoteActionAdmission>(host, 'admission');
  const requestActionsHistory = (host: string, id: string) => requestHumanActions<RemoteActionHistory>(host, `history/${encodeURIComponent(id)}`);
  const submitActionsIntent = (host: string, intent: RemoteActionIntent) => requestHumanActions<RemoteActionReceipt>(host, 'operations', intent);
  const requestActionsOutcome = (host: string, operation: string) => requestHumanActions<RemoteActionReceipt>(host, `operations/${encodeURIComponent(operation)}`);
  const requestMarketplaceCatalog = (fingerprint: string) => marketplaceRequest<RemoteMarketplaceCatalog>(fingerprint, 'catalog');
  const requestMarketplaceSubmit = (fingerprint: string, intent: RemoteMarketplaceIntent) => marketplaceRequest<RemoteMarketplaceOperation>(fingerprint, 'operations', intent);
  const requestMarketplaceStatus = (fingerprint: string, operation: string) => marketplaceRequest<RemoteMarketplaceOperation>(fingerprint, `operations/${encodeURIComponent(operation)}`);

  async function requestHelperSettingsRaw<T>(host: string, suffix = '', intent?: HelperSettingsIntent): Promise<T> {
    return selectedHostRequest<T>(send, host, `/api/v1/helper-settings${suffix}`, intent, !!intent, { timeoutMs: 30000, maxResponseBytes: 256 * 1024, okStatuses: [200], notFoundCode: 'helper_settings_not_supported_or_outcome_unknown', refusedCode: 'helper_settings_request_refused', errorCode: selectedHostErrorCode(/^[a-z_]{1,100}$/) });
  }
  const requestHelperSettings = (host: string) => requestHelperSettingsRaw<RemoteHelperSettings>(host);
  const requestHelperSettingsAdmission = (host: string) => requestHelperSettingsRaw<HelperSettingsAdmission>(host, '/admission');
  const submitHelperSettingsIntent = (host: string, intent: HelperSettingsIntent) => requestHelperSettingsRaw<HelperSettingsReceipt>(host, '/operations', intent);
  const requestHelperSettingsOutcome = (host: string, operation: string) => requestHelperSettingsRaw<HelperSettingsReceipt>(host, `/operations/${encodeURIComponent(operation)}`);

  /** A dedicated human settings path; no command epoch retry or mutation resubmission. */
  async function requestAppSettings(fingerprint: string, patch?: RemoteAppSettingsPatch, signal?: AbortSignal): Promise<RemoteAppSettings> {
    const response = await send(fingerprint, {
      method: patch ? 'PATCH' : 'GET', path: '/api/v1/app/settings', timeoutMs: 15_000, maxResponseBytes: 16 * 1024, signal,
      ...(patch && { body: JSON.stringify(patch), headers: { 'content-type': 'application/json' } }),
    });
    if (response.status !== 200) {
      if (response.status === 409) {
        let code: unknown;
        try { code = JSON.parse(response.body.toString('utf8'))?.error; }
        catch { /* telemetry-exempt: a malformed error body is an unconfirmed settings result. */ }
        throw new Error(code === 'settings_committed_connection_changed' ? 'app_settings_committed_connection_changed' : 'app_settings_changed');
      }
      throw new Error(response.status === 404 ? 'app_settings_not_supported' : 'app_settings_unconfirmed');
    }
    const body = parseRemoteAppSettings(JSON.parse(response.body.toString('utf8')));
    if (!body) throw new Error('app_settings_unconfirmed');
    return body;
  }

  /** Dedicated selected-host OS availability requests; a PATCH is never retried. */
  async function requestHostAvailability(fingerprint: string, signal?: AbortSignal): Promise<HostAvailability> {
    return requestAvailability(fingerprint, undefined, signal) as Promise<HostAvailability>;
  }
  async function patchHostAvailability(fingerprint: string, change: HostAvailabilityChange, signal?: AbortSignal): Promise<HostAvailabilityResult> {
    return requestAvailability(fingerprint, change, signal) as Promise<HostAvailabilityResult>;
  }
  async function requestAvailability(fingerprint: string, change?: HostAvailabilityChange, signal?: AbortSignal): Promise<HostAvailability | HostAvailabilityResult> {
    const response = await send(fingerprint, { method: change ? 'PATCH' : 'GET', path: '/api/v1/app/availability',
      timeoutMs: 15_000, maxResponseBytes: 16 * 1024, signal,
      ...(change && { body: JSON.stringify(change), headers: { 'content-type': 'application/json' } }),
    });
    if (response.status !== 200) throw new Error(response.status === 404 ? 'availability_not_supported' : response.status === 409 ? 'availability_changed' : 'availability_unconfirmed');
    const value = JSON.parse(response.body.toString('utf8'));
    if (change ? !value || !['applied', 'unchanged', 'unconfirmed'].includes(value.outcome) || !isHostAvailability(value.availability)
      || value.reason !== undefined && !['os-approval-required', 'os-state-unconfirmed', 'os-change-unconfirmed'].includes(value.reason) : !isHostAvailability(value)) {
      throw new Error('availability_unconfirmed');
    }
    return value;
  }

  return {
    requestActionsCatalog, requestActionsAdmission, requestActionsHistory, submitActionsIntent, requestActionsOutcome, requestMarketplaceCatalog,
    requestMarketplaceSubmit, requestMarketplaceStatus, requestHelperSettings, requestHelperSettingsAdmission, submitHelperSettingsIntent,
    requestHelperSettingsOutcome, requestAppSettings, requestHostAvailability, patchHostAvailability,
  };
}
