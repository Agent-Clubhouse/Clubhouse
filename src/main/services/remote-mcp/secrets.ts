/**
 * Sign-ins for remote MCP servers: one file per agent and entry, encrypted with
 * the operating system's keychain through Electron `safeStorage`, mode 0600.
 *
 * - Nothing is written unless real encryption is available. Linux without a
 *   keyring (`basic_text`, a key anyone can look up) counts as unavailable.
 * - The agent and entry are inside the encrypted text and checked on reading,
 *   so a file copied over another agent's is refused.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { safeStorage } from 'electron';
import { isRecord } from '../../../shared/records';
import { replaceFile } from '../../util/atomic-file';
import { orIfMissing } from '../../util/missing-file';
import { RemoteMcpError } from './errors';
import type { OAuthClient, OAuthTokens } from './oauth';

export interface RemoteMcpSecret {
  /** The address the sign-in is for. Its token goes nowhere else. */
  serverUrl: string;
  origin: string;
  resource: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  client: OAuthClient;
  tokens: OAuthTokens;
}

export interface RemoteMcpSecretStore {
  /** Undefined when there is no sign-in, or this computer can't open it. */
  read(agentId: string, serverId: string): Promise<RemoteMcpSecret | undefined>;
  write(agentId: string, serverId: string, secret: RemoteMcpSecret): Promise<void>;
  remove(agentId: string, serverId: string): Promise<void>;
  available(): Promise<boolean>;
}

type Api = 'async' | 'sync';

/** The async API where all of it exists, else the sync one; never a mix. Both read each other's data. */
function api(): Api | undefined {
  const s = safeStorage as Partial<typeof safeStorage> | undefined;
  if (typeof s?.isAsyncEncryptionAvailable === 'function' && typeof s.encryptStringAsync === 'function' && typeof s.decryptStringAsync === 'function') return 'async';
  if (typeof s?.isEncryptionAvailable === 'function' && typeof s.encryptString === 'function' && typeof s.decryptString === 'function') return 'sync';
  return undefined;
}

async function usableApi(): Promise<Api | undefined> {
  const found = api();
  try {
    if (process.platform === 'linux') {
      const backend = safeStorage.getSelectedStorageBackend?.();
      if (typeof backend !== 'string' || backend === 'basic_text' || backend === 'unknown') return undefined;
    }
    if (found === 'async') return (await safeStorage.isAsyncEncryptionAvailable()) === true ? found : undefined;
    return found && safeStorage.isEncryptionAvailable() === true ? found : undefined;
  } catch {
    // telemetry-exempt: not ready or not there is the same answer, and the caller tells the person
    return undefined;
  }
}

export function createSecretStore(directory: () => string): RemoteMcpSecretStore {
  const fileOf = (agentId: string, serverId: string): string =>
    path.join(directory(), `${createHash('sha256').update(JSON.stringify([agentId, serverId])).digest('hex')}.json`);

  return {
    available: async () => (await usableApi()) !== undefined,

    async read(agentId, serverId) {
      const raw = await orIfMissing(fs.promises.readFile(fileOf(agentId, serverId), 'utf8'), undefined);
      if (raw === undefined) return undefined;
      const use = await usableApi();
      if (!use) return undefined;
      try {
        const sealed = Buffer.from((JSON.parse(raw) as { data: string }).data, 'base64');
        const text = use === 'async' ? (await safeStorage.decryptStringAsync(sealed)).result : safeStorage.decryptString(sealed);
        const saved: unknown = JSON.parse(text);
        if (!isRecord(saved) || saved.agentId !== agentId || saved.serverId !== serverId || !isRecord(saved.secret)) return undefined;
        return saved.secret as unknown as RemoteMcpSecret;
      } catch {
        // telemetry-exempt: written under another keychain or damaged: the person is asked to reconnect
        return undefined;
      }
    },

    async write(agentId, serverId, secret) {
      const use = await usableApi();
      if (!use) throw new RemoteMcpError('storage');
      const text = JSON.stringify({ agentId, serverId, secret });
      let sealed: Buffer;
      try {
        sealed = use === 'async' ? await safeStorage.encryptStringAsync(text) : safeStorage.encryptString(text);
      } catch {
        throw new RemoteMcpError('storage');
      }
      const file = fileOf(agentId, serverId);
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await replaceFile(file, JSON.stringify({ version: 1, data: sealed.toString('base64') }), 0o600);
    },

    remove: (agentId, serverId) => fs.promises.rm(fileOf(agentId, serverId), { force: true }),
  };
}
