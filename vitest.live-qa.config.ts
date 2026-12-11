// Explicit real-CLI QA only. Apply the appropriate credential and network
// boundary before running; this config intentionally does not sanitize env.
import { defineConfig, Plugin } from 'vitest/config';
import * as path from 'path';
import * as fs from 'fs';

/** .md files as raw strings, as in vitest.config.ts: the drivers reach the Dispatcher's instructions and skills. */
function rawMarkdown(): Plugin {
  return {
    name: 'raw-markdown',
    transform(_code, id) {
      if (id.endsWith('.md')) return { code: `export default ${JSON.stringify(fs.readFileSync(id, 'utf-8'))};`, map: null };
    },
  };
}

export default defineConfig({
  plugins: [rawMarkdown()],
  test: {
    include: [
      'src/main/chat/*-smoke.test.ts',
      'src/main/chat/copilot/record-fixtures.test.ts',
      'src/main/orchestrators/quota-probes-smoke.test.ts',
      'scripts/check-copilot-sdk-chunk.test.ts',
    ],
    environment: 'node', mockReset: true, restoreMocks: true,
  },
  resolve: { alias: {
    electron: path.resolve(__dirname, 'src/__mocks__/electron.ts'),
    'monaco-editor': path.resolve(__dirname, 'src/__mocks__/monaco-editor.ts'),
    ws: path.resolve(__dirname, 'src/__mocks__/ws.ts'),
  } },
});
