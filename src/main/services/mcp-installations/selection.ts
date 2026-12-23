export const installationActions = {
  list_mcp_installations: 'List installations',
  get_mcp_install_status: 'Read installation status',
  propose_mcp_install: 'Stage installation settings',
  apply_mcp_install: 'Apply installation',
  check_mcp_install_loaded: 'Check loaded status',
  verify_mcp_install: 'Verify installation identity',
  disconnect_mcp_install: 'Disconnect installation',
  reload_mcp_install: 'Reload agent',
} as const;
export type InstallationTool = keyof typeof installationActions;

export function isInstallationTool(name: unknown): name is InstallationTool {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(installationActions, name);
}

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const fields = {
  project: /^proj_[0-9]{13}_[a-z0-9]{6}$/,
  agent: /^durable_[0-9]{13}_(?:[a-z0-9]{6}|[0-9a-f]{16})$/,
  part: new RegExp('^asset-' + uuid + '$'),
  definition: new RegExp('^definition-' + uuid + '$'),
  settings: new RegExp('^settings-' + uuid + '$'),
  secretRef: new RegExp('^slot-' + uuid + '$'),
  mode: /^(local|revoke)$/,
};
type Field = keyof typeof fields;
export type Selection = Readonly<Record<'agent' | 'project', string> & Partial<Record<Field, string>>>;

export function installationSchema(name: InstallationTool) {
  const required: Field[] = ['project', 'agent'];
  if (name !== 'list_mcp_installations') required.push('part');
  if (name === 'propose_mcp_install') required.push('definition', 'settings');
  if (name === 'disconnect_mcp_install') required.push('mode');
  const keys: Field[] = name === 'propose_mcp_install' ? [...required, 'secretRef'] : required;
  // Keep the published schema portable. The parser enforces exact IDs and rejects extra keys.
  const properties = Object.fromEntries(keys.map(key => [key, key === 'mode'
    ? { type: 'string', enum: ['local', 'revoke'] }
    : { type: 'string', minLength: 1, maxLength: 64 }]));
  return { type: 'object' as const, properties, required };
}

/** Shared by the bridge before logging and by direct calls before any call key. */
export function parseInstallationCall(name: unknown, args: unknown): Selection | null {
  try {
    if (!isInstallationTool(name) || !args || typeof args !== 'object'
      || ![Object.prototype, null].includes(Object.getPrototypeOf(args))) return null;
    const { properties, required } = installationSchema(name);
    const values: Partial<Record<Field, string>> = {};
    for (const key of Reflect.ownKeys(args)) {
      if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(properties, key)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(args, key);
      const field = key as Field;
      if (!descriptor?.enumerable || typeof descriptor.value !== 'string' || descriptor.value.length > 64
        || !fields[field].test(descriptor.value)) return null;
      values[field] = descriptor.value;
    }
    return required.every(key => Object.prototype.hasOwnProperty.call(values, key))
      ? Object.freeze(values) as Selection : null;
  } catch {
    // telemetry-exempt: malformed inputs must never be logged.
    return null;
  }
}
