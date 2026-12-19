import { IPC } from './ipc-channels';

export type IpcInvoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

export interface McpInstallReviewCard {
  readonly id: string;
  readonly action: string;
  readonly host: string;
  readonly agent: string;
  readonly part: string;
  readonly urlHost: string;
  readonly scopes: readonly string[];
  readonly changes: readonly string[];
  readonly entryRequired: boolean;
  readonly expiresAt: number;
}

/** The response contract is keyed by channel so both IPC endpoints derive from it. */
export interface IpcResponseMap {
  [IPC.MCP_INSTALL.LIST]: readonly McpInstallReviewCard[];
  [IPC.MCP_INSTALL.ANSWER]: 'accepted' | 'declined' | 'stale';
  [IPC.MCP_INSTALL.ENTER]: 'entered' | 'unavailable';
  [IPC.PROJECT.PICK_DIR]: string | null;
  [IPC.PROJECT.IMPORT_LIST]: import('./project-import').ImportUserResult<import('./project-import').ImportStatus[]>;
  [IPC.PROJECT.IMPORT_RETIRE_REVIEW]: import('./project-import').ImportUserResult<import('./project-import').ImportRetirementReview>;
  [IPC.PROJECT.IMPORT_RETIRE]: import('./project-import').ImportUserResult<import('./project-import').ImportStatus>;
  [IPC.PROJECT.IMPORT_CANCEL]: import('./project-import').ImportUserResult<{ status: 'not_running' | 'cancellation_requested'; receipt: import('./project-import').ImportStatus; message?: string }>;
}

export type IpcResponse<Channel extends keyof IpcResponseMap> = IpcResponseMap[Channel];

export function typedInvoke<Channel extends keyof IpcResponseMap>(
  invoke: IpcInvoke,
  channel: Channel,
  ...args: unknown[]
): Promise<IpcResponse<Channel>> {
  return invoke(channel, ...args) as Promise<IpcResponse<Channel>>;
}
