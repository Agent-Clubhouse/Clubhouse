import { BUILTIN_THEMES } from '../../../../renderer/themes';
import { IPC } from '../../../../shared/ipc-channels';
import { getThemePair, THEME_PAIRS } from '../../../../shared/theme-pairs';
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
    description: 'Set an installed theme by theme_id. When paired themes are active, a concrete built-in selects its matching Light or Dark side and can switch away from Match my computer. Use pair_id to choose a pair and keep the current appearance. An Ask first settings.app.write grant records the exact call in Needs you; retry with the same arguments after approval.',
    inputSchema: {
      type: 'object',
      properties: {
        theme_id: { type: 'string', description: 'Installed built-in, plugin or custom theme id.' },
        pair_id: { type: 'string', description: 'Built-in pair id, such as horizon or graphite. Requires Preview and Paired themes in Settings > Experimental.' },
      },
    },
  }, async (agentId, args) => {
    try {
      // An old id of a theme that was replaced sets the replacement (#2755).
      const themeId = typeof args.theme_id === 'string' ? resolveThemeReplacement(args.theme_id) : args.theme_id;
      const pairId = typeof args.pair_id === 'string' ? args.pair_id : undefined;
      const validate = () => {
        const keys = Object.keys(args);
        const field = keys.length === 1 ? keys[0] : undefined;
        if (field === 'pair_id' && pairId && getThemePair(pairId)) {
          if (!themeService.getSettings().paired) throw new themeService.ThemePairsDisabledError();
          return;
        }
        const ids = installedIds();
        if (field !== 'theme_id' || typeof themeId !== 'string' || !ids.includes(themeId)) {
          const pairs = themeService.getSettings().paired ? ` Valid pair_ids: ${THEME_PAIRS.map((pair) => pair.id).join(', ')}.` : '';
          throw new Error(`Give an installed theme_id or an enabled pair_id. Valid theme ids: ${ids.join(', ')}.${pairs}`);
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
          const precondition = { prepare: async () => {}, check: assertAuthorized };
          if (pairId) await themeService.changeSelection({ pairId }, precondition);
          else await themeService.saveSettings({ themeId: themeId as string }, precondition);
        } catch (err) {
          if (err instanceof themeService.ThemePreviewChangedError || err instanceof themeService.ThemePairsDisabledError) {
            throw new Refused(err.message);
          }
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
      const appliedId = pairId ? themeService.getSettings().themeId : themeId as string;
      const response = { theme_id: appliedId, ...(pairId ? { pair_id: pairId } : {}) };
      // Saved. Anything failing from here on is reported as saved, not refused.
      try {
        themeChanged(appliedId);
        broadcastToAllWindows(IPC.APP.THEME_CHANGED);
        const annex = await import('../../annex-server');
        annex.broadcastThemeChanged();
      } catch (err) {
        // telemetry-exempt: logged; the caller is told the save happened.
        appLog('core:mcp', 'warn', 'set_theme saved but notifying windows failed', { meta: { agentId, error: err instanceof Error ? err.message : String(err) } });
        return textResult(JSON.stringify({ ...response, saved: true, note: 'The theme was saved, but open windows may not show it until they reload.' }));
      }
      return textResult(JSON.stringify(response));
    } catch (err) {
      // telemetry-exempt: the refusal is logged and returned to the caller.
      const message = err instanceof Error ? err.message : String(err);
      appLog('core:mcp', 'warn', 'set_theme failed or was refused', { meta: { agentId, error: message } });
      return textResult(message, true);
    }
  }, { grant: { ...GRANT, askHandledByTool: true } });
}
