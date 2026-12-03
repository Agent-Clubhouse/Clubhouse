import type { MobileHandoffCommand } from '../../shared/mobile-control';
import { runHandoffByHand } from './handoff-by-hand';

/** Only the authenticated human command dispatcher calls this fixed service.
 * Ask is returned unchanged; a separate human grant.answer is required.
 */
export async function runMobileHandoff(command: MobileHandoffCommand, assertAuthorized: () => void, owner: string) {
  return runHandoffByHand(command, assertAuthorized, owner);
}
