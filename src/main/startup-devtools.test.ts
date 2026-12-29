import { describe, expect, it, vi } from 'vitest';
import { openStartupDevTools } from './startup-devtools';

describe('openStartupDevTools', () => {
  it.each([
    ['opens for an unpackaged run', false, {}, true],
    ['opens in an unpackaged development run', false, { NODE_ENV: 'development' }, true],
    ['stays closed in a packaged app launched from a development environment', true, { NODE_ENV: 'development' }, false],
    ['stays closed in a packaged app', true, { NODE_ENV: 'production' }, false],
    ['stays closed for an E2E launch', false, { CLUBHOUSE_NO_STARTUP_DEVTOOLS: '1' }, false],
    ['stays closed for an E2E launch in development', false, { NODE_ENV: 'development', CLUBHOUSE_NO_STARTUP_DEVTOOLS: '1' }, false],
    ['ignores an empty switch', false, { CLUBHOUSE_NO_STARTUP_DEVTOOLS: '' }, true],
  ])('%s', (_name, isPackaged, env, opens) => {
    const openDevTools = vi.fn();
    openStartupDevTools({ webContents: { openDevTools } }, isPackaged, env as NodeJS.ProcessEnv);
    expect(openDevTools.mock.calls).toEqual(opens ? [[{ mode: 'detach' }]] : []);
  });
});
