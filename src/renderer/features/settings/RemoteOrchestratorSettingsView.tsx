/** A paired computer's agent defaults: its CLIs, how agents start and what they may do. */
import { ACCESS_LEVELS, accessLabel, type AccessLevel } from '../../../shared/agent-access';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import type { RemoteDefaultAccessResponse, RemoteHeadlessSettingsResponse, RemoteOrchestratorSettingsResponse } from '../../../shared/remote-app-parity';
import type { SpawnMode } from '../../../shared/types';
import { textRole } from '../../components/typography';
import { Toggle } from '../../components/Toggle';
import { useRemoteRead } from '../../hooks/useRemoteRead';
import { RemoteAgentAppDefaults } from './RemoteAgentAppDefaults';
import { SettingsBlock, settingsError, SettingsField, SettingsSection, SettingsSelectField } from './SettingsLayout';
import { remoteControlReason } from './remoteCapabilityReasons';
import { CatalogFields, CatalogPage, type RemotePageProps, Status, useHostSettings } from './remotePageParts';

interface AgentDefaults {
  access: RemoteDefaultAccessResponse;
  headless: RemoteHeadlessSettingsResponse;
  orchestrators: RemoteOrchestratorSettingsResponse;
}

export function RemoteOrchestratorSettingsView(page: RemotePageProps) {
  const { fingerprint, hostName, connected, generation } = page;
  const controller = useHostSettings(page);
  const defaults = useRemoteRead<AgentDefaults>(page, async () => {
    const [access, headless, orchestrators] = await Promise.all([
      window.clubhouse.annexClient.appGetDefaultAccess(fingerprint),
      window.clubhouse.annexClient.appGetHeadlessSettings(fingerprint),
      window.clubhouse.annexClient.appGetOrchestratorSettings(fingerprint),
    ]);
    return { access, headless, orchestrators };
  }, `Could not read agent defaults on ${hostName}.`);
  const { access, headless, orchestrators } = defaults.value ?? {};
  const locked = !connected || defaults.saving;

  const save = (what: string, change: (now: AgentDefaults) => Promise<Partial<AgentDefaults>>) => {
    void defaults.save(async (now) => {
      const changed = await change(now);
      return (current) => ({ ...current, ...changed });
    },
      (err) => (err instanceof Error && err.message ? err.message : `Could not update ${what} on ${hostName}.`));
  };
  const toggleCli = (providerId: string, turnOn: boolean) => save('enabled CLIs', async ({ orchestrators: { settings, revision } }) => ({
    orchestrators: await window.clubhouse.annexClient.appSaveOrchestratorSettings(fingerprint, {
      expectedRevision: revision,
      enabled: [...settings.enabled.filter((id) => id !== providerId), ...(turnOn ? [providerId] : [])],
    }),
  }));
  const toggleHookServer = (providerId: string, enabled: boolean) => save('hook server setting', async (now) => ({
    orchestrators: await window.clubhouse.annexClient.appSetOrchestratorHookServer(fingerprint, {
      expectedRevision: now.orchestrators.revision,
      orchestratorId: providerId,
      enabled,
    }),
  }));

  return (
    <CatalogPage
      page={page}
      controller={controller}
      reads={[defaults]}
      title="Agents & CLIs"
      description="Chat view, per-CLI defaults and app agent preferences."
      testId="remote-orchestrators-settings"
    >
      {defaults.error && <p role="alert" className={`${settingsError} mt-3`}>{defaults.error}</p>}

      <SettingsSection title="Chat and view defaults">
        <CatalogFields
          page={page}
          controller={controller}
          keys={[
            ['experimental.chat', 'Chat view'], ['experimental.richChatContent', 'Rich chat content'],
            'chatRuntime.claude-code', 'chatRuntime.codex-cli', 'chatRuntime.copilot-cli', 'chatRuntime.antigravity-cli',
          ]}
        />
      </SettingsSection>

      <SettingsSection title="New agent defaults">
        {access && (
          <SettingsSelectField label="Default access" help={`Starting access level for new agents created on ${hostName}.`}
            value={access.level}
            disabled={locked}
            onChange={(value) => {
              const level = value as AccessLevel;
              save('default access', async (now) => ({
                access: await window.clubhouse.annexClient.appSetDefaultAccess(fingerprint, { expectedRevision: now.access.revision, level }),
              }));
            }}
            className="cursor-pointer"
            options={ACCESS_LEVELS.map((level) => ({ value: level, label: accessLabel(level) }))}
          />
        )}

        {headless && (
          <SettingsSelectField label="Quick agent mode" help={`Default spawn mode for quick agents on ${hostName}.`}
            value={headless.defaultMode}
            disabled={locked}
            onChange={(value) => {
              const defaultMode = value as SpawnMode;
              save('quick agent mode', async (now) => ({
                headless: await window.clubhouse.annexClient.appSaveHeadlessSettings(fingerprint, { expectedRevision: now.headless.revision, defaultMode }),
              }));
            }}
            className="cursor-pointer"
            options={[
              { value: 'headless', label: 'Headless' },
              { value: 'interactive', label: 'Interactive' },
            ]}
          />
        )}
      </SettingsSection>

      {orchestrators && (
        <SettingsSection title="CLIs and hook servers">
          {(orchestrators.registeredProviders ?? []).map((provider) => {
            const isEnabled = orchestrators.settings.enabled.includes(provider.id);
            const hookOn = orchestrators.settings.hookServerEnabled?.[provider.id] ?? Boolean(providerDescriptor(provider.id)?.hookServerDefaultEnabled);
            return (
              <SettingsField key={provider.id} label={provider.displayName}>
                <div className="flex items-center gap-3">
                  <Toggle
                    aria-label={`Enable ${provider.displayName}`}
                    checked={isEnabled}
                    disabled={locked}
                    onChange={(v) => toggleCli(provider.id, v)}
                  />
                  {isEnabled && (
                    <label className={`flex items-center gap-1.5 ${textRole.caption}`}>
                      <span>Hooks</span>
                      <Toggle
                        aria-label={`${provider.displayName} hook server`}
                        checked={hookOn}
                        disabled={locked}
                        onChange={(v) => toggleHookServer(provider.id, v)}
                      />
                    </label>
                  )}
                </div>
              </SettingsField>
            );
          })}
        </SettingsSection>
      )}

      {connected ? (
        <RemoteAgentAppDefaults key={`${fingerprint}:${generation}`} host={fingerprint} name={hostName} />
      ) : (
        <SettingsSection title="Agent app defaults">
          <SettingsBlock>
            <Status>Reconnect to {hostName} to read its agent app defaults.</Status>
          </SettingsBlock>
        </SettingsSection>
      )}

      <SettingsSection title="Local only settings">
        <SettingsField label="Sleep idle chat agents after" help={remoteControlReason('app.orchestrators.chat-idle-timeout', hostName)} disabled />
      </SettingsSection>
    </CatalogPage>
  );
}
