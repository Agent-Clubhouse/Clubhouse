import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import fixtures from '../../../specs/fixtures/approvals-and-permission-gating.json';
import { evaluateGrant, type Grant, type GrantCall } from '../agent-grants';
import { reviewApprovalView } from '../approval-routing';
import { assertExecutionPolicy, helperExecutionPolicy, type ExecutionPolicy } from '../execution-policy';
import { grantRequestAllowEffect, type GrantRequest } from '../grant-requests';

it('binds every approval fixture to one feature scenario', () => {
  expect(fixtures.schemaVersion).toBe(1);
  const titles = ['approvals-and-policy-checks', 'cross-device-approval-reconciliation']
    .flatMap(feature => Array.from(readFileSync(`specs/${feature}.feature`, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title));
  for (const group of Object.values(fixtures).filter(Array.isArray)) {
    for (const { scenario } of group) expect(titles.filter(title => title === scenario)).toHaveLength(1);
  }
});

it.each(fixtures.launches)('$scenario', ({ inputs, expected }) => {
  const launch = () => assertExecutionPolicy(inputs.provider, inputs.runtime as 'chat' | 'headless', inputs.policy as ExecutionPolicy);
  if (expected.refusal) expect(launch).toThrow(expected.refusal);
  else expect(launch).not.toThrow();
});

it.each(fixtures.helperPolicies)('$scenario', ({ inputs, expected }) => {
  const parent = inputs.parent as ExecutionPolicy;
  const ceiling = inputs.ceiling as Parameters<typeof helperExecutionPolicy>[2];
  expect(helperExecutionPolicy({}, parent, ceiling)).toEqual(expected.inherited);
  expect(() => helperExecutionPolicy(inputs.broader as ExecutionPolicy, parent, ceiling)).toThrow(expected.refusal);
});

it.each(fixtures.grantChecks)('$scenario', ({ inputs, expected }) => {
  expect(evaluateGrant(inputs.call as GrantCall, inputs.grants as Grant[])).toEqual(expected);
});

it.each(fixtures.grantChoices)('$scenario', ({ inputs, expected }) => {
  expect(grantRequestAllowEffect({ kind: inputs.callKind as GrantRequest['kind'] })).toBe(expected.callEffect);
  expect(grantRequestAllowEffect({ kind: inputs.permissionKind as GrantRequest['kind'] })).toBe(expected.permissionEffect);
});

it.each(fixtures.browserReview)('$scenario', ({ inputs, expected }) => {
  const request = { requestId: inputs.requestId, browserEvaluateReview: inputs.review };
  const reviewed = reviewApprovalView(request)?.canonical;
  expect(JSON.parse(reviewed!)).toEqual(request);
  const changed = { ...request, browserEvaluateReview: { ...inputs.review, uniqueContextId: inputs.newContext } };
  expect(reviewApprovalView(changed)?.canonical).not.toBe(reviewed);
  expect(grantRequestAllowEffect({ ...request, kind: 'call' })).toBe(expected.effect);
});
