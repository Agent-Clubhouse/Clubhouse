/** Main's shared admission gate, held from before create until cleanup drains. */
let call: symbol | null = null;
let sample: symbol | null = null;

export function isVoiceCallReserved(): boolean {
  return call !== null;
}

/** A voice sample is playing, starting or still draining. */
export function isVoiceSampleReserved(): boolean {
  return sample !== null;
}

/** Calls take priority over an existing sample, which the caller must drain. */
export function reserveVoiceCall(): (() => void) | null {
  if (call) return null;
  const owner = Symbol('call');
  call = owner;
  return () => { if (call === owner) call = null; };
}

export function reserveVoiceSample(): (() => void) | null {
  if (call || sample) return null;
  const owner = Symbol('sample');
  sample = owner;
  return () => { if (sample === owner) sample = null; };
}
