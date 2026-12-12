// Run with Node 24: node --expose-gc scripts/profile-chat-transcript.mjs
// Exercise the main process storage module in isolation, with synthetic data.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dirname, join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'chat-profile-'));
const chat = new URL('../src/shared/chat/', import.meta.url);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === 'electron') return stub('export const app = { getPath: () => ' + JSON.stringify(root) + ' };');
    if (id === '../log-service') return stub('export const appLog = () => {};');
    if (id === '../../../shared/chat') return stub(
      'export { isChatEvent } from ' + JSON.stringify(new URL('events.ts', chat)) + ';' +
      'export { messageDisplay } from ' + JSON.stringify(new URL('message-routing.ts', chat)) + ';',
    );
    if (id === '../../../shared/chat/session-folds') return next(id + '.ts', context);
    return next(id, context);
  },
});
function stub(source) {
  return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
}

try {
  const { transcriptPath, readChatTranscript, chatTranscriptHead } =
    await import('../src/main/services/agent-runtime/chat-transcript.ts');
  hooks.deregister();
  const file = transcriptPath('fixture', 'one');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
  const count = 100_000;
  for (let base = 0; base < count; base += 1000) {
    const lines = Array.from({ length: 1000 }, (_, i) => JSON.stringify({
      v: 2, agentId: 'fixture', sessionId: 'one', seq: base + i + 1, ts: base + i + 1,
      type: 'agent_message_chunk', data: { text: 'example '.repeat(24) },
    }));
    appendFileSync(file, lines.join('\n') + '\n');
  }
  console.log(count, 'events,', statSync(file).size, 'bytes');
  global.gc();
  const start = performance.now();
  const before = process.memoryUsage().heapUsed;
  const rss = process.resourceUsage().maxRSS;
  const head = await chatTranscriptHead('fixture');
  console.log('cold index repair', Math.round(performance.now() - start), 'ms,',
    process.memoryUsage().heapUsed - before, 'heap delta before explicit GC,',
    rss, '→', process.resourceUsage().maxRSS, 'KiB process peak RSS');
  assert.deepEqual(head, { sessionId: 'one', lastSeq: count });
  for (const tail of [1, 40, 200, 2000]) {
    const runs = [];
    for (let i = 0; i < 51; i++) {
      const begin = performance.now();
      const events = await readChatTranscript('fixture', { tail });
      if (i) runs.push(performance.now() - begin);
      assert.equal(events.length, tail);
      assert.equal(events[0].seq, count - tail + 1);
      assert.equal(events.at(-1).seq, count);
    }
    console.log('tail', tail, 'median', runs.sort((a, b) => a - b)[25].toFixed(3), 'ms');
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
