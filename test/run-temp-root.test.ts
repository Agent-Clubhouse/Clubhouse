import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import setup from './app-paths-global-setup';

describe("the run's temp folder", () => {
  it.skipIf(process.platform === 'win32')('is where tests make theirs, and goes with everything left in it', () => {
    expect(os.tmpdir()).toBe(process.env.CLUBHOUSE_TEST_APP_ROOT);
    // A second run, inside this one.
    const outer = os.tmpdir();
    vi.stubEnv('TMPDIR', outer);
    vi.stubEnv('CLUBHOUSE_TEST_APP_ROOT', '');
    try {
      const teardown = setup();
      const root = process.env.CLUBHOUSE_TEST_APP_ROOT!;
      const forgotten = fs.mkdtempSync(path.join(os.tmpdir(), 'forgotten-'));
      fs.writeFileSync(path.join(forgotten, 'file'), 'x');
      expect(path.dirname(forgotten)).toBe(root);
      teardown();
      expect(fs.existsSync(root)).toBe(false);
      expect(process.env.TMPDIR).toBe(outer);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
