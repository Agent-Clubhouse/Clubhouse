import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import { appLog } from './log-service';
import { replaceFile } from '../util/atomic-file';
import { readStateFile, setAsideStateFile } from '../util/state-file-backup';
import type {
  CustomMarketplace,
  CustomMarketplaceAddRequest,
  CustomMarketplaceRemoveRequest,
  CustomMarketplaceToggleRequest,
} from '../../shared/marketplace-types';
import { assertCustomMarketplaceUrl } from '../../shared/custom-marketplace-url';

/**
 * Custom marketplace list is persisted at:
 *   ~/.clubhouse/plugin-data/_system/kv/custom-marketplaces.json
 *
 * This mirrors the pattern used for plugin enabled lists and settings.
 */

function getStoragePath(): string {
  return path.join(
    app.getPath('home'),
    '.clubhouse',
    'plugin-data',
    '_system',
    'kv',
    'custom-marketplaces.json',
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseMarketplaces(text: string): CustomMarketplace[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data) || !data.every((m) => !!m && typeof m.id === 'string' && typeof m.url === 'string')) {
    throw new Error('Not a custom marketplace list');
  }
  return data as CustomMarketplace[];
}

const UNREADABLE_MESSAGE = 'Could not read the saved custom marketplaces, so nothing was changed. Try again.';

/** Throws when the list can't be read or a damaged one can't be set aside, so no change is written over it. */
async function readMarketplaces(): Promise<CustomMarketplace[]> {
  const file = getStoragePath();
  const read = await readStateFile(file, { parse: parseMarketplaces });
  if (read.state === 'good') return read.value;
  if (read.state === 'missing') return [];
  appLog('marketplace:custom', 'warn', 'Failed to read custom marketplaces', { meta: { error: errorText(read.error) } });
  if (read.state === 'io-failed') throw new Error(UNREADABLE_MESSAGE);
  try {
    await setAsideStateFile(file, { setAsidePath: (attempt) => `${file}.corrupt-${Date.now()}-${attempt}` });
  } catch (err) {
    // telemetry-exempt: logged; the damaged file stays where it is and is not written over
    appLog('marketplace:custom', 'warn', 'Failed to set aside damaged custom marketplaces', { meta: { error: errorText(err) } });
    throw new Error(UNREADABLE_MESSAGE);
  }
  return [];
}

async function writeMarketplaces(marketplaces: CustomMarketplace[]): Promise<void> {
  const filePath = getStoragePath();
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await replaceFile(filePath, JSON.stringify(marketplaces, null, 2), undefined);
}

/** One read or change at a time, so changes aren't lost and a damaged file is set aside once. */
let queue: Promise<unknown> = Promise.resolve();

function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn);
  queue = run.catch((): void => undefined);
  return run;
}

function generateId(): string {
  return `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeUrl(url: string): string {
  let u = url.trim();
  // Ensure URL ends with registry.json if it doesn't already
  if (!u.endsWith('.json')) {
    u = u.replace(/\/$/, '') + '/registry.json';
  }
  return u;
}

export async function listCustomMarketplaces(): Promise<CustomMarketplace[]> {
  // An unreadable list shows as none (the read logs it); changes are refused.
  return serial(readMarketplaces).catch((): CustomMarketplace[] => []);
}

export function addCustomMarketplace(req: CustomMarketplaceAddRequest): Promise<CustomMarketplace> {
  return serial(async () => {
    const normalizedUrl = normalizeUrl(req.url);
    assertCustomMarketplaceUrl(normalizedUrl);

    const marketplaces = await readMarketplaces();

    // Check for duplicate URL
    const existing = marketplaces.find((m) => m.url === normalizedUrl);
    if (existing) {
      throw new Error(`A custom marketplace with this URL already exists: "${existing.name}"`);
    }

    const marketplace: CustomMarketplace = {
      id: generateId(),
      name: req.name.trim(),
      url: normalizedUrl,
      enabled: true,
    };

    marketplaces.push(marketplace);
    await writeMarketplaces(marketplaces);

    appLog('marketplace:custom', 'info', `Added custom marketplace: ${marketplace.name} (${marketplace.url})`);
    return marketplace;
  });
}

export function removeCustomMarketplace(req: CustomMarketplaceRemoveRequest): Promise<void> {
  return serial(async () => {
    const marketplaces = await readMarketplaces();
    const idx = marketplaces.findIndex((m) => m.id === req.id);
    if (idx === -1) {
      throw new Error(`Custom marketplace not found: ${req.id}`);
    }

    const removed = marketplaces.splice(idx, 1)[0];
    await writeMarketplaces(marketplaces);

    appLog('marketplace:custom', 'info', `Removed custom marketplace: ${removed.name}`);
  });
}

export function toggleCustomMarketplace(req: CustomMarketplaceToggleRequest): Promise<CustomMarketplace> {
  return serial(async () => {
    const marketplaces = await readMarketplaces();
    const marketplace = marketplaces.find((m) => m.id === req.id);
    if (!marketplace) {
      throw new Error(`Custom marketplace not found: ${req.id}`);
    }

    marketplace.enabled = req.enabled;
    await writeMarketplaces(marketplaces);

    appLog('marketplace:custom', 'info', `${req.enabled ? 'Enabled' : 'Disabled'} custom marketplace: ${marketplace.name}`);
    return marketplace;
  });
}
