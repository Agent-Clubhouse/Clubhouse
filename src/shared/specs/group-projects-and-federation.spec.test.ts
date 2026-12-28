import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { mentions } from '../../../specs/fixtures/group-projects-and-federation.json';
import { memberAddress } from '../group-project-members';
import { resolveMentions } from '../group-project-mentions';

it.each(mentions)('$scenario', ({ scenario, inputs, expected }) => {
  const feature = readFileSync(new URL('../../../specs/group-project-membership-and-identity.feature', import.meta.url), 'utf8');
  expect(feature.split(/\r?\n/).filter(line => line === `  Scenario: ${scenario}`)).toHaveLength(1);

  const members = inputs.members.map(({ agent, name, computer, machine }) => ({
    name, computer, address: memberAddress(agent, machine, inputs.host),
  }));
  const plain = resolveMentions(inputs.plain, members);
  expect([...plain.addresses]).toEqual(expected.plainRecipients);
  expect(plain.ambiguous).toEqual(expected.ambiguousNames);

  const qualified = resolveMentions(inputs.qualified, members);
  expect([...qualified.addresses]).toEqual(expected.qualifiedRecipients);
  expect(qualified.ambiguous).toEqual([]);
});
