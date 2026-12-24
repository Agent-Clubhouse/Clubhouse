import { describe, it, expect } from 'vitest';
import { HELP_SECTIONS } from './help-content';

describe('Annex Network help (#3891)', () => {

  it('describes the one network page, pairing, devices and the sidebar as they ship', () => {
    const topic = HELP_SECTIONS.flatMap((s) => s.topics).find((t) => t.id === 'settings-annex')!;
    expect(topic.title).toBe('Annex Network');
    for (const part of [
      '**Annex Network on this computer**', '**Device name**', '**Only accept connections from this computer**', '**Add a device**',
      '**Discovered on this network**', '**Paste pairing link**', '**Pair without a link**', '**One-time code**', 'Clubhouse Go',
      '**Devices**', '**Pair again**', '**Leave this Annex Network?**', '**Leave network**', '**Keep**', '**Show**', '**Link** or **Keep separate**', '**Accept handoffs from other computers** is on by default',
      '## Each direction, and forwards', '**Allow pairing again**', '**Reset Annex Network**',
      'remote writes are limited to 512 KiB', '8 MiB maximum', 'review and preview are limited to 64 MiB',
      'local external editor is not supported', 'macOS, Linux and Windows',
      'not a regular file', 'linked or unusual', 'access is denied', 'native component is missing',
    ]) expect(topic.content, part).toContain(part);
    expect(topic.content).not.toMatch(/satellite|\*\*Annex control\*\*|Allow remote control|Pairing PIN|CLI view|\*\*Alias\*\*/i);
    expect(topic.content).not.toContain('—');
  });
});
