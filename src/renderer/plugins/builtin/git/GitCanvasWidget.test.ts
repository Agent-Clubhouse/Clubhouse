import { describe, it, expect } from 'vitest';
import { manifest } from './manifest';
import { statusInfo } from './status-info';

// ── Status code mapping ─────────────────────────────────────────────

describe('GitCanvasWidget — statusInfo mapping', () => {
  it('maps ?? to Untracked (blue, U)', () => {
    const info = statusInfo('??');
    expect(info).toEqual({ label: 'Untracked', color: 'text-ctp-accent', short: 'U' });
  });

  it('maps ? to Untracked (blue, U)', () => {
    expect(statusInfo('?').short).toBe('U');
  });

  it('maps A to Added (green, A)', () => {
    const info = statusInfo('A');
    expect(info).toEqual({ label: 'Added', color: 'text-ctp-success', short: 'A' });
  });

  it('maps D to Deleted (red, D)', () => {
    expect(statusInfo('D').short).toBe('D');
    expect(statusInfo('D').color).toBe('text-ctp-error');
  });

  it('maps M to Modified (yellow, M)', () => {
    expect(statusInfo('M').short).toBe('M');
    expect(statusInfo('M').color).toBe('text-ctp-warning');
  });

  it('maps R to Renamed (mauve, R)', () => {
    expect(statusInfo('R100').short).toBe('R');
    expect(statusInfo('R100').color).toBe('text-ctp-mauve');
  });

  it('maps C to Copied (info, C)', () => {
    expect(statusInfo('C050').short).toBe('C');
    expect(statusInfo('C050').color).toBe('text-ctp-info');
  });

  it('maps unknown codes to Changed (~)', () => {
    expect(statusInfo('X').short).toBe('~');
  });

  it('trims whitespace before matching', () => {
    expect(statusInfo('  M  ').short).toBe('M');
  });
});

// ── Manifest — canvas widget declaration ────────────────────────────

describe('git manifest — canvas widget', () => {
  const widget = manifest.contributes!.canvasWidgets![0];

  it('declares git-status widget', () => {
    expect(widget.id).toBe('git-status');
  });

  it('labels widget as "Git Diff"', () => {
    expect(widget.label).toBe('Git Diff');
  });

  it('uses 700x500 default size for diff viewing', () => {
    expect(widget.defaultSize).toEqual({ width: 700, height: 500 });
  });

  it('includes projectId and worktreePath in metadataKeys', () => {
    expect(widget.metadataKeys).toContain('projectId');
    expect(widget.metadataKeys).toContain('worktreePath');
  });
});

// ── Read-only: no write actions ─────────────────────────────────────

describe('GitCanvasWidget — read-only contract', () => {
  it('component does not export or reference stage/commit/push handlers', async () => {
    // Import the module and verify no write operations are exposed
    const widgetModule = await import('./GitCanvasWidget');
    const exported = Object.keys(widgetModule);
    expect(exported).toEqual(['GitCanvasWidget']);
    // The component function itself should not have stage/commit/push as named exports
    expect(exported).not.toContain('handleStageAll');
    expect(exported).not.toContain('handleCommit');
    expect(exported).not.toContain('handlePush');
  });
});
