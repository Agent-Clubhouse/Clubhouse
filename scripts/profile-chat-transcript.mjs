// Run with Node 24: node --expose-gc scripts/profile-chat-transcript.mjs
// Exercise the main process storage module in isolation, with synthetic data.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, statSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dirname, extname, join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'chat-profile-'));
const chat = new URL('../src/shared/chat/', import.meta.url);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === 'electron') return stub('export const app = { getPath: () => ' + JSON.stringify(root) + ' };');
    if (id === '../log-service' || id === './log-service') return stub('export const appLog = () => {};');
    if (id === '../../../shared/chat') return stub(
      'export { isChatEvent } from ' + JSON.stringify(new URL('events.ts', chat)) + ';' +
      'export { messageDisplay } from ' + JSON.stringify(new URL('message-routing.ts', chat)) + ';',
    );
    if (id.startsWith('.') && !extname(id)) return next(id + '.ts', context);
    return next(id, context);
  },
});
function stub(source) {
  return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
}

try {
  const { transcriptPath, readChatTranscript, chatTranscriptHead, appendChatEvent, flushTranscript, resetTranscriptCache } =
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

  // Keep the streamed turn fixed and vary only the amount of saved history.
  for (const sessions of [1, 100, 500]) {
    const agentId = 'history-' + sessions;
    const sessionId = (i) => 'fb906982-3d13-4a3b-a251-' + i.toString(16).padStart(12, '0');
    for (let i = 1; i <= sessions; i++) {
      await appendChatEvent({ v: 2, agentId, sessionId: sessionId(i), seq: 1, ts: i, type: 'session_state', data: { state: 'idle' } });
    }
    await flushTranscript(agentId);
    resetTranscriptCache();
    const active = sessionId(sessions);
    const index = join(dirname(transcriptPath(agentId, active)), 'index.json');
    const saved = readFileSync(index);
    const chunks = Array.from({ length: 12_000 }, (_, i) => ({
      v: 2, agentId, sessionId: active, seq: i + 2, ts: sessions + i + 1,
      type: i % 8 ? 'agent_message_chunk' : 'agent_thought_chunk', data: { messageId: 'm', text: 'word ' + i + '。' },
    }));
    global.gc();
    const begin = performance.now();
    const initial = await chatTranscriptHead(agentId);
    const ready = performance.now();
    for (const chunk of chunks) await appendChatEvent(chunk);
    await flushTranscript(agentId);
    const done = performance.now();
    assert.deepEqual(initial, { sessionId: active, lastSeq: 1 });
    const expected = readFileSync(index);
    // Simulate a crash after the chunks reached disk but before the index did.
    resetTranscriptCache();
    writeFileSync(index, saved);
    const replay = performance.now();
    const repaired = await chatTranscriptHead(agentId);
    const end = performance.now();
    assert.deepEqual(repaired, { sessionId: active, lastSeq: chunks.length + 1 });
    assert.deepEqual(readFileSync(index), expected);
    assert.deepEqual((await readChatTranscript(agentId)).slice(1), chunks);
    console.log(sessions, 'sessions,', chunks.length, 'chunks, cold load', (ready - begin).toFixed(2),
      'ms, stream and flush', (done - ready).toFixed(2), 'ms, repair', (end - replay).toFixed(2), 'ms');
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
