import { RepositoryImportsPanel } from '../projects/RepositoryImports';
import { SettingsBlock, SettingsPage } from './SettingsLayout';
import { useSettingsHost } from './settingsHostStore';

/**
 * Settings > Repository imports (#4700): proper home inside Settings for viewing
 * and managing repository imports on this computer or the selected paired computer.
 */
export function RepositoryImportsSettingsView() {
  const { satellite, hostId, hostName } = useSettingsHost();

  return (
    <SettingsPage
      title="Repository imports"
      description={satellite
        ? `Recorded and active repository imports on ${hostName}.`
        : 'Recorded and active repository imports on this computer.'}
      testId="repository-imports-settings"
    >
      <SettingsBlock className="mt-[22px]">
        <RepositoryImportsPanel machine={hostId} computer={satellite ? hostName : null} />
      </SettingsBlock>
    </SettingsPage>
  );
}
