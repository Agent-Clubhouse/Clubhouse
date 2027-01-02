/** Provider-local MCP definition only: no global catalog, managed delivery, probe or activation. */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { parseMcpJson } from '../../shared/mcp-config';
import { planCodexMcpEdits, validateCodexMcpReplacement } from '../../shared/codex-mcp-edit';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { AGENT_PROVIDER_MCP, AGENT_PROVIDER_MCP_LIMITS, MISSING_PROVIDER_MCP_JSON } from '../../shared/remote-agent-provider-mcp';
import { captureAgentProviderMcpTarget } from './agent-provider-mcp-target';
import { getMcpShadowWarning } from './agent-settings-service';
import { withAgentTransition } from './agent-transition';
import { appLog } from './log-service';
import { fillBufferSync } from '../util/fill-buffer';

const fail = (reason = 'unavailable'): never => { throw new Error(`agent_provider_mcp_${reason}`); };
const identity = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.mode}`;
const version = (s: fs.BigIntStats) => `${identity(s)}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const absent = (file: string) => { try { fs.lstatSync(file); return false; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; } };
const stat = (file: string): fs.BigIntStats | undefined => absent(file) ? undefined : fs.lstatSync(file, { bigint: true });

/** Original absence stays a witness; only directories this invocation exclusively created may be adopted. */
function capturePath(root: string, relative: string) {
  const parts = relative.split(/[\\/]/);
  if (path.isAbsolute(relative) || parts.length > 32 || parts.some(p => !p || p === '.' || p === '..' || p.includes(':'))) return fail();
  const anchor = fs.realpathSync(root), parents = new Map<string, string>(), missing: string[] = [];
  let member = anchor;
  for (const part of ['', ...parts.slice(0, -1)]) {
    if (part) member = path.join(member, part);
    const value = stat(member);
    if (!value) { missing.push(member); continue; }
    if (missing.length) return fail('changed');
    if (value.isSymbolicLink()) return fail('linked_file');
    if (!value.isDirectory()) return fail('unsafe_file');
    parents.set(member, identity(value));
  }
  const file = path.join(anchor, ...parts), original = missing.length ? undefined : stat(file);
  if (original && (original.isSymbolicLink() || original.nlink !== 1n)) return fail('linked_file');
  if (original && !original.isFile()) return fail('unsafe_file');
  const directories = (owned: Map<string, string> = new Map()) => {
    if (fs.realpathSync(root) !== anchor) return fail('changed');
    for (const [name, expected] of [...parents, ...owned]) {
      const value = fs.lstatSync(name, { bigint: true });
      if (!value.isDirectory() || value.isSymbolicLink() || identity(value) !== expected) return fail('changed');
    }
    for (const name of missing) if (!owned.has(name) && !absent(name)) return fail('changed');
  };
  const current = (owned?: Map<string, string>) => {
    directories(owned);
    if (original) { const value = fs.lstatSync(file, { bigint: true }); if (value.isSymbolicLink() || version(value) !== version(original)) return fail('changed'); }
    else if (!absent(file)) return fail('changed');
  };
  const parentPaths = [...parents.keys()];
  return { anchor, file, parents, missing, original, directories, current, signature: JSON.stringify([anchor, [...parents], missing, original && version(original)]), temporaryParent: parentPaths[parentPaths.length - 1] };
}

/** Contains only bounded disposition metadata, never native errors or MCP values. */
export class ProviderMcpWriteError extends Error {
  cleanupFailed = false;
  constructor(readonly code: string, readonly directoriesCreated: boolean | null, readonly fileWritten: false | null) { super(code); }
}
export interface ProviderMcpFileDeps { capture: typeof captureAgentProviderMcpTarget; transition: typeof withAgentTransition; warning: typeof getMcpShadowWarning }
const defaults: ProviderMcpFileDeps = { capture: captureAgentProviderMcpTarget, transition: withAgentTransition, warning: getMcpShadowWarning };

async function readPrimary(proof: ReturnType<typeof capturePath>, current: () => void): Promise<string> {
  if (!proof.original) return MISSING_PROVIDER_MCP_JSON;
  // An encoded message cannot be smaller than its UTF8 content. This is not a separate text cap.
  if (proof.original.size > BigInt(AGENT_PROVIDER_MCP_LIMITS.encodedBytes)) return fail('too_large');
  const handle = await fsp.open(proof.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    current(); const opened = await handle.stat({ bigint: true });
    if (version(opened) !== version(proof.original)) return fail('changed');
    const bytes = Buffer.alloc(AGENT_PROVIDER_MCP_LIMITS.encodedBytes + 1); let size = 0;
    while (size < bytes.length) { const next = await handle.read(bytes, size, bytes.length - size, size); current(); if (!next.bytesRead) break; size += next.bytesRead; }
    if (size > AGENT_PROVIDER_MCP_LIMITS.encodedBytes) return fail('too_large');
    let text: string; try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size)); } catch { /* telemetry-exempt: invalid UTF-8 is user content; surfaced as a typed invalid_utf8 refusal (fail throws) */ return fail('invalid_utf8'); }
    if (!AGENT_PROVIDER_MCP.isText(text)) return fail('too_large'); return text;
  } finally { await handle.close(); }
}

export async function captureAgentProviderMcpFile(projectPath: string, agentId: string, authorized: () => void, deps: ProviderMcpFileDeps = defaults) {
  authorized(); const native = await deps.capture(projectPath, agentId);
  try {
    const proof = capturePath(native.root, native.provider.conventions.mcpConfigFile);
    const shadow = native.provider.conventions.mcpConfigFile === '.github/mcp.json' ? capturePath(native.root, '.mcp.json') : undefined;
    const check = (target: () => void, owned?: Map<string, string>, afterWrite = false) => {
      authorized(); target(); if (afterWrite) proof.directories(owned); else proof.current(owned); shadow?.current();
    };
    const current = () => check(native.current), publicationCurrent = () => check(native.publicationCurrent);
    current();
    const codex = providerDescriptor(native.provider.id)?.providerLocalMcpFile?.format === 'toml';
    if (codex && !proof.original) return fail('missing_file');
    const content = await readPrimary(proof, current); current();
    if (codex) { try { planCodexMcpEdits(content); } catch { /* telemetry-exempt: malformed TOML is user content; surfaced as a typed invalid_toml refusal (fail throws) */ return fail('invalid_toml'); } }
    const warning = await deps.warning(native.root, native.provider.conventions); current();
    const revision = createHash('sha256').update(JSON.stringify([native.project, native.agent, native.provider.id, native.provider.conventions, proof.signature, shadow?.signature, content])).digest('hex');
    return { projectId: native.project.id, provider: native.provider.id, relative: native.provider.conventions.mcpConfigFile, scope: native.scope,
      missing: !proof.original, warning, content, revision, editable: !native.running(), current, publicationCurrent, close: native.close,
      async replace(next: string, beforeEffect: () => void): Promise<{ saved: true; created: boolean; cleanupFailed: boolean }> {
        if (!AGENT_PROVIDER_MCP.isText(next)) return fail('too_large');
        if (codex) { try { validateCodexMcpReplacement(content, next); } catch { /* telemetry-exempt: malformed TOML is user input; surfaced as a typed invalid_toml refusal (fail throws) */ return fail('invalid_toml'); } }
        else { try { parseMcpJson(next); } catch { /* telemetry-exempt: malformed JSON is user input; surfaced as a typed invalid_json refusal (fail throws) */ return fail('invalid_json'); } }
        return deps.transition(agentId, async () => {
          const owned = new Map<string, string>();
          let temporary: string | undefined, temporaryIdentity: string | undefined, directoryOutcome: boolean | null = false, fileOutcome: false | null = false;
          let temporaryCreated = false;
          let result: { saved: true; created: boolean; cleanupFailed: boolean } | undefined, failure: ProviderMcpWriteError | undefined;
          const editable = (afterWrite = false) => { check(native.current, owned, afterWrite); if (native.running()) return fail('agent_running'); };
          try {
            editable();
            temporary = path.join(proof.temporaryParent, `.clubhouse-mcp-${randomUUID()}.tmp`);
            const output = await fsp.open(temporary, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
            temporaryCreated = true;
            try {
              temporaryIdentity = identity(await output.stat({ bigint: true })); editable();
              await output.writeFile(next, 'utf8'); await output.sync();
              if (proof.original) await output.chmod(Number(proof.original.mode) & 0o777);
              temporaryIdentity = identity(await output.stat({ bigint: true }));
              editable();
            } finally { await output.close(); }
            const staged = fs.lstatSync(temporary, { bigint: true });
            if (!staged.isFile() || staged.isSymbolicLink() || staged.nlink !== 1n || identity(staged) !== temporaryIdentity) return fail('changed');
            const expected = Buffer.from(next, 'utf8'), descriptor = fs.openSync(temporary, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            try {
              const value = fs.fstatSync(descriptor, { bigint: true }), bytes = Buffer.alloc(expected.length + 1);
              if (version(value) !== version(staged) || value.size !== BigInt(expected.length)) return fail('changed');
              const size = fillBufferSync(descriptor, bytes);
              if (size !== expected.length || !bytes.subarray(0, size).equals(expected)) return fail('changed');
            } finally { fs.closeSync(descriptor); }
            for (const directory of proof.missing) {
              editable(); beforeEffect(); editable();
              try { fs.mkdirSync(directory, { mode: 0o700 }); }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') directoryOutcome = null; throw error; }
              directoryOutcome = true;
              const value = fs.lstatSync(directory, { bigint: true });
              if (!value.isDirectory() || value.isSymbolicLink()) return fail('changed');
              owned.set(directory, identity(value)); editable();
            }
            editable(); beforeEffect(); editable();
            if (version(fs.lstatSync(temporary, { bigint: true })) !== version(staged)) return fail('changed');
            if (proof.original) {
              const fd = fs.openSync(proof.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
              try {
                const value = fs.fstatSync(fd, { bigint: true }), bytes = Buffer.alloc(AGENT_PROVIDER_MCP_LIMITS.encodedBytes + 1);
                if (!value.isFile() || value.nlink !== 1n || version(value) !== version(proof.original)) return fail('changed');
                const size = fillBufferSync(fd, bytes);
                if (createHash('sha256').update(bytes.subarray(0, size)).digest('hex') !== createHash('sha256').update(content, 'utf8').digest('hex')) return fail('changed');
                if (version(fs.fstatSync(fd, { bigint: true })) !== version(proof.original)) return fail('changed');
              } finally { fs.closeSync(fd); }
              editable();
            }
            fileOutcome = null;
            try { if (proof.original) fs.renameSync(temporary, proof.file); else fs.linkSync(temporary, proof.file); }
            catch (error) { if (!proof.original && (error as NodeJS.ErrnoException).code === 'EEXIST') fileOutcome = false; throw error; }
            editable(true);
            const applied = fs.lstatSync(proof.file, { bigint: true });
            if (!applied.isFile() || applied.isSymbolicLink() || identity(applied) !== temporaryIdentity || applied.size !== BigInt(expected.length)) return fail('outcome_unknown');
            const fd = fs.openSync(proof.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            try {
              const bytes = Buffer.alloc(expected.length + 1);
              if (identity(fs.fstatSync(fd, { bigint: true })) !== temporaryIdentity) return fail('outcome_unknown');
              const size = fillBufferSync(fd, bytes);
              if (size !== expected.length || !bytes.subarray(0, size).equals(expected)) return fail('outcome_unknown');
            } finally { fs.closeSync(fd); }
            result = { saved: true, created: !proof.original, cleanupFailed: false };
          } catch (error) {
            // telemetry-exempt: converted to a typed ProviderMcpWriteError outcome that is thrown after cleanup
            const code = fileOutcome === null || directoryOutcome === null ? 'outcome_unknown' : directoryOutcome ? 'directory_created_file_unwritten'
              : error instanceof Error && /^agent_provider_mcp_[a-z_]+$/.test(error.message) ? error.message.slice('agent_provider_mcp_'.length) : 'not_applied';
            appLog('core:mcp', 'warn', 'Failed to write provider MCP file', { meta: { code } });
            failure = new ProviderMcpWriteError(`agent_provider_mcp_${code}`, directoryOutcome, fileOutcome);
          } finally {
            if (temporary && temporaryIdentity) {
              try {
                proof.directories(owned);
                const value = stat(temporary);
                if (value) {
                  if (!value.isFile() || value.isSymbolicLink() || identity(value) !== temporaryIdentity) { if (result) result.cleanupFailed = true; if (failure) failure.cleanupFailed = true; }
                  else fs.unlinkSync(temporary);
                }
              } catch {
                // telemetry-exempt: private cleanup is withheld on changed ancestors; no raw MCP values/paths
                appLog('core:mcp', 'warn', 'Withheld provider MCP temporary file cleanup');
                if (result) result.cleanupFailed = true;
                if (failure) failure.cleanupFailed = true;
              }
            } else if (temporaryCreated) {
              // The created temporary could not be identified safely; do not unlink by name.
              if (result) result.cleanupFailed = true; if (failure) failure.cleanupFailed = true;
            }
          }
          if (failure) throw failure; return result!;
        });
      } };
  } catch (error) { await native.close(); throw error; }
}
