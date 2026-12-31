import { expect, it, vi } from 'vitest';

// Looking up or recognizing the bridge script must not load the config
// writer. In particular the writer itself uses the Antigravity reader.
vi.mock('./injection', () => { throw new Error('Loaded MCP injection'); });

it('loads Antigravity workspace rules without the writer', async () => {
  expect((await import('../../orchestrators/antigravity/mcp-config')).managedMemberText).toBeTypeOf('function');
});

it('loads managed native preflight without the writer', async () => {
  expect((await import('../managed-agents/native-preflight')).inspectNativeInputs).toBeTypeOf('function');
});

it('loads the Codex event adapter without the writer', async () => {
  expect((await import('../../orchestrators/adapters/codex-chat-events')).toCodexMcpServers).toBeTypeOf('function');
});
