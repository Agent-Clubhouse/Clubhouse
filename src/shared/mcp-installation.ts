/** The agent on one host that owns a plugin MCP selection. */
export interface InstallationOwner {
  readonly hostInstance: string;
  readonly projectRegistration: string;
  readonly agentIncarnation: string;
}
