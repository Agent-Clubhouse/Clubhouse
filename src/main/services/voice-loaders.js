// Main's TypeScript compiler lowers import() to require(). Keep these imports
// in JavaScript so webpack emits a real async chunk. Share the file on disk,
// but evaluate only the requested module and its dependencies (a phone call
// must not initialize the desktop session). Module caching belongs to webpack.
export function loadVoiceSession() {
  return import(/* webpackChunkName: "voice-calls" */ './voice/voice-session-service');
}

export function loadVoiceBackends() {
  return import(/* webpackChunkName: "voice-calls" */ './voice/voice-backends');
}

export function loadVoicePreview() {
  return import(/* webpackChunkName: "voice-calls" */ './voice/voice-preview');
}

export function loadVoiceDisclosure() {
  return import(/* webpackChunkName: "voice-calls" */ './voice/disclosure');
}

export function loadVoiceControls() {
  return import(/* webpackChunkName: "voice-calls" */ './voice-control-settings');
}

export function loadGroupService() {
  return import(/* webpackChunkName: "voice-calls" */ './voice/group/group-call-service');
}

export function loadAnnexVoiceHost() {
  return import(/* webpackChunkName: "voice-calls" */ './annex-voice-host');
}

export function loadRemoteVoice() {
  return import(/* webpackChunkName: "voice-calls" */ './annex-voice-remote');
}
