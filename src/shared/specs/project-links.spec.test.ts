import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { applyProjectLinksOp, mergeProjectLinkRecords, parseProjectLinkRecords, projectLinkGroups, projectLinksView } from '../project-links';
import { indexLinkedState, linkedStateWrite, mergeLinkedStateRecords, projectLinkedState } from '../linked-project-state';
import { DEFAULT_PROJECT_STATE } from '../project-state';
import { links as fixtures } from '../../../specs/fixtures/projects-and-links.json';

const local = Array(16).fill('aa').join(':');
const peer = Array(16).fill('bb').join(':');
const third = Array(16).fill('cc').join(':');
const remote = (machine: string, project: string) => `remote||${machine}||${project}`;

it('binds each link fixture to a scenario in the feature', () => {
  const feature = readFileSync(new URL('../../../specs/project-links.feature', import.meta.url), 'utf8');
  const titles = [...feature.matchAll(/^ {2}Scenario: (.+)$/gm)].map((match) => match[1]);
  for (const { scenario } of Object.values(fixtures)) expect(titles.filter((title) => title === scenario)).toHaveLength(1);
});

it(fixtures.separation.scenario, () => {
  const { project, peerProject, decisionTime, linkTime, expectedLinkCount } = fixtures.separation;
  const other = remote(peer, peerProject);
  const separated = applyProjectLinksOp([], { type: 'keepSeparate', a: project, b: other }, local, decisionTime);
  const restored = parseProjectLinkRecords(JSON.parse(JSON.stringify(separated)));
  expect(projectLinksView(restored, local, 1)).toMatchObject({ links: [], keptSeparate: [[project, other].sort().join('\n')] });
  expect(projectLinksView(restored, peer, 1)).toMatchObject({ links: [], keptSeparate: [[peerProject, remote(local, project)].sort().join('\n')] });

  const linked = applyProjectLinksOp(restored, { type: 'link', a: project, b: other }, local, linkTime);
  const view = projectLinksView(linked, local, 2);
  expect(view.links).toHaveLength(expectedLinkCount);
  expect(view.keptSeparate).toEqual([]);
});

it(fixtures.identity.scenario, () => {
  const { project, expectedGroupCount, expectedMemberCount } = fixtures.identity;
  const linked = applyProjectLinksOp([], { type: 'link', a: project, b: remote(peer, project) }, local, 100);
  const groups = projectLinkGroups(linked);
  expect(groups).toHaveLength(expectedGroupCount);
  expect(groups[0]).toHaveLength(expectedMemberCount);
  expect(projectLinksView(linked, local, 1).links).toEqual([[project, remote(peer, project)]]);
  expect(projectLinksView(linked, peer, 1).links).toEqual([[remote(local, project), project]]);
  expect(projectLinksView(linked, third, 1).links.flat()).not.toContain(project);
});

it(fixtures.lateLink.scenario, () => {
  const { project, peerProject, oldLinkTime, unlinkTime, relinkTime, expectedGroupCount } = fixtures.lateLink;
  const link = { type: 'link', a: project, b: remote(peer, peerProject) } as const;
  const old = applyProjectLinksOp([], link, local, oldLinkTime);
  const unlinked = applyProjectLinksOp(old, { type: 'unlink', a: project }, local, unlinkTime);
  expect(projectLinkGroups(mergeProjectLinkRecords(old, unlinked))).toEqual([]);
  expect(projectLinkGroups(mergeProjectLinkRecords(unlinked, old))).toEqual([]);
  const relinked = applyProjectLinksOp(unlinked, link, local, relinkTime);
  expect(projectLinkGroups(mergeProjectLinkRecords(old, relinked))).toHaveLength(expectedGroupCount);
});

it(fixtures.pin.scenario, () => {
  const { project, peerProject, linkTime, pinTime, expectedPinned, expectedInactive } = fixtures.pin;
  const groups = projectLinkGroups(applyProjectLinksOp([], { type: 'link', a: project, b: remote(peer, peerProject) }, local, linkTime));
  const inactive = linkedStateWrite([], groups, { type: 'setInactive', projectId: project, inactive: true, at: linkTime }, local, linkTime);
  const copies = [[local, project], [peer, peerProject]];
  const inactiveIndex = indexLinkedState(inactive);
  for (const [machine, projectId] of copies) {
    const state = projectLinkedState(DEFAULT_PROJECT_STATE, groups, inactiveIndex, machine, linkTime);
    expect(state.inactiveProjectIds).toContain(projectId);
  }

  const pin = linkedStateWrite(inactive, groups, { type: 'setPinned', projectId: project, pinned: true }, local, pinTime);
  const index = indexLinkedState(mergeLinkedStateRecords(inactive, pin));
  for (const [machine, projectId] of copies) {
    const state = projectLinkedState(DEFAULT_PROJECT_STATE, groups, index, machine, pinTime);
    expect(state.pinnedProjectIds.includes(projectId)).toBe(expectedPinned);
    expect(state.inactiveProjectIds.includes(projectId)).toBe(expectedInactive);
  }
});
