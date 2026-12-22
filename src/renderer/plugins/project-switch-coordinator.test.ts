import { describe, it, expect, vi } from 'vitest';
import { createProjectPluginSwitchCoordinator, type ProjectPluginSwitch } from './project-switch-coordinator';

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup() {
  const coordinator = createProjectPluginSwitchCoordinator();
  const switchPlugins = vi.fn<ProjectPluginSwitch['switchPlugins']>(async () => {});
  const target = (projectId: string, overrides: Partial<ProjectPluginSwitch> = {}): ProjectPluginSwitch => ({
    projectId,
    projectPath: `/src/${projectId}`,
    ready: Promise.resolve(),
    prepare: async () => {},
    switchPlugins,
    ...overrides,
  });
  return { coordinator, switchPlugins, target };
}

describe('createProjectPluginSwitchCoordinator', () => {
  it('records a project as active only after its switch completes', async () => {
    const { coordinator, switchPlugins, target } = setup();
    const gate = deferred();
    switchPlugins.mockImplementationOnce(() => gate.promise);

    const done = coordinator.request(target('a'));
    await vi.waitFor(() => expect(switchPlugins).toHaveBeenCalled());
    expect(coordinator.activeProjectId()).toBeNull();

    gate.resolve();
    await done;
    expect(coordinator.activeProjectId()).toBe('a');
  });

  it('finishes an in-flight switch when the same target is requested again', async () => {
    const { coordinator, switchPlugins, target } = setup();
    const gate = deferred();
    const prepareAgain = vi.fn(async () => {});

    const first = coordinator.request(target('a', { prepare: () => gate.promise }));
    await coordinator.request(target('a', { prepare: prepareAgain }));
    gate.resolve();
    await first;

    expect(prepareAgain).not.toHaveBeenCalled();
    expect(switchPlugins.mock.calls).toEqual([[null, 'a', '/src/a']]);
  });

  it('activates a project that was only listed after it was selected', async () => {
    const { coordinator, switchPlugins, target } = setup();
    await coordinator.request(null);
    await coordinator.request(target('a'));
    expect(switchPlugins.mock.calls).toEqual([[null, 'a', '/src/a']]);
  });

  it('removes the previous project\'s plugins after a visit to Home', async () => {
    const { coordinator, switchPlugins, target } = setup();
    await coordinator.request(target('a'));
    await coordinator.request(null);
    expect(coordinator.activeProjectId()).toBe('a');

    await coordinator.request(target('b'));
    expect(switchPlugins.mock.calls).toEqual([[null, 'a', '/src/a'], ['a', 'b', '/src/b']]);
  });

  it('does not deactivate a project that is reopened from Home', async () => {
    const { coordinator, switchPlugins, target } = setup();
    await coordinator.request(target('a'));
    await coordinator.request(null);
    await coordinator.request(target('a'));
    expect(switchPlugins).toHaveBeenLastCalledWith(null, 'a', '/src/a');
  });

  it('drops a pending switch when Home is opened', async () => {
    const { coordinator, switchPlugins, target } = setup();
    const gate = deferred();
    const pending = coordinator.request(target('a', { prepare: () => gate.promise }));
    await coordinator.request(null);
    gate.resolve();
    await pending;
    expect(switchPlugins).not.toHaveBeenCalled();
  });

  it('switches from the really active project when a config load is superseded', async () => {
    const { coordinator, switchPlugins, target } = setup();
    await coordinator.request(target('a'));

    const gate = deferred();
    const entered = deferred();
    let superseded: boolean | undefined;
    const b = coordinator.request(target('b', {
      prepare: async (isSuperseded) => {
        entered.resolve();
        await gate.promise;
        superseded = isSuperseded();
      },
    }));
    await entered.promise;
    // C must not wait for B's config load.
    await coordinator.request(target('c'));
    gate.resolve();
    await b;

    expect(superseded).toBe(true);
    expect(switchPlugins.mock.calls).toEqual([[null, 'a', '/src/a'], ['a', 'c', '/src/c']]);
  });

  it('passes the real previous project when superseded while waiting for the plugin system', async () => {
    const { coordinator, switchPlugins, target } = setup();
    await coordinator.request(target('a'));

    const ready = deferred();
    const prepareB = vi.fn(async () => {});
    const b = coordinator.request(target('b', { ready: ready.promise, prepare: prepareB }));
    const c = coordinator.request(target('c', { ready: ready.promise }));
    ready.resolve();
    await Promise.all([b, c]);

    expect(prepareB).not.toHaveBeenCalled();
    expect(switchPlugins).toHaveBeenLastCalledWith('a', 'c', '/src/c');
  });

  it('runs one switch at a time and chains from the one that completed', async () => {
    const { coordinator, switchPlugins, target } = setup();
    await coordinator.request(target('a'));
    const gate = deferred();
    switchPlugins.mockImplementationOnce(() => gate.promise);

    const b = coordinator.request(target('b'));
    await vi.waitFor(() => expect(switchPlugins).toHaveBeenCalledTimes(2));
    const c = coordinator.request(target('c'));
    const d = coordinator.request(target('d'));
    await Promise.resolve();
    expect(switchPlugins).toHaveBeenCalledTimes(2);

    gate.resolve();
    await Promise.all([b, c, d]);
    expect(switchPlugins.mock.calls.slice(2)).toEqual([['b', 'd', '/src/d']]);
    expect(coordinator.activeProjectId()).toBe('d');
  });

  it('cleans up both sides of a failed switch on the next one', async () => {
    const { coordinator, switchPlugins, target } = setup();
    await coordinator.request(target('a'));
    switchPlugins.mockRejectedValueOnce(new Error('boom'));
    await expect(coordinator.request(target('b'))).rejects.toThrow('boom');
    expect(coordinator.activeProjectId()).toBe('a');

    switchPlugins.mockClear();
    await coordinator.request(target('c'));
    expect(switchPlugins.mock.calls).toEqual([['b', 'c', '/src/c'], ['a', 'c', '/src/c']]);
    expect(coordinator.activeProjectId()).toBe('c');
  });

  it('keeps working after a config load fails', async () => {
    const { coordinator, switchPlugins, target } = setup();
    await expect(coordinator.request(target('a', {
      prepare: async () => { throw new Error('no config'); },
    }))).rejects.toThrow('no config');

    await coordinator.request(target('b'));
    expect(switchPlugins.mock.calls).toEqual([[null, 'b', '/src/b']]);
  });

  it('does not report the failure of a superseded request', async () => {
    const { coordinator, target } = setup();
    const gate = deferred();
    const entered = deferred();
    const a = coordinator.request(target('a', {
      prepare: () => {
        entered.resolve();
        return gate.promise;
      },
    }));
    await entered.promise;
    await coordinator.request(target('b'));
    gate.reject(new Error('late'));
    await expect(a).resolves.toBeUndefined();
  });
});
