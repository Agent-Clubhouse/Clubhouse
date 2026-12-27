import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { useUIStore } from '../../stores/uiStore';
import { SettingsBlock, SettingsSection, settingsHelp } from './SettingsLayout';

/**
 * Shared Orchestration intro shown at the top of both the local and remote
 * Helpers settings pages (#3926).
 */
export function OrchestrationIntro() {
  const setSettingsSubPage = useUIStore((s) => s.setSettingsSubPage);
  return (
    <SettingsSection title="Orchestration">
      <SettingsBlock className="flex flex-col gap-2">
        <p className={`${textRole.body} text-ctp-subtext1`}>
          Any agent can start helpers. Turn on orchestration in the agent&apos;s own settings, on its Helpers page, and set how many helpers it may run.
        </p>
        <p className={settingsHelp}>Templates can turn it on for the agents made from them.</p>
        <div className="flex items-center gap-3 pt-1">
          <p className={`${settingsHelp} flex-1 min-w-0`}>Smart routing and the difficulty presets are on the Smart routing page.</p>
          <Button onClick={() => setSettingsSubPage('smart-selection')} data-testid="helpers-open-smart-selection">Open Smart routing</Button>
        </div>
      </SettingsBlock>
    </SettingsSection>
  );
}
