/** Shared policy values; kept free of service initialization for direct tests. */
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;
export const RECONNECT_JITTER = 0.5;
export const UNKNOWN_PEER_PROBE_MS = 10 * 60_000;
export const NETWORK_REDIAL_BASE_MS = 1_000;
export const NETWORK_REDIAL_MAX_MS = 30_000;
export const NETWORK_REDIAL_JITTER = 0.5;
export const UPDATE_RETRY_COUNT = 3;
export const UPDATE_RETRY_BASE_MS = 5_000;
export const UPDATE_RETRY_CAP_MS = Number.MAX_VALUE;
export const DELIVERY_RETRY_BASE_MS = 60_000;
export const DELIVERY_RETRY_MAX_MS = 60 * 60_000;
export const DELIVERY_RETRY_MAX_ATTEMPT = 6;
// Seconds: base 30 preserves attempt zero; the first sent attempt waits 60s.
export const REVOCATION_RETRY_BASE_SECONDS = 30;
export const REVOCATION_RETRY_CAP_SECONDS = 86400;
export const REVOCATION_RETRY_MAX_ATTEMPT = 12;
