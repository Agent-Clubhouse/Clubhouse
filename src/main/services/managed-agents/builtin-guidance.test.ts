import { describe, expect, it } from 'vitest';
import { AUTO_BOUND_LEVELS, HELPER_DIFFICULTIES } from '../../../shared/helper-routing';
import { BUILTIN_TEXT } from './builtin-text/index';

const orchestrator = BUILTIN_TEXT['orchestrator.md'];
const qa = BUILTIN_TEXT['quality-assurance.md'];

/** The text under one heading or list item, up to the first line that `end` matches. */
function section(text: string, start: string, end: RegExp): string {
  const lines = text.split(/\r?\n/);
  const from = lines.findIndex((line) => line.startsWith(start));
  expect(from, `missing "${start}"`).toBeGreaterThanOrEqual(0);
  const length = lines.slice(from + 1).findIndex((line) => end.test(line));
  return lines.slice(from, length < 0 ? lines.length : from + 1 + length).join('\n');
}

describe('built-in brief, difficulty and UI review guidance', () => {
  it('gives an orchestrator every point of the brief template', () => {
    const template = section(orchestrator, '## Brief template', /^## /);
    const points = [
      /Goal: what a person will see or can do/,
      /Context: issue, decision, base commit/,
      /Unverified beliefs to check first/,
      /Files owned; outside files needed/,
      /Existing tests this makes wrong/,
      /Named code to reuse/,
      /What stays unchanged.*diagnostics/,
      /Done when: checkable cases.*failure and retry/,
      /UI only: placement, states, screen sizes, wording/,
      /Validation: exact commands/,
      /Stop and ask if/,
      /Report: commit.*results.*wasn't run/,
    ];
    points.forEach((point, i) => {
      expect(template).toMatch(new RegExp(`^${i + 1}\\. ${point.source}`, 'm'));
    });
  });

  it('rates difficulty on the task, and never passes the preset-only levels to start_helper', () => {
    const rubric = section(orchestrator, '- **Difficulty**', /^- /);
    expect(rubric).toContain('not brief length, urgency or diff size');
    for (const level of HELPER_DIFFICULTIES) expect(rubric).toMatch(new RegExp(`^  - \`${level}\``, 'm'));
    expect(rubric).toMatch(/`hard`: ambiguous, cross-cutting, or could fail unnoticed.*risk in the brief/);
    expect(rubric).toMatch(/Raise `easy`\/`medium` one level if the helper can't run the check/);
    const bounds = rubric.split('\n').find((line) => line.includes('not `start_helper` values'));
    expect(bounds).toBeDefined();
    for (const level of AUTO_BOUND_LEVELS) expect(bounds).toContain(`\`${level}\``);
    expect(bounds).toContain('never pass them');
  });

  it('gives a reviewer the UI checklist and the known-wrong-behaviour rule', () => {
    const ui = section(qa, '## UI changes', /^## /);
    expect(ui).toMatch(/every tab and state, empty and full/i);
    expect(ui).toMatch(/narrow and large text/);
    expect(ui).toContain('shared component');
    expect(ui).toContain('did not open');
    expect(qa).toMatch(/Known wrong behaviour.*fixed before merge.*owner and reason/);
  });

  it('requires the independent review to pass before a PR is opened', () => {
    expect(orchestrator).toContain('Require independent review to pass before opening a PR');
  });

  it('has the orchestrator brief the same checks to a default helper that reviews', () => {
    const review = section(orchestrator, '- Require independent review', /^- /);
    expect(review).toContain('default helper');
    expect(review).toContain('every tab and state (empty, full, narrow, large text)');
    expect(review).toContain('shared component');
    expect(review).toMatch(/what it didn't open/);
    expect(review).toMatch(/known wrong behaviour before merge.*owner and reason/);
  });
});
