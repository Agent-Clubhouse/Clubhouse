import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({ hold: null as Promise<void> | null, onRead: () => {} }));
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return {
    ...real,
    readFile: async (file: string, encoding: 'utf-8') => {
      const text = await real.readFile(file, encoding);
      h.onRead();
      await h.hold;
      return text;
    },
  };
});
vi.mock('./settings-store', () => ({
  replaceFile: async (file: string, body: string) => { fs.writeFileSync(file, body); },
}));

import { storedList } from './group-project-json-file';

let dir: string;
const file = () => path.join(dir, 'rows.json');

beforeEach(() => {
  h.hold = null;
  h.onRead = () => {};
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stored-list-'));
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('storedList', () => {
  it('keeps a change saved while the first read was still under way', async () => {
    fs.writeFileSync(file(), JSON.stringify({ version: 1, items: ['old'] }));
    let finishRead!: () => void;
    h.hold = new Promise((resolve) => { finishRead = resolve; });
    const hasOldText = new Promise<void>((resolve) => { h.onRead = resolve; });
    const list = storedList<string>(file, 'rows.json');

    const reading = list.load();
    await hasOldText;
    await list.save(['new']);
    finishRead();

    expect(await reading).toEqual(['new']);
    expect(await list.load()).toEqual(['new']);
  });

  it('reads the file once, and an unreadable one refuses unless something stands in for it', async () => {
    fs.writeFileSync(file(), JSON.stringify({ version: 1, items: ['a'] }));
    const list = storedList<string>(file, 'rows.json');
    expect(await list.load()).toEqual(['a']);
    fs.writeFileSync(file(), '{');
    expect(await list.load()).toEqual(['a']);

    await expect(storedList<string>(file, 'rows.json').load()).rejects.toThrow('rows.json could not be read');
    expect(await storedList<string>(file, 'rows.json', { unreadable: () => ['kept'] }).load()).toEqual(['kept']);
  });
});
