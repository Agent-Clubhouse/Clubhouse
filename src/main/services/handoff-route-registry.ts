/**
 * Lightweight per-module-graph registry for lazy handoff handlers.
 *
 * Production loads `handoff-host` and `handoff-artifact-host` on demand so the
 * handoff graph stays out of the eager `main/index.js` bundle. Multi-desktop
 * tests that isolate two in-process servers via `vi.resetModules()` import
 * `handoff-host` into each desktop's module graph before requests arrive;
 * checking this registry first preserves module-graph isolation across dynamic
 * `import()` calls.
 */
import type * as HandoffHostModule from './handoff-host';
import type * as HandoffArtifactHostModule from './handoff-artifact-host';

export type HandoffHostBindings = Pick<
  typeof HandoffHostModule,
  'receiveNetworkHandoff' | 'receiveHandoffTransfer' | 'readHandoffState' | 'localHandoffAgent' | 'readHandoffTargets'
>;

export type HandoffArtifactHostBindings = Pick<typeof HandoffArtifactHostModule, 'artifactHost'>;

let handoffHostBindings: HandoffHostBindings | null = null;
let artifactHostBindings: HandoffArtifactHostBindings | null = null;

export function registerHandoffHostBindings(bindings: HandoffHostBindings): void {
  handoffHostBindings = bindings;
}

export function registerHandoffArtifactHostBindings(bindings: HandoffArtifactHostBindings): void {
  artifactHostBindings = bindings;
}

export async function loadHandoffHost(): Promise<HandoffHostBindings> {
  if (handoffHostBindings) return handoffHostBindings;
  return import(/* webpackChunkName: "handoff" */ './handoff-host');
}

export async function loadHandoffArtifactHost(): Promise<HandoffArtifactHostBindings> {
  if (artifactHostBindings) return artifactHostBindings;
  return import(/* webpackChunkName: "handoff" */ './handoff-artifact-host');
}
