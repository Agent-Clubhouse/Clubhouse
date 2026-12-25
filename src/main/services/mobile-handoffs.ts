import type { MobileHandoffCommand } from '../../shared/mobile-control';

/** Only the authenticated human command dispatcher calls this fixed service.
 * Ask is returned unchanged; a separate human grant.answer is required.
 */
export async function runMobileHandoff(command: MobileHandoffCommand, assertAuthorized: () => void, owner: string) {
  assertAuthorized();
  const { runHandoffByHand } = await import(/* webpackChunkName: "handoff" */ './handoff-by-hand');
  assertAuthorized();
  return runHandoffByHand(command, assertAuthorized, owner);
}
