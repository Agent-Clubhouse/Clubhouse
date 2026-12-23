import type { AgentRuntimeMode, ChatDriverId, ChatRuntimeSettings } from '../../../../shared/chat';

/** Parity cases for the Dispatcher's Chat / CLI preference (#5462). Expected values are spelled out here, not resolved. */
export interface RuntimePreferenceCase {
  name: string;
  provider: string;
  runtimeMode: AgentRuntimeMode | undefined;
  chatEnabled: boolean;
  providerRuntime: ChatRuntimeSettings;
  mode: AgentRuntimeMode;
  driver: ChatDriverId | undefined;
}

interface Cli {
  provider: string;
  saved: ChatDriverId;
  /** The driver with none saved, and with `saved` saved. */
  unsetDriver: ChatDriverId | undefined;
  savedDriver: ChatDriverId | undefined;
}

const CLIS: Cli[] = [
  // The stream-json driver is gone, so a saved choice of it counts as none (#5498).
  { provider: 'claude-code', saved: 'claude_stream_json', unsetDriver: undefined, savedDriver: undefined },
  { provider: 'codex-cli', saved: 'codex_app_server', unsetDriver: undefined, savedDriver: 'codex_app_server' },
  // Copilot has one chat driver, and a saved one is never read.
  { provider: 'copilot-cli', saved: 'claude_stream_json', unsetDriver: 'copilot_sdk', savedDriver: 'copilot_sdk' },
  { provider: 'antigravity-cli', saved: 'antigravity_acp', unsetDriver: undefined, savedDriver: 'antigravity_acp' },
];

const RUNTIME_MODES: Array<AgentRuntimeMode | undefined> = [undefined, 'chat', 'terminal'];

export const RUNTIME_PREFERENCE_CASES: RuntimePreferenceCase[] = CLIS.flatMap((cli) => RUNTIME_MODES.flatMap((runtimeMode) => [true, false].flatMap((chatEnabled) => {
  const settings: Array<{ label: string; entry: ChatRuntimeSettings[string] | undefined; mode: AgentRuntimeMode; driver: ChatDriverId | undefined }> = [
    { label: 'no setting', entry: undefined, mode: 'chat', driver: cli.unsetDriver },
    { label: 'set to chat', entry: { mode: 'chat' }, mode: 'chat', driver: cli.unsetDriver },
    { label: 'set to terminal', entry: { mode: 'terminal' }, mode: 'terminal', driver: cli.unsetDriver },
    { label: 'set to terminal with a driver', entry: { mode: 'terminal', driver: cli.saved }, mode: 'terminal', driver: cli.savedDriver },
  ];
  return settings.map((setting): RuntimePreferenceCase => ({
    name: `${cli.provider}, runtimeMode ${runtimeMode ?? 'unset'}, Chat ${chatEnabled ? 'on' : 'off'}, ${setting.label}`,
    provider: cli.provider,
    runtimeMode,
    chatEnabled,
    providerRuntime: setting.entry ? { [cli.provider]: setting.entry } : {},
    mode: chatEnabled ? runtimeMode ?? setting.mode : 'terminal',
    driver: chatEnabled ? setting.driver : undefined,
  }));
})));

/** A CLI set to Chat with a saved driver, which the cases above leave out. */
export const CHAT_DRIVER_PREFERENCE_CASES: RuntimePreferenceCase[] = CLIS.flatMap((cli) => RUNTIME_MODES.flatMap((runtimeMode) => [true, false].map((chatEnabled): RuntimePreferenceCase => ({
  name: `${cli.provider}, runtimeMode ${runtimeMode ?? 'unset'}, Chat ${chatEnabled ? 'on' : 'off'}, set to chat with a driver`,
  provider: cli.provider,
  runtimeMode,
  chatEnabled,
  providerRuntime: { [cli.provider]: { mode: 'chat', driver: cli.saved } },
  mode: chatEnabled ? runtimeMode ?? 'chat' : 'terminal',
  driver: chatEnabled ? cli.savedDriver : undefined,
}))));
