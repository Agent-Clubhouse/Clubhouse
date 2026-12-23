import { describe, expect, it } from 'vitest';
import type { ChatCapabilities } from '../../../shared/chat/capabilities';
import { acpChatCapabilities, negotiate, type AcpSessionFacts } from './capabilities';
import type { SessionConfigOption } from './protocol';

// What a chat surface may offer for an ACP session: the negotiated session alone decides (#3787).

const MODEL: SessionConfigOption = { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }] };
const EFFORT: SessionConfigOption = { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] };

function features(facts: Partial<AcpSessionFacts>, init = {}, questionsClaim = false) {
  const session: ChatCapabilities = acpChatCapabilities(
    negotiate({ protocolVersion: 1, ...init }, true),
    { configOptions: [], commands: false, usage: false, ...facts },
    { questions: questionsClaim },
  );
  return {
    steering: session.steer,
    cancellation: session.interrupt,
    images: session.images,
    questions: session.questions,
    session_resume: session.resume !== 'none',
    usage: session.usage !== 'none',
    model_switch: session.modelSwitch !== 'none',
    effort_switch: session.effortSwitch !== 'none',
  };
}

describe('the features an ACP session offers', () => {
  it('a bare agent: only cancellation, which ACP makes mandatory', () => {
    expect(features({})).toEqual({
      steering: false, cancellation: true, images: false, questions: false,
      session_resume: false, usage: false, model_switch: false, effort_switch: false,
    });
  });

  it('turns features on only from negotiated or observed facts', () => {
    expect(features(
      { configOptions: [MODEL, EFFORT], usage: true },
      { agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } },
      true,
    )).toEqual({
      steering: false, cancellation: true, images: true, questions: true,
      session_resume: true, usage: true, model_switch: true, effort_switch: true,
    });
  });

  it('effort without a model option reads as supported: the caller-contract gate before registration', () => {
    // setModel refuses any model id here, and current callers always pass one,
    // so this "supported" can't be reached yet (see README, Before registration).
    expect(features({ configOptions: [EFFORT] })).toMatchObject({ model_switch: false, effort_switch: true });
  });
});
