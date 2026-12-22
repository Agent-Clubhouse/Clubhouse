import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import {
  listCustomMarketplaces,
  addCustomMarketplace,
  removeCustomMarketplace,
  toggleCustomMarketplace,
} from './custom-marketplace-service';

const dir = path.join(app.getPath('home'), '.clubhouse', 'plugin-data', '_system', 'kv');
const file = path.join(dir, 'custom-marketplaces.json');

function save(body: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, body);
}

const written = () => JSON.parse(fs.readFileSync(file, 'utf-8')) as Array<{ id: string; name: string; enabled: boolean }>;

describe('custom-marketplace-service', () => {
  beforeEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('listCustomMarketplaces', () => {
    it('returns empty array when file does not exist', async () => {
      expect(await listCustomMarketplaces()).toEqual([]);
    });

    it('returns parsed marketplace list', async () => {
      const data = [
        { id: 'cm-1', name: 'My Store', url: 'https://example.com/registry.json', enabled: true },
      ];
      save(JSON.stringify(data));

      const result = await listCustomMarketplaces();
      expect(result).toEqual(data);
    });

    it('returns an empty array for a damaged file, keeping its bytes aside', async () => {
      save('not json');

      expect(await listCustomMarketplaces()).toEqual([]);
      const [aside, ...rest] = fs.readdirSync(dir);
      expect(rest).toEqual([]);
      expect(aside).toMatch(/^custom-marketplaces\.json\.corrupt-/);
      expect(fs.readFileSync(path.join(dir, aside), 'utf-8')).toBe('not json');
    });

    it('sets aside a file that is not a list before adding to a new one', async () => {
      save('{"id":"cm-1"}');

      await addCustomMarketplace({ name: 'New', url: 'https://example.com/registry.json' });
      expect(written().map((m) => m.name)).toEqual(['New']);
      const aside = fs.readdirSync(dir).find((name) => name.includes('.corrupt-'))!;
      expect(fs.readFileSync(path.join(dir, aside), 'utf-8')).toBe('{"id":"cm-1"}');
    });
  });

  describe('addCustomMarketplace', () => {
    it('adds a marketplace and persists it', async () => {
      const result = await addCustomMarketplace({
        name: 'My Store',
        url: 'https://example.com/registry.json',
      });

      expect(result.name).toBe('My Store');
      expect(result.url).toBe('https://example.com/registry.json');
      expect(result.enabled).toBe(true);
      expect(result.id).toMatch(/^custom-/);

      expect(written()).toEqual([result]);
    });

    it('auto-appends registry.json when URL does not end with .json', async () => {
      const result = await addCustomMarketplace({
        name: 'My Store',
        url: 'https://example.com/my-registry/',
      });

      expect(result.url).toBe('https://example.com/my-registry/registry.json');
    });

    it.each(['http://localhost:8080', 'http://127.0.0.1:8080/registry.json', 'http://[::1]:8080/registry.json'])('accepts loopback URL %s', async (url) => {
      await addCustomMarketplace({ name: 'Local', url });
      expect(written()).toHaveLength(1);
    });

    it.each([
      'http://example.com/registry.json',
      'file:///tmp/registry.json',
      'ftp://example.com/registry.json',
      'javascript:void(0)',
      'data:application/json,{}',
      'example.com/registry.json',
    ])('refuses %s and leaves the saved list as it was', async (url) => {
      const existing = [{ id: 'cm-1', name: 'Existing', url: 'https://example.com/registry.json', enabled: true }];
      save(JSON.stringify(existing));

      await expect(addCustomMarketplace({ name: 'New', url })).rejects.toThrow('Custom marketplace URL');
      expect(written()).toEqual(existing);
    });

    it('throws on duplicate URL', async () => {
      const existing = [
        { id: 'cm-1', name: 'Existing', url: 'https://example.com/registry.json', enabled: true },
      ];
      save(JSON.stringify(existing));

      await expect(
        addCustomMarketplace({
          name: 'New Name',
          url: 'https://example.com/registry.json',
        }),
      ).rejects.toThrow('already exists');
    });
  });

  describe('removeCustomMarketplace', () => {
    it('removes marketplace by id', async () => {
      const data = [
        { id: 'cm-1', name: 'Store A', url: 'https://a.com/registry.json', enabled: true },
        { id: 'cm-2', name: 'Store B', url: 'https://b.com/registry.json', enabled: true },
      ];
      save(JSON.stringify(data));

      await removeCustomMarketplace({ id: 'cm-1' });

      expect(written().map((m) => m.id)).toEqual(['cm-2']);
    });

    it('throws when marketplace not found', async () => {
      save('[]');

      await expect(removeCustomMarketplace({ id: 'nonexistent' })).rejects.toThrow('not found');
    });
  });

  it('still lists and removes a saved entry whose URL is no longer accepted', async () => {
    save(JSON.stringify([{ id: 'cm-1', name: 'Old', url: 'http://example.com/registry.json', enabled: true }]));

    expect((await listCustomMarketplaces()).map((m) => m.id)).toEqual(['cm-1']);
    await removeCustomMarketplace({ id: 'cm-1' });
    expect(written()).toEqual([]);
  });

  describe('toggleCustomMarketplace', () => {
    it('toggles enabled state', async () => {
      const data = [
        { id: 'cm-1', name: 'Store', url: 'https://a.com/registry.json', enabled: true },
      ];
      save(JSON.stringify(data));

      const result = await toggleCustomMarketplace({ id: 'cm-1', enabled: false });
      expect(result.enabled).toBe(false);

      expect(written()[0].enabled).toBe(false);
    });

    it('throws when marketplace not found', async () => {
      save('[]');

      await expect(toggleCustomMarketplace({ id: 'nonexistent', enabled: true })).rejects.toThrow('not found');
    });
  });

  it('runs concurrent changes one at a time, losing none', async () => {
    const add = (name: string) => addCustomMarketplace({ name, url: `https://${name}.example.com/registry.json` });
    const [a, b] = await Promise.all([add('a'), add('b'), add('c')]);
    expect(written().map((m) => m.name)).toEqual(['a', 'b', 'c']);

    await Promise.all([
      toggleCustomMarketplace({ id: a.id, enabled: false }),
      removeCustomMarketplace({ id: b.id }),
      add('d'),
    ]);
    expect(written().map((m) => [m.name, m.enabled])).toEqual([['a', false], ['c', true], ['d', true]]);
  });
});
