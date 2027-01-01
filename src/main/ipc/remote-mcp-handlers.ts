/** An agent's remote MCP servers. Only a person at a window may ask: signing in is theirs to do. */
import { IPC } from '../../shared/ipc-channels';
import type { RemoteMcpServerInput } from '../../shared/remote-mcp';
import { personOnly } from './handle';
import { nullableArg, objectArg, stringArg } from './validation';

const load = () => import(/* webpackChunkName: "remote-mcp" */ '../services/remote-mcp');

export function registerRemoteMcpHandlers(): void {
  const handle = personOnly('Only a person can change remote servers.');
  const id = stringArg({ minLength: 1, maxLength: 200 });

  const serviceFor = async (agentId: string) => {
    const { isRemoteMcpAgent, remoteMcpService } = await load();
    if (!isRemoteMcpAgent(agentId)) throw new Error('This agent isn’t on this computer.');
    return remoteMcpService();
  };

  handle(IPC.REMOTE_MCP.LIST, [id], async (agentId) => (await serviceFor(agentId)).list(agentId));
  handle(IPC.REMOTE_MCP.SAVE, [id, nullableArg(id), objectArg<RemoteMcpServerInput>()], async (agentId, serverId, input) => (await serviceFor(agentId)).save(agentId, serverId, input));
  handle(IPC.REMOTE_MCP.REMOVE, [id, id], async (agentId, serverId) => (await serviceFor(agentId)).remove(agentId, serverId));
  handle(IPC.REMOTE_MCP.SIGN_IN, [id, id], async (agentId, serverId) => (await serviceFor(agentId)).signIn(agentId, serverId));
  handle(IPC.REMOTE_MCP.CANCEL_SIGN_IN, [id, id], async (agentId, serverId) => (await serviceFor(agentId)).cancelSignIn(agentId, serverId));
  handle(IPC.REMOTE_MCP.DISCONNECT, [id, id], async (agentId, serverId) => (await serviceFor(agentId)).disconnect(agentId, serverId));
}
