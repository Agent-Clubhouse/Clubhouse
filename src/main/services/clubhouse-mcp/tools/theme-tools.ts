import { BUILTIN_THEMES } from '../../../../renderer/themes';
import { IPC } from '../../../../shared/ipc-channels';
import { resolveThemeReplacement } from '../../../../shared/theme-replacements';
import { broadcastToAllWindows } from '../../../util/ipc-broadcast';
import { themeChanged } from '../../../telemetry/feature-events';
import { getPluginThemes } from '../../plugin-theme-store';
import * as themeService from '../../theme-service';
import { getAgentGrantRevision } from '../../agent-grants-store';
import { callApprovalVersion } from '../../grant-requests';
import { askFirst } from '../ask-first';
import { checkToolGrant, type AskedAction } from '../grant-check';
import { registerGlobalTool } from '../tool-registry';
import { appLog } from '../../log-service';
import { textResult } from '../tool-result';

/** The grant as it stands now: Ask first is reported, never left out. */
const GRANT = { actions: ['settings.app.write'], target: 'app' } as const;
/** The write found Ask first with no approval for this call: nothing was written. */
class ApprovalNeeded extends Error { constructor(readonly asks: AskedAction[]) { super('approval needed'); } }
/** The write found the call refused or the theme gone: nothing was written. */
class Refused extends Error {}
/** The save itself failed: it may or may not be on disk. */
class SaveOutcomeUnknown extends Error {}

function installedIds(): string[] {
  return [...new Set([...Object.keys(BUILTIN_THEMES), ...getPluginThemes().map((theme) => theme.id)])].sort();
}

export function registerThemeTools(): void {
  registerGlobalTool('set_theme', {
    description: 'Set the app theme to an installed theme id. An Ask first settings.app.write grant records the exact call in Needs you; retry with the same arguments after approval. An unknown id returns the valid installed ids.',
    inputSchema: { type: 'object', properties: { theme_id: { type: 'string', description: 'Installed built-in, plugin or custom theme id.' } }, required: ['theme_id'] },
  }, async (agentId, args) => {
    try {
      // An old id of a theme that was replaced sets the replacement (#2755).
      const themeId = typeof args.theme_id === 'string' ? resolveThemeReplacement(args.theme_id) : args.theme_id;
      const validate = () => {
        const ids = installedIds();
        if (Object.keys(args).some((key) => key !== 'theme_id') || typeof themeId !== 'string' || !ids.includes(themeId)) {
          throw new Error(`Give theme_id as an installed theme id. Valid ids: ${ids.join(', ')}.`);
        }
      };
      validate();
      // A person's approval counts for this call only, and only while the
      // permissions it was given under are unchanged.
      let approval: { version: number; revision: string } | undefined;
      const capture = () => ({ version: callApprovalVersion(agentId), revision: getAgentGrantRevision(agentId) });
      const check = checkToolGrant(agentId, GRANT, args);
      if (check.ok === false) {
        if (check.reason !== 'ask_first') return textResult(check.message, true);
        const under = capture();
        const asked = await askFirst(agentId, 'set_theme', args, check.asks);
        if (asked.kind === 'asked') return textResult(asked.text);
        approval = under;
      }
      // Checked again just before the write, with Ask first counted: the grant
      // can tighten while this call waits behind another settings write.
      const assertAuthorized = () => {
        try { validate(); } catch (err) { throw new Refused(err instanceof Error ? err.message : String(err)); }
        const current = checkToolGrant(agentId, GRANT, args);
        if (current.ok === true) return;
        if (current.reason !== 'ask_first') throw new Refused(current.message);
        const now = capture();
        if (approval && approval.version === now.version && approval.revision === now.revision) return;
        throw new ApprovalNeeded(current.asks);
      };
      const save = async () => {
        assertAuthorized();
        try {
          await themeService.saveSettings({ themeId: themeId as string }, { prepare: async () => {}, check: assertAuthorized });
        } catch (err) {
          if (err instanceof Refused || err instanceof ApprovalNeeded) throw err;
          throw new SaveOutcomeUnknown(`The theme change may or may not have been saved: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      // Each time the write finds Ask first without a current approval for
      // this call, the person is asked (a Needs you request) and nothing is
      // written. Only a fresh human approval of this exact call lets it try
      // again, so this repeats at most once per answer.
      for (;;) {
        try {
          await save();
          break;
        } catch (err) {
          if (err instanceof Refused) return textResult(err.message, true);
          if (!(err instanceof ApprovalNeeded)) throw err;
          const under = capture();
          const asked = await askFirst(agentId, 'set_theme', args, err.asks);
          if (asked.kind === 'asked') return textResult(asked.text);
          approval = under;
        }
      }
      // Saved. Anything failing from here on is reported as saved, not refused.
      try {
        themeChanged(themeId as string);
        broadcastToAllWindows(IPC.APP.THEME_CHANGED);
        const annex = await import('../../annex-server');
        annex.broadcastThemeChanged();
      } catch (err) {
        // telemetry-exempt: logged; the caller is told the save happened.
        appLog('core:mcp', 'warn', 'set_theme saved but notifying windows failed', { meta: { agentId, error: err instanceof Error ? err.message : String(err) } });
        return textResult(JSON.stringify({ theme_id: themeId, saved: true, note: 'The theme was saved, but open windows may not show it until they reload.' }));
      }
      return textResult(JSON.stringify({ theme_id: themeId }));
    } catch (err) {
      // telemetry-exempt: the refusal is logged and returned to the caller.
      const message = err instanceof Error ? err.message : String(err);
      appLog('core:mcp', 'warn', 'set_theme failed or was refused', { meta: { agentId, error: message } });
      return textResult(message, true);
    }
  }, { grant: { ...GRANT, askHandledByTool: true } });
}
