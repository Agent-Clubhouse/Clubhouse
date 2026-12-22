// Each target is its own lazy chunk, never evaluated unless telemetry is
// enabled (spec §6.3).

export function loadSdk() {
  return import(/* webpackChunkName: "telemetry-sdk" */ './sdk');
}

export function loadAzureDestination() {
  return import(/* webpackChunkName: "telemetry-azure" */ './destinations/azure');
}

export function loadOtlpDestination() {
  return import(/* webpackChunkName: "telemetry-otlp" */ './destinations/otlp');
}

export function loadFramebriarDestination() {
  return import(/* webpackChunkName: "telemetry-framebriar" */ './destinations/framebriar');
}
