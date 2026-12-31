import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { CopilotCliProvider } from '../orchestrators/copilot-cli-provider';
import { canonical } from '../../shared/canonical';
import { MANAGED_SKILLS_MANIFEST, skillsFolderOf } from '../../shared/skills-folder';
import { plainFolderReviewMessage, removeReviewedPlainAgentFolder, reviewPlainAgentFolder } from './agent-folder-review';
import { getBaseDirPath } from './base-dir';
import { readDeliveredFiles, saveDeliveredFiles, sha256, witnessWorktree } from './clubhouse-delivered-files';
import { injectClubhouseMcp } from './clubhouse-mcp/injection';
import { beginClubhouseDelivery } from './clubhouse-owned-files';
import { _resetForTesting, getHooksConfigPath, restoreForAgent, snapshotFile } from './config-pipeline';
import { writeMcpFile } from './managed-agents/deliver-mcp';

vi.mock('./base-dir', () => ({ getBaseDirPath: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const claude = new ClaudeCodeProvider();
const mcpRel = claude.conventions.mcpConfigFile;
const servers = { example: { command: 'fixture-server' } };
const managedContent = JSON.stringify({ mcpServers: servers }, null, 2);
const agentId = 'fixture-agent';
const hookUrl = 'http://127.0.0.1:9999/hook';
let scratch: string;
let folder: string;
let mcp: string;

beforeEach(() => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plain-delivery-')));
  vi.mocked(getBaseDirPath).mockReturnValue(path.join(scratch, 'profile'));
  folder = path.join(scratch, 'project', '.clubhouse', 'agents', agentId);
  fs.mkdirSync(folder, { recursive: true });
  mcp = path.join(folder, mcpRel);
});

afterEach(() => {
  _resetForTesting();
  vi.restoreAllMocks();
  removeTestTempDirSync(scratch);
});

async function deliverMcp(): Promise<void> {
  const delivery = await beginClubhouseDelivery(folder, [mcpRel]);
  await writeMcpFile(folder, claude, servers, delivery);
}

/** The terminal snapshots config after managed delivery, before adding the live entries. */
async function addClaudeRunConfig(): Promise<string> {
  const hooks = getHooksConfigPath(claude, folder)!;
  await snapshotFile(agentId, hooks);
  await snapshotFile(agentId, mcp);
  await claude.writeHooksConfig(folder, hookUrl);
  await injectClubhouseMcp(folder, agentId, 9999, claude.conventions);
  expect(fs.existsSync(hooks)).toBe(true);
  expect(JSON.parse(fs.readFileSync(mcp, 'utf8')).mcpServers).toHaveProperty('clubhouse');
  return hooks;
}

async function expectPreserved(rel: string, kind: 'file' | 'unsafe' = 'file'): Promise<void> {
  const source = path.join(folder, rel);
  const before = fs.readFileSync(source);
  const review = await reviewPlainAgentFolder(folder);
  expect(review.entries).toContainEqual(expect.objectContaining({ name: rel, kind }));
  const trash = vi.fn();
  await expect(removeReviewedPlainAgentFolder(folder, review, () => {}, trash)).rejects.toThrow();
  expect(trash).not.toHaveBeenCalled();
  expect(fs.readFileSync(source)).toEqual(before);
}

describe('plain agent folder delivery and stop restoration', () => {
  it('allows removal after a fresh hook file disappears and the managed MCP bytes are restored', async () => {
    const instructions = 'Fixture instructions.\n';
    const instructionsRel = claude.conventions.localInstructionsFile;
    const delivery = await beginClubhouseDelivery(folder, [instructionsRel, mcpRel]);
    await delivery.verify();
    await claude.writeInstructions(folder, instructions);
    await delivery.record(instructionsRel, instructions);
    await writeMcpFile(folder, claude, servers, delivery);
    const hooks = await addClaudeRunConfig();
    expect(plainFolderReviewMessage(await reviewPlainAgentFolder(folder))).toBeDefined();
    await restoreForAgent(agentId);

    expect(fs.existsSync(hooks)).toBe(false);
    expect(fs.readFileSync(mcp, 'utf8')).toBe(managedContent);
    expect((await readDeliveredFiles(folder)).get(mcpRel)?.wholeFile?.sha256).toBe(sha256(managedContent));
    const review = await reviewPlainAgentFolder(folder);
    expect(review.entries).toContainEqual(expect.objectContaining({ name: mcpRel, kind: 'generated' }));
    expect(plainFolderReviewMessage(review)).toBeUndefined();
    const saved = path.join(scratch, 'trash');
    fs.mkdirSync(saved);
    const trash = vi.fn(async (file: string) => fs.renameSync(file, path.join(saved, path.basename(file))));
    await removeReviewedPlainAgentFolder(folder, review, () => {}, trash);
    expect(trash).toHaveBeenCalledTimes(2);
    expect(trash).toHaveBeenCalledWith(mcp);
    expect(trash).toHaveBeenCalledWith(path.join(folder, instructionsRel));
    expect(fs.readFileSync(path.join(saved, mcpRel), 'utf8')).toBe(managedContent);
    expect(fs.readFileSync(path.join(saved, instructionsRel), 'utf8')).toBe(instructions);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('cleans up Claude run config when neither file existed before start', async () => {
    const hooks = await addClaudeRunConfig();
    await restoreForAgent(agentId);
    expect(fs.existsSync(hooks)).toBe(false);
    expect(fs.existsSync(mcp)).toBe(false);
    const trash = vi.fn();
    await removeReviewedPlainAgentFolder(folder, await reviewPlainAgentFolder(folder), () => {}, trash);
    expect(trash).not.toHaveBeenCalled();
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('preserves settings and servers added during the run', async () => {
    await deliverMcp();
    const hooks = await addClaudeRunConfig();
    const settings = { ...JSON.parse(fs.readFileSync(hooks, 'utf8')), permissions: { deny: ['WebFetch'] } };
    fs.writeFileSync(hooks, JSON.stringify(settings));
    const mcpSettings = JSON.parse(fs.readFileSync(mcp, 'utf8'));
    mcpSettings.mcpServers.personal = { command: 'personal-server' };
    fs.writeFileSync(mcp, JSON.stringify(mcpSettings));
    await restoreForAgent(agentId);

    expect(JSON.parse(fs.readFileSync(hooks, 'utf8'))).toEqual({ permissions: settings.permissions });
    expect(JSON.parse(fs.readFileSync(mcp, 'utf8')).mcpServers).toEqual({ ...servers, personal: { command: 'personal-server' } });
    await expectPreserved('.claude/settings.local.json');
    await expectPreserved(mcpRel);
  });

  it('keeps the actual Copilot hook stub and unknown files after stop', async () => {
    const copilot = new CopilotCliProvider();
    const rel = copilot.conventions.mcpConfigFile;
    const workspaceMcp = path.join(folder, rel);
    const workspaceMcpBytes = '{ /* user configuration */ "mcpServers": { "local": { "command": "fixture" }, }, }\n';
    fs.mkdirSync(path.dirname(workspaceMcp), { recursive: true });
    fs.writeFileSync(workspaceMcp, workspaceMcpBytes);
    const delivery = await beginClubhouseDelivery(folder, []);
    await writeMcpFile(folder, copilot, servers, delivery);
    const hooks = getHooksConfigPath(copilot, folder)!;
    await snapshotFile(agentId, hooks);
    await snapshotFile(agentId, workspaceMcp);
    await copilot.writeHooksConfig(folder, hookUrl);
    await injectClubhouseMcp(folder, agentId, 9999, copilot.conventions);
    await restoreForAgent(agentId);

    expect(JSON.parse(fs.readFileSync(hooks, 'utf8'))).toEqual({ version: 1, hooks: {} });
    const skills = `${skillsFolderOf(copilot.conventions)}/${MANAGED_SKILLS_MANIFEST}`;
    fs.mkdirSync(path.dirname(path.join(folder, skills)), { recursive: true });
    fs.writeFileSync(path.join(folder, skills), JSON.stringify({ skills: [] }, null, 2));
    const other = 'nested/.mcp.json';
    fs.mkdirSync(path.join(folder, 'nested'));
    fs.writeFileSync(path.join(folder, other), managedContent);
    expect(fs.readFileSync(workspaceMcp, 'utf8')).toBe(workspaceMcpBytes);
    await expectPreserved(rel);
    await expectPreserved('.github/hooks/hooks.json');
    await expectPreserved(skills);
    await expectPreserved(other);
  });

  it('preserves formatting edits even when the configuration still compares canonically', async () => {
    await deliverMcp();
    fs.appendFileSync(mcp, '\n');
    await expectPreserved(mcpRel);
    // A new start must not turn that pre-existing file into a disposable delivery.
    await deliverMcp();
    expect((await readDeliveredFiles(folder)).get(mcpRel)?.wholeFile).toBeUndefined();
    await expectPreserved(mcpRel);
  });

  it('keeps matching bytes in an existing file or a file with a legacy canonical receipt', async () => {
    const legacy = canonical({ mcpServers: servers });
    fs.writeFileSync(mcp, legacy);
    await expectPreserved(mcpRel);
    const witness = (await witnessWorktree(folder))!;
    await saveDeliveredFiles(witness, [[mcpRel, sha256(legacy)]]);
    await expectPreserved(mcpRel);
    await deliverMcp();
    await expectPreserved(mcpRel);
    const receipt = JSON.parse(fs.readFileSync(witness.file, 'utf8'));
    fs.writeFileSync(witness.file, JSON.stringify({ ...receipt, version: 0 }));
    expect((await reviewPlainAgentFolder(folder)).complete).toBe(false);
    await expectPreserved(mcpRel);
  });

  it('does not infer ownership of hook settings from the commands they contain', async () => {
    await claude.writeHooksConfig(folder, hookUrl);
    await expectPreserved('.claude/settings.local.json');
  });

  it.skipIf(process.platform === 'win32')('preserves a non-executable mode edit to otherwise exact bytes', async () => {
    await deliverMcp();
    const review = await reviewPlainAgentFolder(folder);
    const mode = fs.statSync(mcp).mode & 0o777;
    fs.chmodSync(mcp, mode ^ 0o200);
    const trash = vi.fn();
    await expect(removeReviewedPlainAgentFolder(folder, review, () => {}, trash)).rejects.toThrow('changed');
    expect(trash).not.toHaveBeenCalled();
    await expectPreserved(mcpRel);
    fs.chmodSync(mcp, mode);
  });

  it.skipIf(process.platform === 'win32').each(['symlink', 'hardlink'])('preserves a matching %s', async link => {
    await deliverMcp();
    const outside = path.join(scratch, 'outside');
    fs.renameSync(mcp, outside);
    if (link === 'symlink') fs.symlinkSync(outside, mcp);
    else fs.linkSync(outside, mcp);
    await expectPreserved(mcpRel, link === 'symlink' ? 'unsafe' : 'file');
    expect(fs.readFileSync(outside, 'utf8')).toBe(managedContent);
  });

  it('does not transfer the receipt to a replacement folder at the same path', async () => {
    await deliverMcp();
    fs.renameSync(folder, path.join(scratch, 'retired'));
    fs.mkdirSync(folder);
    fs.writeFileSync(mcp, managedContent);
    expect(await readDeliveredFiles(folder)).toEqual(new Map());
    await expectPreserved(mcpRel);
  });

  it('clears proof before a retry and requires a newly justifiable delivery after a failed receipt write', async () => {
    await deliverMcp();
    await deliverMcp();
    expect(plainFolderReviewMessage(await reviewPlainAgentFolder(folder))).toBeUndefined();
    const delivery = await beginClubhouseDelivery(folder, [mcpRel]);
    expect((await readDeliveredFiles(folder)).get(mcpRel)).toMatchObject({ sha256: null });
    await expectPreserved(mcpRel);
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error('fixture write failed'), { code: 'ENOSPC' }));
    await writeMcpFile(folder, claude, servers, delivery);
    expect((await readDeliveredFiles(folder)).get(mcpRel)).toMatchObject({ sha256: null });
    await deliverMcp();
    await expectPreserved(mcpRel);
    fs.renameSync(mcp, path.join(scratch, 'unverified-config'));
    await deliverMcp();
    expect(plainFolderReviewMessage(await reviewPlainAgentFolder(folder))).toBeUndefined();
  });

  it('does not let an earlier writer publish proof while a later delivery is pending', async () => {
    const earlier = await beginClubhouseDelivery(folder, [mcpRel]);
    await beginClubhouseDelivery(folder, [mcpRel]);
    await writeMcpFile(folder, claude, servers, earlier);
    expect((await readDeliveredFiles(folder)).get(mcpRel)).toMatchObject({ sha256: null });
    await expectPreserved(mcpRel);
  });

  it('requires the bytes observed at record time to match the whole-file write', async () => {
    const delivery = await beginClubhouseDelivery(folder, [mcpRel]);
    await delivery.verify();
    fs.writeFileSync(mcp, `${managedContent}\n`);
    await delivery.record(mcpRel, managedContent);
    expect((await readDeliveredFiles(folder)).get(mcpRel)?.wholeFile).toBeUndefined();
    await expectPreserved(mcpRel);
  });
});
