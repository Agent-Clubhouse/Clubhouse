/**
 * Helper ownership: whoever starts a helper is in charge of it. Questions,
 * reports and shoulder taps go to that owner (owner-delivery), wait for it
 * while it sleeps (owner-inbox), and remind it about helpers it might forget
 * (helper-tap-watcher). Nothing here answers a prompt or sleeps, disposes or
 * deletes an agent.
 */

import { startOwnerDelivery } from './owner-delivery';
import { startHelperTapWatcher } from './helper-tap-watcher';

export function startHelperOwnership(): void {
  startOwnerDelivery();
  startHelperTapWatcher();
}
