import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MANAGED_PAYLOAD_LIMITS } from '../../shared/remote-managed-payloads';
import { readManagedPayloadPrimary } from './managed-payload-primary';

let dir: string, file: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'managed-payload-primary-'))); file = path.join(dir, 'revisions', '1.json'); fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, '{"saved":1}'); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const kind = { prefix: 'part', parseRevision: (bytes: Buffer, builtin: boolean) => ({ ...JSON.parse(bytes.toString()) as object, builtin }) };

describe('a saved revision read without loading the catalog', () => {
  it('returns the whole file and stays current until the file or its folder is replaced', () => {
    const read = readManagedPayloadPrimary(kind, file, true); expect(read.value).toEqual({ saved: 1, builtin: true }); expect(() => read.current()).not.toThrow();
    fs.writeFileSync(`${file}.next`, '{"saved":1}'); fs.renameSync(`${file}.next`, file); expect(() => read.current()).toThrow('part_stale');
    const again = readManagedPayloadPrimary(kind, file, true); fs.renameSync(path.dirname(file), path.join(dir, 'old')); fs.mkdirSync(path.dirname(file)); fs.renameSync(path.join(dir, 'old', '1.json'), file);
    expect(() => again.current()).toThrow('part_stale');
  });
  it('notices new content of the same length', () => {
    const read = readManagedPayloadPrimary(kind, file, false); fs.writeFileSync(file, '{"saved":2}'); fs.utimesSync(file, new Date(1), new Date(1));
    expect(() => read.current()).toThrow('part_stale'); expect(readManagedPayloadPrimary(kind, file, false).signature).not.toBe(read.signature);
  });
  it('refuses a folder in its place, and an oversized file in the way its kind says', () => {
    fs.truncateSync(file, MANAGED_PAYLOAD_LIMITS.payloadBytes + 1);
    expect(() => readManagedPayloadPrimary(kind, file, false)).toThrow('part_stale'); expect(() => readManagedPayloadPrimary({ ...kind, oversize: 'staging_busy' }, file, false)).toThrow('part_staging_busy');
    fs.rmSync(file); fs.mkdirSync(file); expect(() => readManagedPayloadPrimary({ ...kind, oversize: 'staging_busy' }, file, false)).toThrow();
  });
});
