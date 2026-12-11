import { describe, it, expect } from 'vitest';
import { VoiceCallContextQueue, voiceCallBlocks, isSlashMessage, takesVoiceTranscript } from './voice-call-transcript';
describe('call-end reference', () => {
  it('updates pending summaries, consumes once, and ignores late results', () => {
    const q = new VoiceCallContextQueue();
    q.add({ callId: 'a', page: 'calls/a.md' });
    q.add({ callId: 'a', summary: 'Topics, decisions, requests, open questions.' });
    const calls = q.take();
    expect(voiceCallBlocks(calls)).toHaveLength(1);
    expect(voiceCallBlocks(calls)[0].text).toContain('calls/a.md');
    q.add({ callId: 'a', summary: 'Late' });
    expect(q.take()).toEqual([]);
    q.restore(calls);
    expect(q.take()).toEqual(calls);
  });
  it('an async update cannot insert into a replacement runtime queue', () => {
    const q = new VoiceCallContextQueue();
    q.add({ callId: 'old', summary: 'Late result' }, true);
    expect(q.take()).toEqual([]);
    q.add({ callId: 'new', page: 'calls/new.md' });
    q.add({ callId: 'new', summary: 'Ready' }, true);
    expect(q.take()[0].summary).toBe('Ready');
  });
  it('has explicit fallbacks and rejects an invalid pointer', () => {
    expect(voiceCallBlocks([{ callId: 'a', page: 'calls/a.md' }])[0].text).toContain('Summary not ready yet; read the saved transcript if you need it.');
    expect(voiceCallBlocks([{ callId: 'a', summary: 'Discussed work', page: '../bad' }])[0].text).toContain('No saved transcript.');
  });
  it('redacts summary text before model delivery', () => {
    const text = voiceCallBlocks([{ callId: 'a', summary: 'Authorization: Bearer abc123secretvalue456' }])[0].text;
    expect(text).not.toContain('abc123secretvalue456');
  });
  it('keeps source and slash gates', () => {
    expect(takesVoiceTranscript('user')).toBe(true);
    expect(takesVoiceTranscript('mcp')).toBe(false);
    expect(isSlashMessage([{ type: 'text', text: '/compact' }])).toBe(true);
  });
});
