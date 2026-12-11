/**
 * Both voice backends get the same persona and delegation rules, from one
 * source (voice-delegation.ts, voice-instructions.ts); only the wire shape
 * differs (#5368). GPT-Live delegates natively, Azure Voice Live through a
 * function tool, so Azure's tool and its one tool line must say everything
 * the shared rules say about delegating.
 */
import { createHash } from 'crypto';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { GPT_LIVE_DESCRIPTOR, type VoiceBackendInfo } from '../../../shared/voice';
import { AZURE_DELEGATION_TOOL, AZURE_VOICE_LIVE_FACTS, azureVoiceLiveCallCreate } from './azure-voice-live-backend';
import { liveCreateBody } from './live-session';
import {
  DELEGATED_TOPICS, DELEGATION_SCOPE, DELEGATION_TOOL_CALL_RULE, END_CALL_INSTRUCTION, HANG_UP_RULE, LOCAL_ANSWER_RULE,
  delegationToolDescription, voiceDelegationTool,
} from './voice-delegation';
import { voiceInstructions } from './voice-instructions';

/** Azure's descriptor as a call sees it: the owner fields are not part of what the model is told. */
const AZURE_INFO: VoiceBackendInfo = { ...GPT_LIVE_DESCRIPTOR, ...AZURE_VOICE_LIVE_FACTS };
const NAMES = ['Juniper', '', 'Navi'];
const OFFER = 'v=0';

function gptLiveSent(instructions: string): Record<string, unknown> {
  return (liveCreateBody(OFFER, { instructions, voice: 'marin', idleTimeoutS: 60 }) as { session: Record<string, unknown> }).session;
}

function azureSent(instructions: string): Record<string, unknown> {
  return (azureVoiceLiveCallCreate(OFFER, { instructions, idleTimeoutS: 0 }) as { session: Record<string, unknown> }).session;
}

describe('one persona and delegation source for every voice backend', () => {
  it.each(NAMES)('sends both providers the same instructions but for the delegation line (name %j)', (name) => {
    for (const greeting of [true, false]) {
      const gpt = gptLiveSent(voiceInstructions(GPT_LIVE_DESCRIPTOR, name, { greeting })).instructions as string;
      const az = azureSent(voiceInstructions(AZURE_INFO, name, { greeting })).instructions as string;
      expect(gpt).toContain(GPT_LIVE_DESCRIPTOR.delegationInstruction);
      expect(az).toContain(AZURE_VOICE_LIVE_FACTS.delegationInstruction);
      expect(az.replace(AZURE_VOICE_LIVE_FACTS.delegationInstruction, '\0')).toBe(gpt.replace(GPT_LIVE_DESCRIPTOR.delegationInstruction, '\0'));
      for (const text of [gpt, az]) expect(text).toContain(DELEGATION_SCOPE);
    }
  });

  it('defines delegation once per provider, in its own wire shape', () => {
    const gpt = gptLiveSent('x');
    const az = azureSent('x');
    // GPT-Live: built-in client delegation, no tools.
    expect(gpt.delegation).toEqual({ type: 'client' });
    expect(gpt).not.toHaveProperty('tools');
    // Azure: the shared tool, in Voice Live's flat function shape, left to the model's own choice.
    expect(az.tools).toEqual([{ type: 'function', ...voiceDelegationTool(AZURE_DELEGATION_TOOL) }]);
    expect(az.tools).toEqual([{
      type: 'function',
      name: AZURE_DELEGATION_TOOL,
      description: delegationToolDescription(),
      parameters: { type: 'object', properties: {} },
    }]);
    expect(az.tool_choice).toBe('auto');
  });

  /*
   * Pins GPT-Live's instructions and create body. #5368 left them byte-identical (0150f721…).
   * #5375 changes them on purpose: LOCAL_ANSWER_RULE is a new line after the delegation scope,
   * and the end-call paragraph is rewritten as END_CALL_INSTRUCTION, now starting with
   * HANG_UP_RULE (never ask yourself whether to hang up; no "delegate the exact request").
   * Together about 324 characters more. #5479 then changes END_CALL_INSTRUCTION on purpose:
   * a goodbye that comes back is said word for word, nothing added. #5660 then changes the
   * default on purpose: Spoken approvals is off unless turned on, so the three read-back
   * approval lines become the one tap-only line (TAP_ONLY_APPROVAL_RULES). With Spoken
   * approvals on, GPT-Live is still sent exactly what #5479 pinned (e6c3b4ac…). Any other
   * change to what GPT-Live is sent must update this on purpose.
   */
  it('pins what GPT-Live is sent (changed on purpose by #5375, #5479 and #5660)', () => {
    const sent = (spokenApprovals?: boolean): string => {
      const parts: string[] = [];
      for (const name of NAMES) {
        for (const greeting of [true, false]) {
          const instructions = voiceInstructions(GPT_LIVE_DESCRIPTOR, name, spokenApprovals === undefined ? { greeting } : { greeting, spokenApprovals });
          parts.push(instructions, JSON.stringify(liveCreateBody(OFFER, { instructions, voice: 'marin', idleTimeoutS: 60 })));
        }
      }
      return createHash('sha256').update(parts.join('\n')).digest('hex');
    };
    expect(sent()).toBe('35b8edde57ce97ee0035ab23ac687cbcb20bba9d5cd8a25e63855fdcbddf4821');
    expect(sent(false)).toBe(sent());
    expect(sent(true)).toBe('e6c3b4ac0d3bea646a4313ab419858e8eea313f926d4bec36b47b0a55a3226e7');
  });
});

describe('regression #5368: Azure is told when to delegate as fully as GPT-Live', () => {
  // Before: Azure's tool line and tool covered only "their projects, agents or work", had no "when
  // unsure", and nothing on acting unasked, so the model offered to act and waited to be told to.
  const tool = (azureSent('x').tools as Array<{ description: string }>)[0];

  it.each([
    ['the tool line in the instructions', AZURE_VOICE_LIVE_FACTS.delegationInstruction],
    ['the tool description', tool.description],
  ])('%s carries the shared rule to act unasked', (_what, text) => {
    expect(text).toContain(DELEGATION_TOOL_CALL_RULE);
  });

  it('maps every shared rule about delegating to the tool', () => {
    expect(AZURE_VOICE_LIVE_FACTS.delegationInstruction).toContain(`every rule here about delegating means calling ${AZURE_DELEGATION_TOOL}`);
  });

  it('gives the tool the same scope as the instructions', () => {
    expect(tool.description).toContain(DELEGATED_TOPICS);
    expect(tool.description).toContain('everything but greetings and small talk');
    expect(tool.description).toContain('When unsure, call it.');
  });
});

describe('#5375: hang-up and local-answer rules reach both providers', () => {
  it.each(NAMES)('both providers\' instructions carry them (name %j)', (name) => {
    for (const greeting of [true, false]) {
      for (const sent of [
        gptLiveSent(voiceInstructions(GPT_LIVE_DESCRIPTOR, name, { greeting })),
        azureSent(voiceInstructions(AZURE_INFO, name, { greeting })),
      ]) {
        expect(sent.instructions).toContain(END_CALL_INSTRUCTION);
        expect(sent.instructions).toContain(HANG_UP_RULE);
        expect(sent.instructions).toContain(LOCAL_ANSWER_RULE);
      }
    }
  });

  it("Azure's tool description carries them too", () => {
    const tool = (azureSent('x').tools as Array<{ description: string }>)[0];
    expect(tool.description).toContain(HANG_UP_RULE);
    expect(tool.description).toContain(LOCAL_ANSWER_RULE);
  });

  it('the voice never asks on its own whether to hang up, and the old exact-request wording is gone', () => {
    expect(END_CALL_INSTRUCTION).toContain('Never ask them yourself whether to hang up.');
    expect(END_CALL_INSTRUCTION).not.toContain('exact request');
    expect(LOCAL_ANSWER_RULE).toContain('never delegate it');
  });
});
