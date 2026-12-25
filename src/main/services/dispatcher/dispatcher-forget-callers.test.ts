/**
 * Forget everything is destructive, so only a person's confirmed click may
 * reach it (#4663): the desktop's Settings > Dispatcher confirm dialog over
 * its IPC, or a paired phone or desktop with the confirmation token the
 * settings route gave it. No agent, MCP tool or other automated caller has a
 * path to it. This pins the callers in the source: a new one fails here and
 * needs the same human confirmation before it is added to the list.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.resolve(__dirname, '../../..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== '__snapshots__' && entry.name !== 'node_modules') out.push(...sources(full)); continue; }
    if (!/\.(ts|tsx)$/.test(entry.name) || /\.(test|qa|spec)\.tsx?$/.test(entry.name) || /\.fixture\.ts$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
    out.push(full);
  }
  return out;
}

const files = sources(SRC).map((file) => ({ file: path.relative(SRC, file).split(path.sep).join('/'), text: fs.readFileSync(file, 'utf8') }));
const matching = (pattern: RegExp) => files.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

describe('who can reach Forget everything (#4663)', () => {
  it('only the desktop IPC handler and the phone command import the service that erases', () => {
    expect(matching(/from '[^']*\/dispatcher-forget'/)).toEqual([
      'main/ipc/dispatcher-handlers.ts',
      'main/services/mobile-dispatcher-settings.ts',
    ]);
  });

  it('the phone command runs only from the paired-device command route', () => {
    expect(matching(/forgetDispatcherFromPhone/)).toEqual([
      'main/services/annex-phone-commands.ts',
      'main/services/mobile-dispatcher-settings.ts',
    ]);
    // Those commands are built in one place, for the route that checks the device.
    expect(matching(/createPhoneCommands/)).toEqual(['main/services/annex-phone-command-routes.ts', 'main/services/annex-phone-commands.ts']);
  });

  it('the desktop IPC is called only from Settings > Dispatcher, behind its confirm dialog', () => {
    expect(matching(/FORGET_EVERYTHING/)).toEqual([
      'main/ipc/dispatcher-handlers.ts',
      'preload/dispatcher.ts',
      'shared/ipc-channels.ts',
    ]);
    expect(matching(/dispatcher\.forgetEverything\(\)/)).toEqual(['renderer/features/settings/DispatcherSettingsView.tsx']);
  });

  it('no MCP tool or agent-facing code names it', () => {
    const agentFacing = files.filter(({ file }) => /(^|\/)(clubhouse-mcp|mcp|chat)\//.test(file) || /mcp/i.test(path.basename(file)));
    expect(agentFacing.length).toBeGreaterThan(0);
    expect(agentFacing.filter(({ text }) => /forgetEverything|forget-everything|FORGET_EVERYTHING|forgetDispatcher/i.test(text)).map(({ file }) => file)).toEqual([]);
  });

  it('a desktop sends commands to another computer only from its human controls, never from an agent', () => {
    // sendChatCommand and answerRemoteChatInteraction are the only senders; the renderer's IPC is the only
    // caller that passes a command it didn't build. remote-managed sends only agent.restart.
    expect(matching(/\b(sendChatCommand|answerRemoteChatInteraction)\b/)).toEqual([
      'main/ipc/annex-client-handlers.ts',
      'main/services/annex-client-calls.ts',
      'main/services/annex-command-client.ts',
      'main/services/remote-managed.ts',
    ]);
    const managed = files.find(({ file }) => file === 'main/services/remote-managed.ts')!.text;
    expect(managed).not.toMatch(/forget/i);
  });
});
