import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrantCallTarget } from '../../../shared/agent-grants';
import { callApprovalVersion } from '../grant-requests';
import { resolveArgTargets } from './arg-targets';
import { checkToolGrant, type GrantCheck } from './grant-check';
import {
  bindHandoffAgreementRecipient,
  HANDOFF_ACCEPT_GRANT,
  HANDOFF_OFFER_GRANT,
  handoffAgreementCallApproved,
  handoffAgreementCallCurrent,
  type HandoffApprovedCallWitness,
  withHandoffAgreementCall,
} from './handoff-permissions';
import { callGrantIsApproved, grantApprovalContext } from './tool-registry';

vi.mock('../grant-requests', () => ({ callApprovalVersion: vi.fn() }));
vi.mock('./arg-targets', () => ({ resolveArgTargets: vi.fn() }));
vi.mock('./grant-check', () => ({ checkToolGrant: vi.fn() }));
vi.mock('./tool-registry', () => ({ callGrantIsApproved: vi.fn(), grantApprovalContext: vi.fn() }));

const caller = 'sender';
const offer = { agentId: caller, name: 'offer_handoff', args: { to: 'peer' } } as const;
const response = { agentId: caller, name: 'respond_to_handoff', args: { id: 'handoff-1' } } as const;
const project = path.resolve('workspace');
const peer = { kind: 'agent', agentId: 'peer', projectPath: project } as const;
const ask: GrantCheck = { ok: false, reason: 'ask_first', message: 'Ask', asks: [{ action: 'handoff.offer', where: 'peer' }] };

function witness(target: GrantCallTarget = peer) {
  return {
    resolveTarget: vi.fn(async () => target),
    approved: vi.fn(async () => true),
    current: vi.fn(() => true),
  } satisfies HandoffApprovedCallWitness;
}

beforeEach(() => {
  vi.mocked(callApprovalVersion).mockReturnValue(7);
  vi.mocked(resolveArgTargets).mockResolvedValue(new Map([[HANDOFF_OFFER_GRANT, [peer]]]));
  vi.mocked(checkToolGrant).mockReturnValue({ ok: true });
  vi.mocked(grantApprovalContext).mockReturnValue('scope');
  vi.mocked(callGrantIsApproved).mockReturnValue(true);
});

describe('handoff call scope', () => {
  it('requires the corresponding action on the handoff peer', () => {
    expect(HANDOFF_OFFER_GRANT).toEqual({ actions: ['handoff.offer'], target: 'handoff_peer' });
    expect(HANDOFF_ACCEPT_GRANT).toEqual({ actions: ['handoff.accept'], target: 'handoff_peer' });
  });

  it('rejects missing calls, different callers and mismatched actions before resolving targets', async () => {
    expect(bindHandoffAgreementRecipient(caller, 'peer', project)).toBe(false);
    expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(false);
    expect(handoffAgreementCallCurrent(caller)).toBe(false);

    await withHandoffAgreementCall(offer, async () => {
      expect(bindHandoffAgreementRecipient('other', 'peer', project)).toBe(false);
      expect(await handoffAgreementCallApproved('other', 'handoff.offer')).toBe(false);
      expect(await handoffAgreementCallApproved(caller, 'handoff.accept')).toBe(false);
    });
    await withHandoffAgreementCall(response, async () => {
      expect(bindHandoffAgreementRecipient(caller, 'peer', project)).toBe(false);
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(false);
    });
    expect(resolveArgTargets).not.toHaveBeenCalled();
  });

  it('isolates overlapping offers from the same caller across awaits', async () => {
    const first = witness();
    const second = witness({ ...peer, agentId: 'other' });
    second.approved.mockResolvedValue(false);
    const results = await Promise.all([first, second].map((proof, index) =>
      withHandoffAgreementCall(offer, async () => {
        const id = index === 0 ? 'peer' : 'other';
        expect(bindHandoffAgreementRecipient(caller, id, project)).toBe(true);
        await Promise.resolve();
        const approved = await handoffAgreementCallApproved(caller, 'handoff.offer', id);
        expect(handoffAgreementCallCurrent(caller)).toBe(approved);
        return approved;
      }, proof),
    ));
    expect(results).toEqual([true, false]);
    expect(handoffAgreementCallCurrent(caller)).toBe(false);
  });
});

describe('recipient identity', () => {
  const invalid: [string, GrantCallTarget[] | null][] = [
    ['unresolved', null],
    ['empty', []],
    ['ambiguous', [peer, peer]],
    ['not an agent', [{ ...peer, kind: 'project' }]],
    ['different agent', [{ ...peer, agentId: 'other' }]],
  ];

  it.each(invalid)('rejects either recipient check when the target is %s', async (_, targets) => {
    vi.mocked(resolveArgTargets).mockResolvedValue(new Map([[HANDOFF_OFFER_GRANT, targets]]));
    await withHandoffAgreementCall(offer, async () => {
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer', 'peer')).toBe(false);
      expect(bindHandoffAgreementRecipient(caller, 'peer', project)).toBe(true);
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(false);
    });
    expect(checkToolGrant).not.toHaveBeenCalled();
  });

  it('enforces even an empty expected recipient ID', async () => {
    const proof = witness();
    await withHandoffAgreementCall(offer, async () => {
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer', '')).toBe(false);
    }, proof);
    expect(proof.approved).not.toHaveBeenCalled();
  });

  it('pins the first recipient and compares the resolved path even when spelled differently', async () => {
    const proof = witness({ ...peer, projectPath: 'tmp/../workspace' });
    await withHandoffAgreementCall(offer, async () => {
      expect(bindHandoffAgreementRecipient(caller, 'peer', project)).toBe(true);
      expect(bindHandoffAgreementRecipient(caller, 'other', path.resolve('other'))).toBe(false);
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer', 'peer')).toBe(true);
    }, proof);
  });

  it.each([undefined, '', path.resolve('elsewhere')])('rejects a bound peer with project %j before asking', async projectPath => {
    const proof = witness({ ...peer, projectPath });
    await withHandoffAgreementCall(offer, async () => {
      // An empty string must not resolve to the current directory and appear to match.
      expect(bindHandoffAgreementRecipient(caller, 'peer', path.resolve('.'))).toBe(true);
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer', 'peer')).toBe(false);
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
    }, proof);
    expect(proof.approved).not.toHaveBeenCalled();
  });
});

describe('human handoff witness', () => {
  it('consults the live witness only for an approved offer from this agent', async () => {
    const proof = witness();
    await withHandoffAgreementCall(offer, async () => {
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(true);
      expect(proof.approved).toHaveBeenCalledWith('handoff.offer', peer);
      expect(handoffAgreementCallCurrent('other')).toBe(false);
      expect(proof.current).not.toHaveBeenCalled();
      expect(handoffAgreementCallCurrent(caller)).toBe(true);
      proof.current.mockReturnValueOnce(false);
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
      expect(proof.resolveTarget).toHaveBeenCalledTimes(1);
      expect(proof.approved).toHaveBeenCalledTimes(1);

      proof.approved.mockResolvedValue(false);
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(false);
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
      expect(proof.current).toHaveBeenCalledTimes(2);
    }, proof);
    expect(resolveArgTargets).not.toHaveBeenCalled();
    expect(checkToolGrant).not.toHaveBeenCalled();
    expect(callGrantIsApproved).not.toHaveBeenCalled();
  });

  it('does not install offer continuity for an acceptance', async () => {
    const proof = witness();
    await withHandoffAgreementCall(response, async () => {
      expect(await handoffAgreementCallApproved(caller, 'handoff.accept', 'peer')).toBe(true);
      expect(proof.approved).toHaveBeenCalledWith('handoff.accept', peer);
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
      expect(proof.current).not.toHaveBeenCalled();
    }, proof);
  });
});

describe('tool grants', () => {
  it('checks the resolved offer once and keeps a direct grant current across policy changes', async () => {
    const targets = new Map([[HANDOFF_OFFER_GRANT, [peer]]]);
    vi.mocked(resolveArgTargets).mockResolvedValue(targets);
    await withHandoffAgreementCall(offer, async () => {
      expect(callApprovalVersion).toHaveBeenCalledWith(caller);
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer', 'peer')).toBe(true);
      expect(resolveArgTargets).toHaveBeenCalledWith(caller, HANDOFF_OFFER_GRANT, offer.args);
      expect(checkToolGrant).toHaveBeenCalledWith(caller, HANDOFF_OFFER_GRANT, offer.args, undefined, targets);
      expect(grantApprovalContext).toHaveBeenCalledWith(caller, offer.name, offer.args, HANDOFF_OFFER_GRANT, targets);
      expect(callGrantIsApproved).toHaveBeenCalledWith(caller, offer.name, offer.args, { ok: true }, 'scope');

      vi.mocked(callApprovalVersion).mockReturnValue(8);
      vi.mocked(grantApprovalContext).mockReturnValue('changed');
      expect(handoffAgreementCallCurrent(caller)).toBe(true);
      expect(grantApprovalContext).toHaveBeenCalledTimes(1);
      expect(checkToolGrant).toHaveBeenCalledTimes(1);
      expect(callGrantIsApproved).toHaveBeenCalledTimes(1);
    });
  });

  it('checks the version captured on entry before consuming an Ask first offer', async () => {
    vi.mocked(checkToolGrant).mockReturnValue(ask);
    await withHandoffAgreementCall(offer, async () => {
      vi.mocked(callApprovalVersion).mockReturnValue(8);
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(false);
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
      expect(grantApprovalContext).not.toHaveBeenCalled();
      expect(callGrantIsApproved).not.toHaveBeenCalled();
    });
  });

  it('does not apply the stale offer check to an acceptance', async () => {
    const targets = new Map([[HANDOFF_ACCEPT_GRANT, [peer]]]);
    vi.mocked(resolveArgTargets).mockResolvedValue(targets);
    vi.mocked(checkToolGrant).mockReturnValue({ ...ask, asks: [{ action: 'handoff.accept', where: 'peer' }] });
    await withHandoffAgreementCall(response, async () => {
      vi.mocked(callApprovalVersion).mockReturnValue(8);
      expect(await handoffAgreementCallApproved(caller, 'handoff.accept', 'peer')).toBe(true);
      expect(resolveArgTargets).toHaveBeenCalledWith(caller, HANDOFF_ACCEPT_GRANT, response.args);
      expect(grantApprovalContext).toHaveBeenCalledWith(caller, response.name, response.args, HANDOFF_ACCEPT_GRANT, targets);
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
    });
  });

  it.each(['version', 'context'])('an approved ask loses continuity when only the %s changes', async change => {
    vi.mocked(checkToolGrant).mockReturnValue(ask);
    await withHandoffAgreementCall(offer, async () => {
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(true);
      expect(callGrantIsApproved).toHaveBeenCalledWith(caller, offer.name, offer.args, ask, 'scope');
      expect(handoffAgreementCallCurrent(caller)).toBe(true);
      expect(grantApprovalContext).toHaveBeenLastCalledWith(
        caller, offer.name, offer.args, HANDOFF_OFFER_GRANT, new Map([[HANDOFF_OFFER_GRANT, [peer]]]),
      );
      if (change === 'version') vi.mocked(callApprovalVersion).mockReturnValue(8);
      else vi.mocked(grantApprovalContext).mockReturnValue('different');
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
      expect(callGrantIsApproved).toHaveBeenCalledTimes(1);
    });
  });

  it('clears a previous approval on fresh refusal even when the version has changed', async () => {
    const refusal: GrantCheck = { ok: false, reason: 'no_grant', message: 'Denied' };
    await withHandoffAgreementCall(offer, async () => {
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(true);
      vi.mocked(callApprovalVersion).mockReturnValue(8);
      vi.mocked(checkToolGrant).mockReturnValue(refusal);
      vi.mocked(callGrantIsApproved).mockReturnValue(false);
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(false);
      expect(callGrantIsApproved).toHaveBeenLastCalledWith(caller, offer.name, offer.args, refusal, 'scope');
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
    });
  });

  it('never treats a refused ask as current', async () => {
    vi.mocked(checkToolGrant).mockReturnValue(ask);
    vi.mocked(callGrantIsApproved).mockReturnValue(false);
    await withHandoffAgreementCall(offer, async () => {
      expect(await handoffAgreementCallApproved(caller, 'handoff.offer')).toBe(false);
      expect(handoffAgreementCallCurrent(caller)).toBe(false);
    });
  });
});
