import type { AnnexSettings } from '../../shared/types';
import type { AnnexNetworkSettingsState } from '../../shared/annex-network-settings';
import { getSettings, networkEnabled } from './annex-settings';
import { annexNetworkProfile } from './annex-network-profile';
import { deliveryHash } from './annex-delivery-store';

export function readAnnexNetworkSettings(env: NodeJS.ProcessEnv = process.env): AnnexNetworkSettingsState {
  return summarizeAnnexNetworkSettings(getSettings(), env);
}

/** Pure projection for cache-only callers; unlike the legacy tool reader, never opens a store. */
export function summarizeAnnexNetworkSettings(saved: AnnexSettings, env: NodeJS.ProcessEnv = process.env): AnnexNetworkSettingsState {
  const profile = annexNetworkProfile(env, saved.loopbackOnly);
  const state: Omit<AnnexNetworkSettingsState, 'expected_state'> = {
    server_enabled: !!saved.enableServer,
    client_enabled: !!saved.enableClient,
    network_enabled: networkEnabled(saved),
    loopback_only: !!saved.loopbackOnly,
    effective_scope: profile.host === '127.0.0.1' ? 'loopback' : profile.host === '0.0.0.0' ? 'network' : 'selected_interface',
    discovery_enabled: profile.advertise && (!!saved.enableClient || !!saved.enableServer),
    process_restricted: env.CLUBHOUSE_ANNEX_LOOPBACK_ONLY === '1' || !!env.CLUBHOUSE_ANNEX_BIND_ADDRESS,
  };
  return { ...state, expected_state: deliveryHash(state) };
}

