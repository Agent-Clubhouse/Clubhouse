import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readSmartRoutingClis, smartRoutingClis, smartRoutingSceneShows, type CliReadiness } from './smart-routing-gate';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

const ready = (id: string): CliReadiness => ({ id, installed: true, turnedOn: true });
const allowed = { copilotAllowed: true };

describe('smartRoutingSceneShows (#2814, #3896)', () => {
  it('one CLI: no scene, Smart routing stays a card in Also new', () => {
    expect(smartRoutingSceneShows(smartRoutingClis([ready('claude-code')], allowed))).toBe(false);
  });

  it('Claude Code with Codex: the scene', () => {
    expect(smartRoutingSceneShows(smartRoutingClis([ready('claude-code'), ready('codex-cli')], allowed))).toBe(true);
  });

  it('Claude Code with Copilot: the scene, since one plan can be read', () => {
    expect(smartRoutingSceneShows(smartRoutingClis([ready('claude-code'), ready('copilot-cli')], allowed))).toBe(true);
    expect(smartRoutingSceneShows(smartRoutingClis([ready('codex-cli'), ready('copilot-cli')], allowed))).toBe(true);
  });

  it('Copilot with enabled Antigravity offers the scene because Antigravity has a quota reader', () => {
    expect(smartRoutingSceneShows(smartRoutingClis([ready('copilot-cli'), ready('antigravity-cli')], allowed))).toBe(true);
  });

  it('enabled Antigravity counts toward the two Auto candidates', () => {
    expect(smartRoutingSceneShows(smartRoutingClis([ready('claude-code'), ready('antigravity-cli')], allowed))).toBe(true);
  });

  it('Copilot turned off for Smart routing doesn’t count', () => {
    expect(smartRoutingSceneShows(smartRoutingClis([ready('claude-code'), ready('copilot-cli')], { copilotAllowed: false }))).toBe(false);
  });

  it('a CLI that isn’t installed, or is turned off in Agents & CLIs, doesn’t count', () => {
    expect(smartRoutingSceneShows(smartRoutingClis([ready('claude-code'), { id: 'codex-cli', installed: false, turnedOn: true }], allowed))).toBe(false);
    expect(smartRoutingSceneShows(smartRoutingClis([ready('claude-code'), { id: 'codex-cli', installed: true, turnedOn: false }], allowed))).toBe(false);
  });

  it('an unknown CLI id doesn’t count', () => {
    expect(smartRoutingSceneShows(smartRoutingClis([ready('claude-code'), ready('some-new-cli')], allowed))).toBe(false);
  });
});

describe('smartRoutingClis', () => {
  it('lists the CLIs that qualified, readers first, in Settings\u2019 order', () => {
    expect(smartRoutingClis([ready('copilot-cli'), ready('codex-cli'), ready('claude-code')], allowed)).toEqual(['claude-code', 'codex-cli', 'copilot-cli']);
    expect(smartRoutingClis([ready('copilot-cli'), ready('codex-cli')], allowed)).toEqual(['codex-cli', 'copilot-cli']);
  });
});

describe('readSmartRoutingClis', () => {
  beforeEach(() => {
    useOrchestratorStore.setState({
      allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code' }, { id: 'codex-cli', displayName: 'Codex' }] as never,
      enabled: ['claude-code', 'codex-cli'],
      availability: {},
    });
  });

  it('reads only what the app already keeps: installed, turned on, and the Copilot switch', async () => {
    window.clubhouse.agent.checkOrchestrator = vi.fn(async () => ({ available: true }));
    window.clubhouse.app.getOrchestrationSettings = vi.fn(async () => ({ globalHelperCap: 3, copilotAuto: true })) as never;
    const routing = vi.fn();
    window.clubhouse.app.getHelperRouting = routing as never;
    await expect(readSmartRoutingClis()).resolves.toEqual(['claude-code', 'codex-cli']);
    // Never the routing read, which asks each CLI for its models and plan.
    expect(routing).not.toHaveBeenCalled();
  });

  it('reuses the check startup already made, so opening the tour waits on no CLI', async () => {
    useOrchestratorStore.setState({ availability: { 'claude-code': { available: true }, 'codex-cli': { available: true } } });
    const check = vi.fn(async () => ({ available: true }));
    window.clubhouse.agent.checkOrchestrator = check;
    window.clubhouse.app.getOrchestrationSettings = vi.fn(async () => ({ globalHelperCap: 3 })) as never;
    await expect(readSmartRoutingClis()).resolves.toEqual(['claude-code', 'codex-cli']);
    expect(check).not.toHaveBeenCalled();
  });

  it('waits for a check that is still running rather than reading its CLIs as missing (#5444)', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const check = vi.fn(async () => { await gate; return { available: true }; });
    window.clubhouse.agent.checkOrchestrator = check;
    window.clubhouse.app.getOrchestrationSettings = vi.fn(async () => ({ globalHelperCap: 3 })) as never;
    // Startup's own check, not yet back.
    void useOrchestratorStore.getState().checkAllAvailability();
    const settled = vi.fn();
    const read = readSmartRoutingClis().then((clis) => { settled(clis); return clis; });
    // Two CLIs for startup, two more once the gate asks and is left waiting.
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(4));
    expect(settled).not.toHaveBeenCalled();
    finish();
    await expect(read).resolves.toEqual(['claude-code', 'codex-cli']);
  });

  it('is empty when the scene doesn\u2019t show', async () => {
    useOrchestratorStore.setState({ availability: { 'claude-code': { available: true }, 'codex-cli': { available: false } } });
    window.clubhouse.app.getOrchestrationSettings = vi.fn(async () => ({ globalHelperCap: 3 })) as never;
    await expect(readSmartRoutingClis()).resolves.toEqual([]);
  });

  it('leaves the scene out when a read fails', async () => {
    window.clubhouse.agent.checkOrchestrator = vi.fn(async () => { throw new Error('nope'); });
    await expect(readSmartRoutingClis()).resolves.toEqual([]);
  });
});
