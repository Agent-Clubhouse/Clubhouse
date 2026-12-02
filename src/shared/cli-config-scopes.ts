/** Passive file snapshots, never a resolved CLI configuration or editable payload. */
export type CliConfigProvider = 'claude-code' | 'codex-cli' | 'copilot-cli';
export type CliConfigState = 'ok' | 'missing' | 'unsafe' | 'too-large' | 'directory' | 'unreadable' | 'invalid' | 'unavailable';
export interface CliConfigScope {
  scope: 'managed' | 'global';
  owner: 'admin' | 'user';
  readOnly: true;
  label: string;
  file: string;
  state: CliConfigState;
  values: { key: string; value: string }[];
}
export interface CliConfigScopes {
  status: 'ok' | 'unavailable' | 'unsupported';
  scopes: CliConfigScope[];
}
