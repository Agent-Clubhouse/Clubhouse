import { describe, expect, it } from 'vitest';
import {
  dispatcherNotHonored,
  MOBILE_COMMAND_TYPES,
  MOBILE_GRANT_ANSWERS,
  MOBILE_PROTOCOL_VERSION,
} from './mobile-control';

describe('mobile-control wire contract constants', () => {
  it('pins the mobile protocol version to 1', () => {
    expect(MOBILE_PROTOCOL_VERSION).toBe(1);
  });

  it('declares the exact set of 37 unique mobile command types', () => {
    expect(new Set(MOBILE_COMMAND_TYPES).size).toBe(MOBILE_COMMAND_TYPES.length);
    expect(MOBILE_COMMAND_TYPES).toEqual([
      'chat.send', 'chat.interrupt', 'chat.permission', 'chat.question', 'chat.queue.remove',
      'agent.start', 'agent.stop', 'agent.restart', 'dispatcher.restart', 'agent.spawn',
      'agent.create', 'agent.update', 'project.setPinned', 'project.setInactive',
      'helper.approve', 'helper.decline', 'chat.setModel', 'chat.setLevel',
      'quick.dismiss', 'quick.clear', 'dispatcher.setEnabled', 'helperRouting.update',
      'agent.providerPreview', 'agent.providerChange', 'grant.answer', 'dispatcher.update',
      'dispatcher.setModels', 'dispatcher.clearChat', 'dispatcher.forgetEverything',
      'app.update.check', 'app.update.request', 'app.update.cancel',
      'handoff.offer', 'handoff.respond', 'handoff.cancel', 'group.create',
      'agent.artifactPresentation.dismiss',
    ]);
  });

  it('declares the exact mobile grant answers', () => {
    expect(MOBILE_GRANT_ANSWERS).toEqual(['allow_once', 'allow_lasting', 'decline']);
  });
});

describe('dispatcherNotHonored', () => {
  it('marks model and contextWindow as behavior-controlled when modelsByHand is false', () => {
    expect(dispatcherNotHonored(false)).toEqual([
      { setting: 'model', reason: 'behavior' },
      { setting: 'contextWindow', reason: 'behavior' },
      { setting: 'runtime', reason: 'not_offered' },
      { setting: 'freeAgentMode', reason: 'not_offered' },
      { setting: 'access', reason: 'not_offered' },
    ]);
  });

  it('honors model and contextWindow while hiding non-offered settings when modelsByHand is true', () => {
    expect(dispatcherNotHonored(true)).toEqual([
      { setting: 'runtime', reason: 'not_offered' },
      { setting: 'freeAgentMode', reason: 'not_offered' },
      { setting: 'access', reason: 'not_offered' },
    ]);
  });

  it('returns fresh arrays so caller mutations do not leak across calls', () => {
    const first = dispatcherNotHonored(false);
    first.pop();
    expect(dispatcherNotHonored(false)).toHaveLength(5);
  });
});
