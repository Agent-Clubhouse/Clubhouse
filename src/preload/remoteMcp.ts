import { IPC } from '../shared/ipc-channels';
import type { RemoteMcpServerInput, RemoteMcpServerView } from '../shared/remote-mcp';
import { request } from './request';
import { subscription } from './subscription';

export const remoteMcp = {
  remoteMcp: {
    list: request<[agentId: string], RemoteMcpServerView[]>(IPC.REMOTE_MCP.LIST, 1),
    /** `serverId` null adds one. */
    save: request<[agentId: string, serverId: string | null, input: RemoteMcpServerInput], RemoteMcpServerView>(IPC.REMOTE_MCP.SAVE, 3),
    remove: request<[agentId: string, serverId: string], void>(IPC.REMOTE_MCP.REMOVE, 2),
    /** Opens the browser. Resolves when the sign-in has finished or failed. */
    signIn: request<[agentId: string, serverId: string], RemoteMcpServerView>(IPC.REMOTE_MCP.SIGN_IN, 2),
    cancelSignIn: request<[agentId: string, serverId: string], void>(IPC.REMOTE_MCP.CANCEL_SIGN_IN, 2),
    disconnect: request<[agentId: string, serverId: string], void>(IPC.REMOTE_MCP.DISCONNECT, 2),
    onChanged: subscription<[agentId: string]>(IPC.REMOTE_MCP.CHANGED),
  },
};
