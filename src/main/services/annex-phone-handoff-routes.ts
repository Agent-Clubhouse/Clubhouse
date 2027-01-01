/** Hand-offs as a phone lists them. */
import { isDisposedAgent } from '../../shared/agent-helpers';
import { MOBILE_COMMAND_TYPES } from '../../shared/mobile-control';
import { MOBILE_HANDOFF_COMMANDS } from '../../shared/mobile-handoffs';
import * as agentConfig from './agent-config';
import { findMobileAgent } from './annex-agent-lookup';
import { sendJson } from './annex-http';
import { callerOf } from './annex-peer-auth';
import { combinePrivateReadAssertions, sendPrivateJson } from './annex-private-read';
import type { AnnexRouteContext } from './annex-route';
import { mobileCommands } from './annex-sockets';
import { MobileControlError } from './mobile-control';
import { DISPATCHER_PROJECT_ID } from './mobile-dispatcher';
import { listMobileHandoffs, mobileHandoffTargets } from './mobile-handoff-reads';

/** Shares the authenticated command inventory; independent of rich chat content settings. */
export function handoffControlAvailable(principal: string | undefined): boolean {
  return !!principal && MOBILE_HANDOFF_COMMANDS.every(command => MOBILE_COMMAND_TYPES.includes(command));
}

function mobileHandoffReadRoute(targets: boolean) {
  return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
    const epoch = mobileCommands.epoch;
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, callerOf(ctx).whileWaiting(() => new MobileControlError('authorization_revoked', 403)));
    ctx.assertRecoveryCurrent = current;
    try {
      current();
      if (!handoffControlAvailable(ctx.mobilePrincipal)) throw new MobileControlError('handoffs_unavailable', 404);
      const configGeneration = agentConfig.agentConfigGeneration();
      const readCurrent = () => {
        current();
        if (agentConfig.agentConfigGeneration() !== configGeneration) throw new MobileControlError('handoffs_changed', 409);
      };
      ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, readCurrent);
      const agentId = decodeURIComponent(match[1]);
      const info = await findMobileAgent(agentId); readCurrent();
      if (!info || isDisposedAgent(info.config)) throw new MobileControlError('agent_not_found', 404);
      const query = new URL(ctx.url, 'https://localhost').searchParams;
      const data = targets ? await mobileHandoffTargets(agentId, query, readCurrent)
        : await listMobileHandoffs(agentId, info.project.id === DISPATCHER_PROJECT_ID ? undefined : info.project.id, query, readCurrent);
      readCurrent();
      const body = { version: 1, epoch, agentId, ...data };
      if (Buffer.byteLength(JSON.stringify(body)) > 2 * 1024 * 1024) throw new MobileControlError('handoffs_too_large', 413);
      sendPrivateJson(ctx.res, 200, body, readCurrent);
    } catch (error) {
      // telemetry-exempt: no store errors, task text, project paths or manifest internals.
      try { current(); } catch { /* telemetry-exempt: a retired authority is refused with 403 authorization_revoked. */ sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendJson(ctx.res, error instanceof MobileControlError ? error.statusCode : 503,
        { error: error instanceof MobileControlError ? error.code : 'handoffs_unavailable' });
    }
  }, { privateRead: true as const });
}
export const handleMobileHandoffsRoute = mobileHandoffReadRoute(false);
export const handleMobileHandoffTargetsRoute = mobileHandoffReadRoute(true);
