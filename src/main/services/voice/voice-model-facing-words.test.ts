/**
 * The voice IS the person's Dispatcher and speaks in the first person. Every
 * string the voice model is told or asked to speak is built here, and none
 * may name the role ("Dispatcher") or its controller: those words prime the
 * model to speak of itself as someone else.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-port', () => ({ createDispatcherPort: () => ({}) }));

import { DEFAULT_DISPATCHER_NAME, DISPATCHER_CONTROLLER_NAME } from '../../../shared/dispatcher-name';
import { GPT_LIVE_DESCRIPTOR } from '../../../shared/voice';
import * as bridge from './dispatcher-bridge';
import { liveCreateBody } from './live-session';
import { THIRD_PERSON_WORDS, voiceInstructions } from './voice-session-service';
import { FAKE_VOICE_INFO } from './__tests__/fake-voice-backend';

const NAMES = ['Juniper', '', '  ', DEFAULT_DISPATCHER_NAME, DISPATCHER_CONTROLLER_NAME, 'my dispatcher', 'The Controller'];

/** Every exported line the bridge can speak, and every progress line. */
function cannedLines(): string[] {
  const lines = (Object.values(bridge) as unknown[]).filter((v): v is string => typeof v === 'string');
  return [...lines, ...Object.values(bridge.PROGRESS_LINES)];
}

function everyModelFacingString(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const info of [GPT_LIVE_DESCRIPTOR, FAKE_VOICE_INFO]) {
    out.push([`${info.label} delegation instruction`, info.delegationInstruction]);
    for (const name of NAMES) {
      const instructions = voiceInstructions(info, name);
      out.push([`${info.label} instructions for ${JSON.stringify(name)}`, instructions]);
      // The whole session create request GPT-Live receives, tools and all.
      out.push([`${info.label} create body for ${JSON.stringify(name)}`, JSON.stringify(liveCreateBody('v=0', { instructions, voice: 'marin', idleTimeoutS: 60 }))]);
    }
  }
  for (const line of cannedLines()) out.push([`canned line ${JSON.stringify(line)}`, line]);
  return out;
}

describe('no model-facing string speaks of the voice in the third person', () => {
  it('covers the canned lines the bridge speaks', () => {
    expect(cannedLines()).toEqual(expect.arrayContaining([
      bridge.CHECKING_LINE, bridge.NEEDS_YOU_LINE, bridge.NO_ANSWER_LINE, bridge.UNAVAILABLE_LINE, bridge.TERMINAL_WAITING_LINE,
      bridge.NOT_HEARD_LINE, bridge.SLASH_LINE, bridge.REVERTING_LINE, bridge.NEWS_INTRO, bridge.PROGRESS_LINES.reading,
    ]));
    expect(cannedLines()).not.toContain('Something else needs you in Clubhouse.');
    expect('ELSEWHERE_LINE' in bridge).toBe(false);
  });

  it.each(everyModelFacingString())('%s', (_what, text) => {
    expect(text).not.toMatch(/\bdispatcher\b|\bcontroller\b/i);
    expect(text).not.toMatch(THIRD_PERSON_WORDS);
  });

  it('uses the configured name, and asks for the first person', () => {
    const instructions = voiceInstructions(GPT_LIVE_DESCRIPTOR, 'Juniper');
    expect(instructions).toContain('You are Juniper.');
    expect(instructions).toContain('Speak every answer as yourself, in the first person');
    expect(instructions).toContain('While it runs, say only "Checking." or "Hold on."');
    expect(instructions).not.toMatch(/orchestrator/i);
  });

  it('pins every canned line', () => {
    expect({
      checking: bridge.CHECKING_LINE, needsYou: bridge.NEEDS_YOU_LINE, noAnswer: bridge.NO_ANSWER_LINE,
      unavailable: bridge.UNAVAILABLE_LINE, terminalWaiting: bridge.TERMINAL_WAITING_LINE, notHeard: bridge.NOT_HEARD_LINE, slash: bridge.SLASH_LINE, reverting: bridge.REVERTING_LINE, news: bridge.NEWS_INTRO,
    }).toEqual({
      checking: 'Checking.',
      needsYou: 'This needs you in Clubhouse.',
      noAnswer: "I'm still working on it. You'll see the result in Clubhouse.",
      unavailable: "I can't do that right now. Check Clubhouse.",
      terminalWaiting: "I couldn't send that. I'm waiting for an answer in my terminal.",
      notHeard: "I didn't catch that. Could you say it again?",
      slash: 'Slash commands need the keyboard.',
      reverting: "I'm restoring files right now. Ask again when that is done.",
      news: 'Since we last spoke:',
    });
  });

  it('leaves out a name that is the role itself', () => {
    expect(voiceInstructions(GPT_LIVE_DESCRIPTOR, DEFAULT_DISPATCHER_NAME)).toMatch(/^You run coding agents in Clubhouse for the person/);
    expect(voiceInstructions(GPT_LIVE_DESCRIPTOR, '')).toBe(voiceInstructions(GPT_LIVE_DESCRIPTOR, DEFAULT_DISPATCHER_NAME));
  });
});
