import { describe, expect, it } from 'vitest';
import type { MessageDelivery } from '../../../shared/chat';
import { chooseDelivery, type DeliveryFacts } from './chat-delivery';

/** An idle agent on a driver that can steer and holds nothing itself. */
const IDLE: DeliveryFacts = { requested: 'auto', canSteer: true, running: false, turnOpen: false, busyWithoutTurn: false, queuedHere: true, queueEmpty: true, waitsForStart: false, mustWait: false };
const RUNNING = { running: true, turnOpen: true };
const cannotSteer = { canSteer: false };
const behindOthers = { queueEmpty: false };

describe('chooseDelivery', () => {
  it.each<[string, Partial<DeliveryFacts>, MessageDelivery]>([
    ['anything to an idle agent', {}, 'prompt'],
    ['anything to a running one', RUNNING, 'steer'],
    ['anything to a running one that cannot be steered', { ...RUNNING, ...cannotSteer }, 'queued'],
    ['anything before an accepted message has its turn', { busyWithoutTurn: true }, 'queued'],

    ['a steer into the running turn', { requested: 'steer', ...RUNNING }, 'steer'],
    ['a steer into a running agent before its turn opens', { requested: 'steer', running: true }, 'steer'],
    ['a steer whose turn has not published its state yet', { requested: 'steer', turnOpen: true }, 'steer'],
    ['a steer with no turn to join', { requested: 'steer' }, 'prompt'],
    ['a steer with no turn to join, behind others', { requested: 'steer', ...behindOthers }, 'queued'],
    ['a steer the driver cannot do', { requested: 'steer', ...RUNNING, ...cannotSteer }, 'queued'],
    ['a steer the driver cannot do, to an idle agent', { requested: 'steer', ...cannotSteer, ...behindOthers }, 'prompt'],
    ['a steer before an accepted message has its turn', { requested: 'steer', running: true, busyWithoutTurn: true }, 'queued'],

    ['a prompt to an idle agent', { requested: 'prompt', ...cannotSteer }, 'prompt'],
    ['a prompt to a running one', { requested: 'prompt', ...RUNNING }, 'steer'],
    ['a prompt to a running one that cannot be steered', { requested: 'prompt', ...RUNNING, ...cannotSteer }, 'queued'],
    ['a prompt while a held message is on its way', { requested: 'prompt', running: true, busyWithoutTurn: true }, 'queued'],

    ['a queued message behind a turn', { requested: 'queued', ...RUNNING }, 'queued'],
    ['a queued message with nothing running to release it', { requested: 'queued' }, 'prompt'],
    ['a queued message behind others', { requested: 'queued', ...behindOthers }, 'queued'],
    ['a queued message the driver itself holds', { requested: 'queued', queuedHere: false }, 'queued'],
    ['a queued message before an accepted one has its turn', { requested: 'queued', busyWithoutTurn: true }, 'queued'],
    ['a message kept across a Restart, while an earlier one waits', { requested: 'queued', waitsForStart: true }, 'queued'],
  ])('%s', (_name, facts, expected) => {
    expect(chooseDelivery({ ...IDLE, ...facts })).toBe(expected);
  });

  it.each(['auto', 'prompt', 'steer', 'queued'] as const)('holds a message sent as %s when its turn could not be told', (requested) => {
    for (const facts of [{}, RUNNING]) expect(chooseDelivery({ ...IDLE, ...facts, requested, mustWait: true })).toBe('queued');
  });
});
