import { describe, expect, it } from 'vitest';
import {
  AGENT_HELPER_TEMPLATE_LIMITS,
  isAgentHelperTemplateAdmission,
  isAgentHelperTemplateReceipt,
  isAgentHelperTemplateTarget,
  isAgentHelperTemplateView,
  sameAgentHelperTemplateTarget,
  type AgentHelperTemplateReceipt,
  type AgentHelperTemplateView,
} from './remote-agent-helper-template';

const target = { projectId: 'Project-1', agentId: 'Agent_2' };
const operation = '00000000-0000-4000-8000-abcdef123456';
const revision = 'a0'.repeat(32);
const otherProject = { ...target, projectId: 'other' };
const otherAgent = { ...target, agentId: 'other' };

describe('helper template contract', () => {
  it('bounds request and response sizes, retained records and lifetimes', () => {
    expect(AGENT_HELPER_TEMPLATE_LIMITS).toStrictEqual({
      bodyBytes: 4096, responseBytes: 262_144, templates: 1000,
      records: 128, admissionMs: 300_000, receiptMs: 900_000,
    });
  });

  it('requires exactly the two target IDs', () => {
    expect(isAgentHelperTemplateTarget(target)).toBe(true);
    expect(isAgentHelperTemplateTarget({ ...target, extra: true })).toBe(false);
    expect(isAgentHelperTemplateTarget({ agentId: target.agentId })).toBe(false);
    expect(isAgentHelperTemplateTarget({ projectId: target.projectId })).toBe(false);
  });

  it.each(['projectId', 'agentId'])('bounds %s to 1–200 identifier characters', key => {
    const accepts = (value: unknown) => isAgentHelperTemplateTarget({ ...target, [key]: value });
    expect(accepts('Z')).toBe(true);
    expect(accepts('a-0_'.repeat(50))).toBe(true);
    for (const invalid of ['', 'a'.repeat(201), 'a.b', '!a', 'a!', 1]) {
      expect(accepts(invalid)).toBe(false);
    }
  });

  it('compares both target IDs by value', () => {
    expect(sameAgentHelperTemplateTarget(target, { ...target })).toBe(true);
    expect(sameAgentHelperTemplateTarget(target, otherProject)).toBe(false);
    expect(sameAgentHelperTemplateTarget(target, otherAgent)).toBe(false);
  });

  it('allows admission extensions but checks the operation ID and revision separately', () => {
    const valid = { operation, admission: revision, summary: 'reviewed' };
    expect(isAgentHelperTemplateAdmission(valid)).toBe(true);
    expect(isAgentHelperTemplateAdmission({ ...valid, operation: operation.slice(1) })).toBe(false);
    expect(isAgentHelperTemplateAdmission({ ...valid, operation: 'g'.repeat(36) })).toBe(false);
    expect(isAgentHelperTemplateAdmission({ ...valid, admission: revision.slice(1) })).toBe(false);
    expect(isAgentHelperTemplateAdmission({ ...valid, admission: revision.toUpperCase() })).toBe(false);
  });
});

describe('helper template views', () => {
  const view: AgentHelperTemplateView = {
    version: 1, target, revision, value: null, primaryValue: null,
    appDefault: { id: 'default', name: '' },
    templates: [{ id: 'other', name: 'A' }, { id: 'default', name: 'Default' }],
  };
  const accepts = (fields: Record<string, unknown>) => isAgentHelperTemplateView({ ...view, ...fields }, target);

  it('requires version 1, a revision and the exact selected target', () => {
    expect(accepts({ target: { ...target }, extension: true })).toBe(true);
    expect(accepts({ version: 2 })).toBe(false);
    expect(accepts({ version: '1' })).toBe(false);
    expect(accepts({ revision: 'stale' })).toBe(false);
    expect(accepts({ target: otherAgent })).toBe(false);
    expect(accepts({ target: otherProject })).toBe(false);
    expect(accepts({ target: { ...target, extra: true } })).toBe(false);
  });

  it.each(['value', 'primaryValue'])('requires %s to be null or a 1–128 character ID', key => {
    for (const id of [null, 'A', 'aB0_-'.padEnd(128, 'x')]) expect(accepts({ [key]: id })).toBe(true);
    for (const id of [undefined, '', 'x'.repeat(129), 'x.y', '/x', 'x/', 5]) {
      expect(accepts({ [key]: id })).toBe(false);
    }
  });

  it('admits empty app default names, requires template names and caps both at 200', () => {
    const asDefault = (name: string) => accepts({ appDefault: { id: 'default', name, extra: 1 } });
    const asTemplate = (name: string) => accepts({ templates: [{ id: 'default', name, extra: 1 }] });
    expect(asDefault('')).toBe(true);
    expect(asTemplate('')).toBe(false);
    expect(asTemplate('x')).toBe(true);
    for (const check of [asDefault, asTemplate]) {
      expect(check('x'.repeat(200))).toBe(true);
      expect(check('x'.repeat(201))).toBe(false);
    }
  });

  it('requires distinct template IDs and membership of the app default', () => {
    expect(accepts({ templates: [...view.templates, { id: 'other', name: 'B' }] })).toBe(false);
    expect(accepts({ templates: [{ id: 'other', name: 'Default' }] })).toBe(false);
    expect(accepts({ templates: [] })).toBe(false);
    expect(accepts({ templates: [...view.templates, { id: 'bad.id', name: 'B' }] })).toBe(false);
  });

  it('allows 1000 templates with repeated names but rejects 1001', () => {
    const templates = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), name: 'Template' }));
    const appDefault = templates[999];
    expect(accepts({ templates, appDefault })).toBe(true);
    expect(accepts({ templates: [...templates, { id: '1000', name: 'Template' }], appDefault })).toBe(false);
  });
});

describe('helper template receipts', () => {
  const receipt: AgentHelperTemplateReceipt = {
    operation, target, state: 'settled', applied: true, persistence: 'observed',
  };
  const accepts = (fields: Record<string, unknown>) =>
    isAgentHelperTemplateReceipt({ ...receipt, ...fields }, target, operation);

  it('checks the operation, target, state, applied flag and persistence', () => {
    expect(accepts({ target: { ...target }, extra: true })).toBe(true);
    expect(accepts({ operation: 'b'.repeat(36) })).toBe(false);
    expect(accepts({ target: otherAgent })).toBe(false);
    expect(accepts({ target: otherProject })).toBe(false);
    expect(accepts({ target: { ...target, extra: true } })).toBe(false);
    expect(accepts({ state: 'done' })).toBe(false);
    expect(accepts({ persistence: 'saved' })).toBe(false);
    expect(accepts({ persistence: 'unknown', applied: 'yes' })).toBe(false);
    expect(accepts({ persistence: 'unknown', applied: undefined })).toBe(false);
  });

  it('matches the supplied operation string without imposing admission formatting again', () => {
    const result = { ...receipt, operation: 'operation-1' };
    expect(isAgentHelperTemplateReceipt(result, target, 'operation-1')).toBe(true);
  });

  it('requires pending receipts to have no application or persistence observation', () => {
    const pending: AgentHelperTemplateReceipt = {
      ...receipt, state: 'pending', applied: null, persistence: 'not_observed',
    };
    expect(accepts(pending)).toBe(true);
    expect(accepts({ ...pending, applied: false })).toBe(false);
    expect(accepts({ ...pending, applied: true })).toBe(false);
    expect(accepts({ ...pending, persistence: 'unknown' })).toBe(false);
  });

  it.each(['observed', 'conflict'])('requires acceptance for %s', persistence => {
    expect(accepts({ persistence, applied: true })).toBe(true);
    expect(accepts({ persistence, applied: false })).toBe(false);
    expect(accepts({ persistence, applied: null })).toBe(false);
  });

  it.each(['unknown', 'not_observed'])('allows all settled application results for %s', persistence => {
    for (const applied of [true, false, null]) expect(accepts({ persistence, applied })).toBe(true);
  });

  it('allows only optional feature errors with 1–80 lowercase letters or underscores', () => {
    const prefix = 'agent_helper_template_';
    expect(accepts({ error: prefix + 'x' })).toBe(true);
    expect(accepts({ error: prefix + 'x_'.repeat(40) })).toBe(true);
    for (const error of [
      null, 'other_error', 'x' + prefix + 'x', prefix, prefix + 'x'.repeat(81), prefix + 'X', prefix + 'a1', prefix + 'x!',
    ]) {
      expect(accepts({ error })).toBe(false);
    }
  });
});
