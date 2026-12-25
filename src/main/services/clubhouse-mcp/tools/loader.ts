let registered = false;
let pending: Promise<void> | null = null;

/**
 * Lazily loads and registers every Clubhouse MCP tool module in a single
 * async chunk so startup does not parse all ~50 tool modules before the
 * window opens. Concurrent callers share one load; failures clear `pending`
 * so a later attempt retries cleanly.
 */
export function ensureMcpToolsRegistered(): Promise<void> {
  if (registered) return Promise.resolve();
  if (pending) return pending;
  const load = import(/* webpackChunkName: "clubhouse-mcp-tools" */ './register-all')
    .then(({ registerClubhouseMcpTools }) => {
      if (!registered) {
        registerClubhouseMcpTools();
        registered = true;
      }
    })
    .finally(() => {
      if (pending === load) pending = null;
    });
  pending = load;
  return load;
}

/** For tests that clear the tool registry between cases. */
export function resetMcpToolsLoadedForTesting(): void {
  registered = false;
  pending = null;
}
