import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createManagedStateStore } from './managed-agents/state-store';
import { writePendingSwitch } from './managed-agents/before-managed';
import { injectClubhouseMcp, injectTemplateMcpServers } from './clubhouse-mcp/injection';
import { appendChatEvent, flushTranscript, resetTranscriptCache } from './agent-runtime/chat-transcript';
import { CHAT_CONTRACT_VERSION } from '../../shared/chat';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => fixture.root }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

afterEach(async () => {
  resetTranscriptCache({ crash: true });
  await fs.promises.rm(fixture.root, { recursive: true, force: true });
});

describe('atomic write migrations (#4401 Part 3)', () => {
  it.each(['state', 'pending', 'json', 'toml', 'template', 'index'] as const)(
    '%s flushes before rename and removes its temporary file on rename failure',
    async site => {
      fixture.root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'atomic-migrations-'));
      const actualFs = await vi.importActual<typeof import('fs')>('fs');
      vi.mocked(fs.existsSync).mockImplementation(file => String(file).endsWith('clubhouse-mcp-bridge.js') || actualFs.existsSync(file));
      let indexSeq = 0;
      const write = async (): Promise<void> => {
        if (site === 'state') {
          await createManagedStateStore(path.join(fixture.root, 'state')).update(state => { state.helperTemplateChoice = true; });
        } else if (site === 'pending') {
          await writePendingSwitch('agent', { startedAt: 'now', parts: [] });
        } else if (site === 'index') {
          await appendChatEvent({ v: CHAT_CONTRACT_VERSION, agentId: 'agent', sessionId: 'session', seq: ++indexSeq,
            ts: indexSeq, type: 'session_state', data: { state: 'idle' } });
          await flushTranscript('agent');
        } else if (site === 'template') {
          await injectTemplateMcpServers(fixture.root, { personal: { command: 'node', args: ['personal.js'] } });
        } else {
          await injectClubhouseMcp(fixture.root, 'agent', 12345, site === 'toml'
            ? { mcpConfigFile: 'config.toml', settingsFormat: 'toml' } : undefined);
        }
      };
      const open = fs.promises.open.bind(fs.promises);
      const rename = fs.promises.rename.bind(fs.promises);
      const order: string[] = [];
      const temps: string[] = [];
      vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[1] === 'wx') {
          temps.push(String(args[0]));
          const sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementation(async () => { await sync(); order.push('sync'); });
        }
        return handle;
      });
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(from).includes('.tmp-')) {
          order.push('rename');
          expect(order[order.length - 2]).toBe('sync');
        }
        await rename(from, to);
      });
      await write();
      expect(order).toContain('rename');
      const failure = new Error('rename refused');
      vi.mocked(fs.promises.rename).mockRejectedValue(failure);
      if (site === 'index') {
        const indexFile = path.join(fixture.root, 'agent-logs', 'chat', 'agent', 'index.json');
        const before = await fs.promises.readFile(indexFile, 'utf-8');
        vi.mocked(fs.promises.rename).mockClear();
        await expect(write()).resolves.toBeUndefined();
        expect(fs.promises.rename).toHaveBeenCalledWith(
          expect.stringContaining('.index.json.tmp-'), indexFile,
        );
        expect(await fs.promises.readFile(indexFile, 'utf-8')).toBe(before);
        expect((await fs.promises.readdir(path.dirname(indexFile))).filter(name => name.includes('.tmp-'))).toEqual([]);
        vi.mocked(fs.promises.rename).mockImplementation(rename);
        await flushTranscript('agent');
        const updated = await fs.promises.readFile(indexFile, 'utf-8');
        expect(updated).not.toBe(before);
        expect(JSON.parse(updated)).toMatchObject({ sessions: [expect.objectContaining({ lastSeq: 2 })] });
        expect((await fs.promises.readdir(path.dirname(indexFile))).filter(name => name.includes('.tmp-'))).toEqual([]);
      } else {
        await expect(write()).rejects.toThrow('rename refused');
      }
      for (const temp of temps) {
        await expect(fs.promises.stat(temp)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    },
  );
});
