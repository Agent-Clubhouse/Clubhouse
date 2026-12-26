import { afterEach, describe, expect, it, vi } from 'vitest';
import * as registry from '../tool-registry';
import { stopMessageFileCleanup } from './message-file-store';
import { registerClubhouseMcpTools } from './register-all';

describe('Clubhouse MCP startup', () => {
  afterEach(async () => {
    registry._resetForTesting();
    await stopMessageFileCleanup();
  });

  it('installs every reviewed tool exactly once', () => {
    // The registry rejects duplicate templates, but a second global replaces the first.
    const globals = vi.spyOn(registry, 'registerGlobalTool');
    registerClubhouseMcpTools();
    const tools = registry.listToolGrants();
    expect(tools.map(({ kind, name }) => `${kind}:${name}`).sort())
      .toEqual(registry._annotationCatalogKeysForTesting().sort());
    expect(globals).toHaveBeenCalledTimes(tools.filter(tool => tool.kind === 'global').length);
  });

  it('stops and propagates a registration failure to the loader', () => {
    const failure = new Error('registry unavailable');
    const globals = vi.spyOn(registry, 'registerGlobalTool').mockImplementationOnce(() => { throw failure; });
    expect(registerClubhouseMcpTools).toThrow(failure);
    expect(globals).toHaveBeenCalledOnce();
  });
});
