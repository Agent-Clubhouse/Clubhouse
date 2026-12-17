import { isListed } from '../../shared/managed-agents-types';
import { settingsChanged } from '../telemetry/feature-events';
import { IPC } from '../../shared/ipc-channels';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { managedAgents } from './managed-agents';
import { ManagedError } from './managed-agents/service';
import * as orchestration from './orchestration-settings';
import { GlobalHelperCapChangedError } from './orchestration-settings-errors';
import { AnnexHelperSettings, HelperSettingsError } from './annex-helper-settings';

export const annexHelperSettings = new AnnexHelperSettings({
  read: async () => {
    const service = managedAgents();
    const [templates, defaultTemplate, templateChoice] = await Promise.all([service.listTemplates(), service.defaultHelperTemplateId(), service.helperTemplateChoice()]);
    return { defaultTemplate, templateChoice, globalHelperCap: orchestration.getGlobalHelperCap(),
      templates: templates.filter(t => isListed(t) || t.id === defaultTemplate).map(t => ({ id: t.id, name: t.name })) };
  },
  change: async (change, current) => {
    const precondition = { prepare: async () => { current(); }, check: current };
    try {
      if (change.key === 'defaultTemplate') await managedAgents().setDefaultHelperTemplateId(change.value, { expected: change.expected, precondition });
      else if (change.key === 'templateChoice') await managedAgents().setHelperTemplateChoice(change.value, { expected: change.expected, precondition });
      else {
        await orchestration.saveSettings({ globalHelperCap: change.value }, { expectedCap: change.expected, precondition });
        try { settingsChanged('orchestration'); broadcastToAllWindows(IPC.APP.ORCHESTRATION_SETTINGS_CHANGED, orchestration.getSettings()); }
        catch { /* telemetry-exempt: a notification failure cannot reinterpret a committed setting as a refusal. */ }
      }
    } catch (err) {
      if (err instanceof ManagedError) throw new HelperSettingsError(`helper_settings_${err.code}`);
      if (err instanceof GlobalHelperCapChangedError) throw new HelperSettingsError('helper_settings_stale');
      throw err;
    }
  },
});
