import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachHandoffRefusalsOnFailure,
  collectHandoffRefusalsFromProfile,
  extractHandoffRefusalsFromLogText,
  parseHandoffRefusalLine,
} from '../e2e/handoff-stage-diagnostics';
import { HANDOFF_BY_HAND_STAGES, HANDOFF_OFFER_STAGES } from '../src/shared/handoff-stage-diagnostics';
import { removeTestTempDirSync } from './temp-dir';

const tempDirs: string[] = [];

function makeProfile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-stage-diag-'));
  tempDirs.push(dir);
  return dir;
}

function diagLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    t: 'diag',
    ts: '2026-12-08T15:00:00.000Z',
    ns: 'core:handoff',
    level: 'warn',
    msg: 'Handoff by hand refused',
    meta: { stage: 'authority' },
    ...overrides,
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTestTempDirSync(dir);
});

describe('handoff refusal E2E log filter', () => {
  it('rebuilds valid by-hand and MCP offer refusal entries without timestamps, prefixes, trace ids, or raw fields', () => {
    for (const stage of HANDOFF_BY_HAND_STAGES) {
      const parsed = parseHandoffRefusalLine(diagLine({
        meta: { stage },
        traceId: 'trace-123',
        spanId: 'span-456',
      }));
      expect(parsed).toEqual({ message: 'Handoff by hand refused', stage });
      expect(Object.keys(parsed!)).toEqual(['message', 'stage']);
    }

    for (const offerStage of HANDOFF_OFFER_STAGES) {
      const byHand = parseHandoffRefusalLine(diagLine({
        meta: { stage: 'offer', offerStage },
      }));
      expect(byHand).toEqual({ message: 'Handoff by hand refused', stage: 'offer', offerStage });
      expect(Object.keys(byHand!)).toEqual(['message', 'stage', 'offerStage']);

      const mcpOffer = parseHandoffRefusalLine(diagLine({
        msg: 'Handoff offer refused',
        meta: { offerStage },
        traceId: 'trace-789',
      }));
      expect(mcpOffer).toEqual({ message: 'Handoff offer refused', offerStage });
      expect(Object.keys(mcpOffer!)).toEqual(['message', 'offerStage']);
    }
  });

  it('drops injected lookalike messages, non-handoff namespaces, and renderer-sourced entries', () => {
    const lookalikes = [
      diagLine({ msg: 'Handoff by hand refused: /Users/alice/secret' }),
      diagLine({ msg: ' Handoff by hand refused' }),
      diagLine({ msg: 'Handoff by hand refused ' }),
      diagLine({ msg: 'handoff by hand refused' }),
      diagLine({ msg: 'Handoff by hand refused\n{"stage":"offer"}' }),
      diagLine({ msg: 'Handoff offer refused: /Users/alice/secret', meta: { offerStage: 'start' } }),
      diagLine({ msg: ' Handoff offer refused', meta: { offerStage: 'start' } }),
      diagLine({ msg: 'Handoff offer refused ', meta: { offerStage: 'start' } }),
      diagLine({ msg: 'handoff offer refused', meta: { offerStage: 'start' } }),
      diagLine({ msg: 'Handoff offer refused', ns: 'plugin:evil', meta: { offerStage: 'start' } }),
      diagLine({ msg: 'Handoff offer refused', window: 'main', meta: { offerStage: 'start' } }),
      diagLine({ ns: 'plugin:evil' }),
      diagLine({ ns: 'core:annex' }),
      diagLine({ level: 'error' }),
      diagLine({ t: 'event' }),
      diagLine({ window: 'main' }),
      diagLine({ window: 'popout' }),
    ];
    for (const line of lookalikes) {
      expect(parseHandoffRefusalLine(line)).toBeNull();
    }
  });

  it('drops unknown stage or offerStage values and mismatched pairings', () => {
    const invalidStages = [
      diagLine({ meta: { stage: 'unknown_stage' } }),
      diagLine({ meta: { stage: 'offer', offerStage: 'unknown_substage' } }),
      diagLine({ meta: { stage: 'authority', offerStage: 'source' } }),
      diagLine({ meta: { stage: 'authority', offerStage: 'start' } }),
      diagLine({ meta: { stage: 42 } }),
      diagLine({ meta: { stage: 'offer', offerStage: null } }),
      diagLine({ meta: {} }),
      diagLine({ meta: null }),
      diagLine({ msg: 'Handoff offer refused', meta: { offerStage: 'unknown_substage' } }),
      diagLine({ msg: 'Handoff offer refused', meta: { stage: 'offer', offerStage: 'start' } }),
      diagLine({ msg: 'Handoff offer refused', meta: { stage: 'offer' } }),
      diagLine({ msg: 'Handoff offer refused', meta: {} }),
      diagLine({ msg: 'Handoff offer refused', meta: { offerStage: 42 } }),
    ];
    for (const line of invalidStages) {
      expect(parseHandoffRefusalLine(line)).toBeNull();
    }
  });

  it('drops entries with any extra fields in meta or at top level, including secret-bearing ones', () => {
    const withExtras = [
      diagLine({ meta: { stage: 'offer', token: 'sk-live-secret1234567890abcdef' } }),
      diagLine({ meta: { stage: 'offer', offerStage: 'verify', path: '/Users/alice/.ssh/id_ed25519' } }),
      diagLine({ meta: { stage: 'respond', error: 'Bearer eyJhbGciOi.payload.sig' } }),
      diagLine({ meta: { stage: 'approval', extra: true } }),
      diagLine({ msg: 'Handoff offer refused', meta: { offerStage: 'start', token: 'sk-live-secret1234567890abcdef' } }),
      diagLine({ msg: 'Handoff offer refused', meta: { offerStage: 'persist', path: '/Users/alice/.env' } }),
      diagLine({ msg: 'Handoff offer refused', meta: { offerStage: 'verify' }, secret: 'top-level-secret' }),
      diagLine({ context: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }),
      diagLine({ secret: 'top-level-secret' }),
      diagLine({ detail: { stage: 'offer' } }),
    ];
    const extracted = extractHandoffRefusalsFromLogText(withExtras.join('\n'));
    expect(extracted).toEqual([]);
    const serialized = JSON.stringify(extracted);
    expect(serialized).not.toContain('sk-live-secret');
    expect(serialized).not.toContain('id_ed25519');
    expect(serialized).not.toContain('ghp_');
  });

  it('drops malformed JSON lines and non-object JSON values while keeping valid siblings', () => {
    const text = [
      '',
      'not json at all',
      '{"t":"diag","msg":"Handoff by hand refused","meta":{"stage":"offer"',
      '[]',
      '"Handoff by hand refused"',
      '123',
      'null',
      diagLine({ meta: { stage: 'resolve_target' } }),
      `PREFIX ${diagLine({ meta: { stage: 'approval' } })}`,
      diagLine({ meta: { stage: 'offer', offerStage: 'persist' } }),
    ].join('\n');

    expect(extractHandoffRefusalsFromLogText(text)).toEqual([
      { message: 'Handoff by hand refused', stage: 'resolve_target' },
      { message: 'Handoff by hand refused', stage: 'offer', offerStage: 'persist' },
    ]);
  });

  it('collects only from telemetry-*.jsonl under <profile>/.clubhouse/logs and returns empty when missing', () => {
    const profile = makeProfile();
    expect(collectHandoffRefusalsFromProfile(profile)).toEqual([]);

    const logsDir = path.join(profile, '.clubhouse', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'telemetry-2026-12-08T15-00-00.000.jsonl'), [
      JSON.stringify({ t: 'session', v: 4 }),
      diagLine({ meta: { stage: 'authority' } }),
      diagLine({ meta: { stage: 'offer', secret: 'must-drop' } }),
    ].join('\n'));
    fs.writeFileSync(path.join(logsDir, 'telemetry-2026-12-08T15-01-00.000.jsonl'), [
      'truncated-line{',
      diagLine({ meta: { stage: 'offer', offerStage: 'verify' } }),
      diagLine({ msg: 'Handoff offer refused', meta: { offerStage: 'start' } }),
    ].join('\n'));
    fs.writeFileSync(path.join(logsDir, 'other.log'), diagLine({ meta: { stage: 'respond' } }));

    expect(collectHandoffRefusalsFromProfile(profile)).toEqual([
      { message: 'Handoff by hand refused', stage: 'authority' },
      { message: 'Handoff by hand refused', stage: 'offer', offerStage: 'verify' },
      { message: 'Handoff offer refused', offerStage: 'start' },
    ]);
  });

  it('attaches rebuilt JSON artifacts on test failure only and never on pass', async () => {
    const profile = makeProfile();
    const logsDir = path.join(profile, '.clubhouse', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'telemetry-2026-12-08T15-00-00.000.jsonl'),
      `${diagLine({ meta: { stage: 'offer', offerStage: 'prepare' } })}\n`,
    );

    const passAttach = vi.fn(async () => {});
    await attachHandoffRefusalsOnFailure(
      { status: 'passed', expectedStatus: 'passed', attach: passAttach },
      [{ label: 'Desk', userDataDir: profile }],
    );
    expect(passAttach).not.toHaveBeenCalled();

    const failAttach = vi.fn(async () => {});
    await attachHandoffRefusalsOnFailure(
      { status: 'failed', expectedStatus: 'passed', attach: failAttach },
      [
        { label: 'Desk', userDataDir: profile },
        { label: 'duplicate-same-dir', userDataDir: profile },
      ],
    );
    expect(failAttach).toHaveBeenCalledTimes(1);
    const [name, payload] = failAttach.mock.calls[0] as unknown as [string, { body: string; contentType: string }];
    expect(name).toBe('handoff-by-hand-refusals-desk.json');
    expect(payload.contentType).toBe('application/json');
    expect(JSON.parse(payload.body)).toEqual([
      { message: 'Handoff by hand refused', stage: 'offer', offerStage: 'prepare' },
    ]);
    expect(payload.body).not.toContain('2026-12-08');
    expect(payload.body).not.toContain('core:handoff');
    expect(payload.body).not.toContain(profile);
  });
});
