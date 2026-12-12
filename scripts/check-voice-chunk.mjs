// node scripts/check-voice-chunk.mjs (or point CLUBHOUSE_MAIN_BUNDLE_FACTS
// at the production build's report). --baseline only prints the measurements.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bundle from './main-bundle-facts.js';

const { mainBundleFacts, bytesOfChunks, lazyChunkIds } = bundle;
export const VOICE_LAZY_FILES = [
  'voice/voice-session-service', 'voice/voice-preview', 'voice/voice-backends',
  'voice/live-session', 'voice/azure-voice-live-backend', 'voice/dispatcher-bridge',
  'voice/group/group-call-service', 'voice-control-settings', 'annex-voice-host',
  'annex-voice-broker', 'annex-voice-remote',
];
export const VOICE_MAIN_FILES = [
  'ipc/voice-handlers', 'ipc/voice-group-handlers', 'ipc/voice-remote-handlers',
  'ipc/voice-group-dispatcher-watch', 'services/annex-voice-lifecycle',
  'services/voice/voice-call-log', 'services/dispatcher/dispatcher-voice-call-log',
  'services/voice/group/group-remote-transport',
];

/** The same module placement assertions used by the individual CLI. */
export function assertVoiceChunk(facts) {
  const lazy = lazyChunkIds(facts, 'voice-calls') ?? [];
  const entry = facts.groups.main;
  const inChunks = (file, ids) => facts.modules.some(m => m.resource.replaceAll('\\', '/').endsWith('/src/main/' + file + '.ts')
    && m.chunks.some(id => ids.includes(id)));
  assert(bytesOfChunks(facts, lazy) > 0, 'Missing voice-calls chunk');
  for (const file of VOICE_LAZY_FILES) {
    assert(!inChunks('services/' + file, entry), file + ' leaked into main');
    assert(inChunks('services/' + file, lazy), file + ' missing from voice-calls');
  }
  for (const file of VOICE_MAIN_FILES) {
    assert(inChunks(file, entry), file + ' missing from main');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { facts, source } = await mainBundleFacts();
  const lazy = lazyChunkIds(facts, 'voice-calls') ?? [];
  const entry = facts.groups.main;
  console.log(JSON.stringify({
    source,
    mainBytes: bytesOfChunks(facts, entry),
    entryModules: facts.modules.filter(m => m.chunks.some(id => entry.includes(id))).length,
    voiceBytes: bytesOfChunks(facts, lazy),
  }));
  if (!process.argv.includes('--baseline')) assertVoiceChunk(facts);
}
