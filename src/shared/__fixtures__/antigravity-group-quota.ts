import type { QuotaWindow } from '../helper-routing';

export const AGY_QUOTA_AS_OF = Date.parse('2026-12-12T22:00:00Z');

// Public field names and values only, matching the mixed-group reply in #5760.
export const AGY_GROUP_QUOTA_REPLY = { command: { data: { groups: [
  { name: 'Gemini Models', description: 'Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)', buckets: [
    { name: 'Weekly limit', window: 'weekly', remaining_fraction: 1, reset_time: '2026-12-19T21:51:20Z' },
    { name: '5-hour limit', window: '5h', remaining_fraction: 1, reset_time: '2026-12-13T03:04:57Z' },
  ] },
  { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5', buckets: [
    { name: 'Weekly limit', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-18T19:29:00Z' },
    { name: '5-hour limit', window: '5h', remaining_fraction: 1, reset_time: null },
  ] },
] } } };

export const AGY_GROUP_QUOTA_WINDOWS: QuotaWindow[] = [
  { name: 'agy_bucket', group: 'Gemini Models', models: ['Gemini Neon', 'Gemini Carbon', 'Gemini Helium', 'Gemini Hydrogen', 'Orchestrator (Neon)', 'Orchestrator (Carbon)'], bucket: 'Weekly limit', window: 'weekly', usedPercent: 0, resetsAt: Date.parse('2026-12-19T21:51:20Z'), asOf: AGY_QUOTA_AS_OF },
  { name: 'agy_bucket', group: 'Gemini Models', models: ['Gemini Neon', 'Gemini Carbon', 'Gemini Helium', 'Gemini Hydrogen', 'Orchestrator (Neon)', 'Orchestrator (Carbon)'], bucket: '5-hour limit', window: '5h', usedPercent: 0, resetsAt: Date.parse('2026-12-13T03:04:57Z'), asOf: AGY_QUOTA_AS_OF },
  { name: 'agy_bucket', group: 'Claude and GPT models', models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'], bucket: 'Weekly limit', window: 'weekly', usedPercent: 100, limitReached: true, resetsAt: Date.parse('2026-12-18T19:29:00Z'), asOf: AGY_QUOTA_AS_OF },
  { name: 'agy_bucket', group: 'Claude and GPT models', models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'], bucket: '5-hour limit', window: '5h', usedPercent: 0, asOf: AGY_QUOTA_AS_OF },
];
