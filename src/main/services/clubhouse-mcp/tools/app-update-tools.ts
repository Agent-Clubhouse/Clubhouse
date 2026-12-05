import { getIdentity } from '../../annex-identity';
import { registerGlobalTool } from '../tool-registry';
import { checkAppUpdate, getAppUpdateStatus, requestAppUpdate } from '../../app-update-request';
import { appLog } from '../../log-service';
import { MobileControlError } from '../../mobile-control';
import type { McpToolResult } from '../types';

const COMPUTER_ARG = { type: 'string', description: 'Optional exact computer fingerprint from list_devices. Omit for the computer running this tool.' } as const;
const text = (value: unknown, isError = false): McpToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(isError && { isError: true }),
});

/** Only an optional computer. Anything else, such as an answer or a mode, is refused before any work. */
function computerArg(args: Record<string, unknown>): { ok: true; computer: string | null } | { ok: false } {
  if (Object.keys(args).some((key) => key !== 'computer')) return { ok: false };
  if (args.computer === undefined) return { ok: true, computer: null };
  if (typeof args.computer !== 'string' || !args.computer.trim()) return { ok: false };
  return { ok: true, computer: args.computer.toLowerCase() === getIdentity()?.fingerprint.toLowerCase() ? null : args.computer };
}

/** Fixed app wording crosses to the agent; unexpected diagnostics stay in local logs. */
function refusal(err: unknown, logMessage: string, fallback: string): McpToolResult {
  const message = err instanceof Error ? err.message : String(err);
  appLog('core:mcp', 'warn', logMessage, { meta: { reason: message } });
  if (err instanceof MobileControlError) return text(err.detail ?? err.code, true);
  if (err instanceof Error && err.name === 'RemoteAppUpdateRefusal') return text(err.message, true);
  return text(fallback, true);
}

export function registerAppUpdateTools(): void {
  registerGlobalTool('check_app_update', {
    description: 'Check for a Clubhouse update on this computer or a paired computer, as the person\'s Check for updates does. '
      + 'Returns the current version, the available version, and the state: none, available, downloading (with progress), ready, or unsupported; checking is true while a check is still running. '
      + 'A pending update request and its state are included. This never requests, approves or installs an update. To install, use request_app_update; the restart needs the person\'s approval on that computer.',
    inputSchema: { type: 'object', properties: { computer: COMPUTER_ARG }, additionalProperties: false },
  }, async (_agentId, args) => {
    const target = computerArg(args);
    if (!target.ok) return text('Give only an optional computer fingerprint from list_devices.', true);
    try {
      if (target.computer) {
        const { checkRemoteAppUpdate, RemoteAppUpdateRefusal } = await import('../../annex-client');
        try {
          return text({ computer: target.computer.toLowerCase(), checking: false, status: await checkRemoteAppUpdate(target.computer) });
        } catch (err) {
          if (err instanceof RemoteAppUpdateRefusal && err.code === 'update_check_running') {
            return text({ computer: target.computer.toLowerCase(), checking: true, status: null, reason: err.message });
          }
          throw err;
        }
      }
      try {
        return text({ checking: false, status: await checkAppUpdate() });
      } catch (err) {
        // The app's own refusals still have a readable status: a running check, or no self-update here.
        if (err instanceof MobileControlError && (err.code === 'update_check_running' || err.code === 'update_unsupported')) {
          return text({ checking: err.code === 'update_check_running', status: getAppUpdateStatus() });
        }
        throw err;
      }
    } catch (err) {
      // telemetry-exempt: refusal is logged and returned as a visible tool error.
      return refusal(err, 'Update check refused', 'The update could not be checked.');
    }
  }, { group: 'dispatcher', grant: { actions: ['app.update'], target: 'app' } });

  registerGlobalTool('request_app_update', {
    description: 'On this computer or a paired computer, ask the person to approve installing the ready Clubhouse update. '
      + 'The restart needs the person\'s approval on that computer: they choose Restart now, Restart when idle, or Cancel in Needs you there. '
      + 'This call only raises that approval. It never answers, approves or applies the update, even with an Allow grant. Do not retry to install it.',
    inputSchema: { type: 'object', properties: { computer: COMPUTER_ARG }, additionalProperties: false },
  }, async (_agentId, args) => {
    const target = computerArg(args);
    if (!target.ok) return text('Give only an optional computer fingerprint from list_devices.', true);
    try {
      if (target.computer) {
        const { requestRemoteAppUpdate } = await import('../../annex-client');
        const request = await requestRemoteAppUpdate(target.computer);
        return text({ computer: target.computer.toLowerCase(), request });
      }
      return text(await requestAppUpdate());
    } catch (err) {
      // telemetry-exempt: refusal is logged and returned as a visible tool error.
      return refusal(err, 'Update request refused', 'The update request could not be prepared. Try again on the desktop.');
    }
  }, { group: 'dispatcher', grant: { actions: ['app.update'], target: 'app', askHandledByTool: true } });
}
