import { describe, expect, it } from 'vitest';
import {
  anchorDisplaySummary,
  assignToDispatcherLabel,
  assignToDispatcherMention,
  parseArtifactMentions,
  parseArtifactMentionsDetailed,
  sortArtifactsByRecent,
  sortVersionsNewestFirst,
} from './agent-artifact-ordering';

describe('sortArtifactsByRecent', () => {
  it('sorts by highest createdAt across versionDetails or latest, breaking ties by latestVersion desc then artifactId asc', () => {
    const input = [
      { artifactId: 'beta', latestVersion: 1, versionDetails: [{ version: 1, createdAt: 200, bytes: 10 }] },
      { artifactId: 'alpha', latestVersion: 1, versionDetails: [{ version: 1, createdAt: 200, bytes: 10 }] },
      { artifactId: 'gamma', latestVersion: 3, versionDetails: [{ version: 1, createdAt: 50, bytes: 10 }, { version: 3, createdAt: 200, bytes: 20 }] },
      { artifactId: 'newest', latestVersion: 1, latest: { createdAt: 300, version: 1 } },
      { artifactId: 'oldest', latestVersion: 5, versionDetails: [{ version: 5, createdAt: 100, bytes: 10 }] },
    ];
    const snapshot = JSON.stringify(input);
    const sorted = sortArtifactsByRecent(input);
    expect(sorted.map((row) => row.artifactId)).toEqual(['newest', 'gamma', 'alpha', 'beta', 'oldest']);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it('handles missing versionDetails cleanly', () => {
    const sorted = sortArtifactsByRecent([
      { artifactId: 'b', latestVersion: 2 },
      { artifactId: 'a', latestVersion: 2 },
      { artifactId: 'c', latestVersion: 3 },
    ]);
    expect(sorted.map((row) => row.artifactId)).toEqual(['c', 'a', 'b']);
  });
});

describe('sortVersionsNewestFirst', () => {
  it('sorts version numbers numerically descending without mutating input', () => {
    const versions = [1, 10, 2, 3];
    expect(sortVersionsNewestFirst(versions)).toEqual([10, 3, 2, 1]);
    expect(versions).toEqual([1, 10, 2, 3]);
  });
});

describe('Dispatcher quick-assign helpers', () => {
  it('uses the configured Dispatcher name when present and falls back to Dispatcher when blank', () => {
    expect(assignToDispatcherLabel('Navi')).toBe('Assign to Navi');
    expect(assignToDispatcherLabel('  Atlas  ')).toBe('Assign to Atlas');
    expect(assignToDispatcherLabel('')).toBe('Assign to Dispatcher');
    expect(assignToDispatcherLabel('   ')).toBe('Assign to Dispatcher');
    expect(assignToDispatcherLabel(null)).toBe('Assign to Dispatcher');
    expect(assignToDispatcherLabel(undefined)).toBe('Assign to Dispatcher');

    expect(assignToDispatcherMention('Navi')).toBe('@Navi');
    expect(assignToDispatcherMention('  Atlas  ')).toBe('@Atlas');
    expect(assignToDispatcherMention('')).toBe('@Dispatcher');
    expect(assignToDispatcherMention('   ')).toBe('@Dispatcher');
    expect(assignToDispatcherMention(null)).toBe('@Dispatcher');
    expect(assignToDispatcherMention(undefined)).toBe('@Dispatcher');
  });
});

describe('parseArtifactMentions', () => {
  const targets = [
    { agentId: 'navi', name: 'Navi' },
    { agentId: 'navi-pro', name: 'Navi Pro' },
    { agentId: 'design', name: 'Design Reviewer' },
    { agentId: 'qa', name: 'QA' },
  ];

  it('matches case-insensitively with clean token boundaries, longest name first, deduplicated', () => {
    expect(parseArtifactMentions('Hey @navi and @NAVI, check this.', targets)).toEqual(['navi']);
    expect(parseArtifactMentions('Please ask @Navi Pro to review before @qa!', targets)).toEqual(['navi-pro', 'qa']);
    expect(parseArtifactMentions('(@Design Reviewer): looks great. @Navi.', targets)).toEqual(['design', 'navi']);
  });

  it('ignores email addresses and domain/handle suffixes', () => {
    expect(parseArtifactMentions('Email foo@Navi.com or @Navi.com or @Navi-bot or @Navi_2', targets)).toEqual([]);
    expect(parseArtifactMentions('Contact foo@Navi.com, cc @Navi', targets)).toEqual(['navi']);
  });

  it('treats duplicate agent names across projects as ambiguous rather than picking the first match', () => {
    const duplicateTargets = [
      { agentId: 'proj-a-navi', name: 'Navi' },
      { agentId: 'proj-b-navi', name: 'navi' },
      { agentId: 'qa', name: 'QA' },
    ];
    expect(parseArtifactMentions('Hey @Navi and @QA', duplicateTargets)).toEqual(['qa']);
    expect(parseArtifactMentionsDetailed('Hey @Navi and @QA', duplicateTargets)).toEqual({
      agentIds: ['qa'],
      ambiguousNames: ['Navi'],
    });
  });

  it('runs in strictly linear time on adversarial input (no ReDoS)', () => {
    const adversarial = `${'@'.repeat(50_000)} ${'a'.repeat(50_000)} @Navi`;
    const start = performance.now();
    const matched = parseArtifactMentions(adversarial, targets);
    const elapsedMs = performance.now() - start;
    expect(matched).toEqual(['navi']);
    expect(elapsedMs).toBeLessThan(250);
  });
});

describe('anchorDisplaySummary', () => {
  it('returns clean bounded quote text and never raw CSS selectors', () => {
    expect(anchorDisplaySummary({ selector: '#chart-1', textQuote: '  Quarterly   Revenue\nSummary  ' })).toBe('Quarterly Revenue Summary');
    expect(anchorDisplaySummary({ selector: 'div:nth-child(2) > span:nth-child(1)', textQuote: '' })).toBe('');
    expect(anchorDisplaySummary({ selector: '#hero', textQuote: '#hero' })).toBe('');
    expect(anchorDisplaySummary({ selector: '[data-testid="card"]', textQuote: '[data-testid="card"]' })).toBe('');
    expect(anchorDisplaySummary({ selector: 'div:nth-child(1)', textQuote: 'div:nth-child(1) > p:nth-child(2)' })).toBe('');
    expect(anchorDisplaySummary({ selector: '#a', textQuote: 'div > section > p' })).toBe('');
    expect(anchorDisplaySummary({ selector: '#a', textQuote: 'Issue #42 total revenue' })).toBe('Issue #42 total revenue');
    expect(anchorDisplaySummary({ selector: '#a', textQuote: 'a'.repeat(200) }, 20)).toBe(`${'a'.repeat(19)}…`);
    expect(anchorDisplaySummary(null)).toBe('');
  });
});
