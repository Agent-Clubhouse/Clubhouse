import { expect, it, vi } from 'vitest';
import { remoteFiles } from './remote-files';

it('surfaces oversized drafts before a host write is sent', async () => {
  window.clubhouse.annexClient.fileOperation = vi.fn();
  const draft = 'é'.repeat(4194305);
  await expect(remoteFiles('host', 'p').writeFile('same.txt', draft)).rejects.toThrow('host file is unchanged');
  expect(window.clubhouse.annexClient.fileOperation).not.toHaveBeenCalled();
  expect(draft).toHaveLength(4194305);
});
