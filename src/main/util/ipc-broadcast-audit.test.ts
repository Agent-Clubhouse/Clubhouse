/* eslint-disable no-restricted-syntax -- TODO(TC-CRIT-03): structural readFileSync tests pending behavioral conversion */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Structural audit test — ensures all IPC send sites in src/main/ use
 * broadcastToAllWindows() instead of single-window patterns that silently
 * miss pop-out windows.
 *
 * Problematic patterns:
 *   - BrowserWindow.getFocusedWindow()
 *   - BrowserWindow.getAllWindows()[0]
 *   - getMainWindow()
 *
 * Files that legitimately need a single window reference (e.g. as a dialog
 * parent) are listed in the allow-list with a rationale.
 *
 * @see https://github.com/Agent-Clubhouse/Clubhouse/issues/237
 */

const MAIN_SRC_DIR = path.resolve(__dirname, '..');

/**
 * Regex matching single-window targeting patterns.
 * Captures the most common ways a developer might grab "one" window.
 */
const SINGLE_WINDOW_PATTERN =
  /getFocusedWindow\s*\(\)|getAllWindows\s*\(\)\s*\[\s*0\s*\]|getMainWindow\s*\(\)/;

/**
 * Allow-list of files (relative to src/main/) where single-window access is
 * justified. Each entry documents *why* it's acceptable.
 */
const ALLOWED_FILES: Record<string, string> = {
  // Menu items target the focused window intentionally — the user clicked a
  // menu in a specific window and expects that window to respond.
  'menu.ts': 'getFocusedWindow used to target the window whose menu was clicked',

  // dialog.showOpenDialog / dialog.showSaveDialog require a parent
  // BrowserWindow so the dialog is modal to the correct window.
  'ipc/agent-handlers.ts': 'getFocusedWindow used as dialog parent for showOpenDialog / showSaveDialog',
  'ipc/project-handlers.ts': 'getFocusedWindow used as dialog parent for showOpenDialog',
  // Recovery files are private to the original human main window. Focus is a
  // Save admission check, never a destination for a broadcast or private reply.
  'ipc/delete-patch-controller-window.ts': 'getFocusedWindow validates the original main window for its explicit retained-file Save; no broadcast',
  'ipc/delete-patch-handlers.ts': 'getFocusedWindow refuses local recovery Save from a different window; native dialog stays on the captured original window',

  // The feedback capture shortcut (#2101) screenshots the window the user was in
  // first; the review it opens goes to the main window, not a broadcast.
  'ipc/feedback-handlers.ts': 'getFocusedWindow picks the window to capture first for the feedback shortcut',

  // The health sampler (#2291) only asks whether any Clubhouse window has
  // focus, to pick its sampling mode; it sends nothing to a window.
  'telemetry/health.ts': 'getFocusedWindow checks whether any window is focused; no IPC',
  'services/actions/index.ts': 'getFocusedWindow checks app focus for return triggers; it does not target IPC at one window',

};

/**
 * Recursively collect all .ts source files (excluding tests and declaration
 * files) under the given directory.
 */
function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.d.ts')
    ) {
      results.push(full);
    }
  }
  return results;
}

describe('IPC broadcast audit', () => {
  it('should not use single-window IPC patterns outside the allow-list', () => {
    const files = collectSourceFiles(MAIN_SRC_DIR);
    const violations: { file: string; line: number; text: string }[] = [];

    for (const filePath of files) {
      const relative = path.relative(MAIN_SRC_DIR, filePath).split(path.sep).join('/');
      if (ALLOWED_FILES[relative]) continue;

      const content = fs.readFileSync(filePath, 'utf-8');
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (SINGLE_WINDOW_PATTERN.test(lines[i])) {
          violations.push({ file: relative, line: i + 1, text: lines[i].trim() });
        }
      }
    }

    if (violations.length > 0) {
      const report = violations
        .map((v) => `  ${v.file}:${v.line} → ${v.text}`)
        .join('\n');
      expect.fail(
        `Found ${violations.length} single-window IPC pattern(s) outside the allow-list.\n` +
          `Either migrate to broadcastToAllWindows() or add to the allow-list with justification.\n\n` +
          report,
      );
    }
  });

  it('should not have stale entries in the allow-list', () => {
    const stale: string[] = [];
    for (const relative of Object.keys(ALLOWED_FILES)) {
      const full = path.join(MAIN_SRC_DIR, relative);
      if (!fs.existsSync(full)) {
        stale.push(relative);
        continue;
      }
      const content = fs.readFileSync(full, 'utf-8');
      if (!SINGLE_WINDOW_PATTERN.test(content)) {
        stale.push(relative);
      }
    }

    if (stale.length > 0) {
      expect.fail(
        `Allow-list contains stale entries that no longer match any pattern:\n` +
          stale.map((f) => `  ${f}`).join('\n') +
          `\nRemove them to keep the allow-list accurate.`,
      );
    }
  });
});
