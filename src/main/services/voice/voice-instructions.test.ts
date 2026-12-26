import { describe, expect, it } from 'vitest';
import { GPT_LIVE_DESCRIPTOR } from '../../../shared/voice';
import { DELEGATION_SCOPE, END_CALL_INSTRUCTION, LOCAL_ANSWER_RULE } from './voice-delegation';
import { CALL_GREETING_INSTRUCTION } from './voice-greeting';
import { THIRD_PERSON_WORDS, voiceInstructions } from './voice-instructions';

const backend = { ...GPT_LIVE_DESCRIPTOR, delegationInstruction: 'Delegate with the project tool.' };
const intro = 'You run coding agents in Clubhouse for the person you are talking with, and you are speaking with them by voice.';

describe('voice identity', () => {
  it('matches whole role words regardless of case or adjacent punctuation', () => {
    for (const word of ['dispatcher', '(CONTROLLER)', 'My DisPatCher!']) {
      expect(word).toMatch(THIRD_PERSON_WORDS);
    }
    for (const word of ['dispatchers', 'microcontroller', 'redispatcher', 'controller_1']) {
      expect(word).not.toMatch(THIRD_PERSON_WORDS);
    }
  });

  it('uses the unnamed introduction and identity for blank or role-bearing names', () => {
    const unnamed = voiceInstructions(backend);
    expect(unnamed.startsWith(intro)).toBe(true);
    expect(unnamed).toContain('If they ask who you are, say you run their coding agents in Clubhouse.');
    expect(unnamed).not.toMatch(THIRD_PERSON_WORDS);
    for (const name of ['  \n\t ', 'Dispatcher', 'My CONTROLLER!', 'The-dispatcher team']) {
      expect(voiceInstructions(backend, name)).toBe(unnamed);
    }
  });

  it.each([
    [' \t Sky  \n Blue\t  Fox \n', 'Sky Blue Fox'],
    ['dispatchers microcontroller', 'dispatchers microcontroller'],
    ['  Sky  \t' + 'x'.repeat(61), 'Sky ' + 'x'.repeat(60)],
    // The last letter of "controller" falls outside the 64-character name.
    ['x'.repeat(54) + ' controller', 'x'.repeat(54) + ' controlle'],
  ])('introduces itself and answers with the same cleaned name for %j', (input, name) => {
    const prompt = voiceInstructions(backend, input);
    expect(prompt.startsWith(`You are ${name}. ${intro}`)).toBe(true);
    expect(prompt).toContain(`If they ask who you are, say you are ${name}, and you run their coding agents in Clubhouse.`);
    expect(prompt).not.toMatch(THIRD_PERSON_WORDS);
  });

  it('drops the name if clipping a longer word leaves a whole role word', () => {
    expect(voiceInstructions(backend, 'x'.repeat(53) + ' dispatchers')).toBe(voiceInstructions(backend));
  });
});

describe('call instructions', () => {
  it('includes the shared delegation rules, backend wording and hang-up instructions in order', () => {
    const prompt = voiceInstructions(backend);
    expect(prompt).toContain([DELEGATION_SCOPE, LOCAL_ANSWER_RULE, backend.delegationInstruction].join(' '));
    expect(prompt.endsWith(`${END_CALL_INSTRUCTION} ${CALL_GREETING_INSTRUCTION}`)).toBe(true);
    expect(voiceInstructions(backend, '', { greeting: true })).toBe(prompt);
    const resumed = voiceInstructions(backend, '', { greeting: false });
    expect(resumed.endsWith(END_CALL_INSTRUCTION)).toBe(true);
    expect(resumed).not.toContain(CALL_GREETING_INSTRUCTION);
  });

  it.each([false, true])('preserves listening, delegation and tap-only limits with spoken approvals %s', spokenApprovals => {
    const prompt = voiceInstructions(backend, 'Pip', { spokenApprovals });
    expect(prompt).not.toMatch(THIRD_PERSON_WORDS);
    expect(prompt).toContain('Backchanneling is entirely disallowed');
    expect(prompt).toContain('Never claim a result, a status or a fact about their work that a delegation did not give you.');
    expect(prompt).toContain('Speak every answer as yourself, in the first person');
    expect(prompt).toContain('You cannot approve anything yourself.');
    expect(prompt).toContain('Never invite a spoken yes for those.');
    expect(prompt).toContain('never pass on an answer to one.');
    expect(prompt).toContain('Never pass on a slash command');
    expect(prompt).toContain('Never read out code, file paths or option lists.');
  });

  it('defaults to a tap even for a backend capable of spoken approvals', () => {
    const prompt = voiceInstructions(backend);
    expect(voiceInstructions(backend, '', { spokenApprovals: false })).toBe(prompt);
    // A malformed setting must not enable spoken consent.
    // @ts-expect-error Exercise a non-boolean value at runtime.
    expect(voiceInstructions(backend, '', { spokenApprovals: 'false' })).toBe(prompt);
    expect(prompt).toContain('Every approval, including a tool or command permission, needs a tap');
    expect(prompt).toContain('A spoken yes never answers one, so never invite one.');
    expect(prompt).toContain('Say an approval succeeded only when Clubhouse confirms it.');
    expect(prompt).not.toContain('Should I allow it?');
  });

  it('requires verbatim readback, the person’s answer and confirmation when spoken approvals are enabled', () => {
    const prompt = voiceInstructions(backend, '', { spokenApprovals: true });
    expect(prompt).toContain('Never answer for them. Say an approval succeeded only when Clubhouse confirms it.');
    expect(prompt).toContain('"Should I allow it?", read it out word for word, exactly as given, then stop and wait.');
    expect(prompt).toContain('keep its names, command and file path exactly as written.');
    expect(prompt).toContain('Only when Clubhouse explicitly says a spoken yes works may you say so.');
    expect(prompt).toContain('never claim you approved it unless Clubhouse confirms it.');
    expect(prompt).not.toContain('A spoken yes never answers one');
  });
});
