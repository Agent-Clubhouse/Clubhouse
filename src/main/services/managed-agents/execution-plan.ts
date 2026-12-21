/** The only canonical execution-plan encoder. Host secret stores never enter this model. */
import { createHash } from 'node:crypto';
import type { HookAssetPayload, SkillFile } from '../../../shared/asset-catalog-types';
import type { ManagedHookFinalPlan, ManagedHookReviewFile } from '../../../shared/managed-hook-types';
import type { ExecutionPlanDigest } from '../../../shared/managed-agents-types';
import { digestExecutionPlan } from '../asset-catalog/canonical-hash';

export type ExecutionFence = (() => void) & { executionGeneration?: string };
export interface ExecutionAdmissionBinding {
  host: string;
  project: string;
  incarnation: string;
  lifecycle: string;
  policy: string;
  authorization: string;
  runner: string;
  adapter: string;
  composition: string;
  callbackChannel: string;
  nativeIsolation: string;
  /** Opaque host generation; never secret-setting identifiers or version records. */
  externalBindingsGeneration: string;
  cwd: string;
  env: string;
  data: string;
  resources: string;
}
export function confinedMember(member: string): string {
  if (!member || member.length > 1024 || member !== member.normalize('NFC') || /[\\:~]/.test(member)
    || member.startsWith('/') || member.split('/').some(part => !part || part === '.' || part === '..'
      || part.endsWith('.') || part.endsWith(' ') || Array.from(part).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
      || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) throw new Error('Hook inventory contains an unsafe member.');
  return member;
}
export function inventoryBytes(file: SkillFile): Buffer {
  if (file.encoding !== undefined && file.encoding !== 'base64' && file.encoding !== 'utf8') throw new Error('Hook inventory encoding is unsupported.');
  const bytes = Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8');
  if (file.encoding !== 'base64' && bytes.toString('utf8') !== file.content) throw new Error('Hook inventory UTF-8 bytes are invalid.');
  if (file.encoding === 'base64' && bytes.toString('base64') !== file.content) throw new Error('Hook inventory encoding is not canonical.');
  if (bytes.length > 5 * 1024 * 1024) throw new Error('Hook inventory exceeds the member limit.');
  return bytes;
}
export function canonicalInventory(files: readonly SkillFile[]) {
  if (files.length > 1000) throw new Error('Hook inventory exceeds the file limit.');
  const names = new Set<string>();
  let size = 0;
  return files.map(file => {
    const member = confinedMember(file.path), key = member.toLowerCase();
    if (member.split('/').length > 16 || names.has(key)) throw new Error('Hook inventory contains colliding members.');
    names.add(key);
    const bytes = inventoryBytes(file); size += bytes.length;
    if (size > 25 * 1024 * 1024) throw new Error('Hook inventory exceeds the bundle limit.');
    return { path: member, bytes: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex'),
      executable: file.executable === true, mode: file.executable ? '0500' : '0400' };
  });
}

export function hookExecutionSemantics(hook: HookAssetPayload) {
  return { event: hook.event, cadence: hook.event, sourceEvent: hook.sourceEvent, sourceContract: hook.sourceContract,
    handlerType: 'command', projectedArgv: ['--', ...(hook.args ?? [])], interpreter: hook.command ?? null, command: hook.command ?? null, args: hook.args ?? [],
    matcher: hook.matcher ?? { language: 'all', dialect: hook.sourceContract, pattern: null },
    inventory: canonicalInventory(hook.files), timeoutSeconds: hook.timeoutSeconds ?? 30, asynchronous: hook.async === true,
    sourceIO: hook.sourceContract, projectedIO: 'closed-event-tool-name-v1', outputContract: hook.outputContract ?? 'observational',
    failure: 'deny', cwd: hook.cwdPolicy ?? 'bundle-root', envNames: hook.envVars ?? [], writableBindings: [] as string[],
    resources: { stdinBytes: 65536, stdoutBytes: 65536, stderrBytes: 65536, memoryBytes: 134217728, processes: 1, witnessIntervalMs: 250 },
    unsupportedFields: hook.unsupportedFields ?? {} };
}

/** Arrays preserve semantic order; files are a path-keyed set with an explicit byte/mode identity. */
export function canonicalExecutionPlan(input: {
  target: unknown; selections: unknown; plugins: unknown; standalone: unknown;
  projection: unknown; composition: unknown; nativeIsolation: unknown;
  admissionBinding: ExecutionAdmissionBinding | null;
}): ExecutionPlanDigest {
  return Object.freeze(digestExecutionPlan({ ...input, canonicalization: 1 }));
}

/** Review identities summarize bytes without exposing instruction wildcards, MCP values or host bindings. */
export function reviewInventory(files: readonly SkillFile[]): ManagedHookReviewFile[] {
  return canonicalInventory(files).map(file => ({ path: file.path, sha256: file.sha256,
    bytes: Buffer.from(file.bytes, 'base64').length, executable: file.executable, mode: file.executable ? '0500' : '0400' }));
}
export function reviewText(content: string): { bytes: number; sha256: string } {
  return { bytes: Buffer.byteLength(content, 'utf8'), sha256: createHash('sha256').update(content, 'utf8').digest('hex') };
}
/** Explicit allowlist construction only; no canonical material or admission binding is spread into the DTO. */
export function finalPlanReviewSnapshot(input: Omit<ManagedHookFinalPlan, 'version' | 'digestContext'>,
  digest: ExecutionPlanDigest): ManagedHookFinalPlan {
  const snapshot: ManagedHookFinalPlan = { version: 1, target: input.target, digestContext: { previous: null, proposed: digest },
    provenance: input.provenance, selections: input.selections, plugins: input.plugins, projection: input.projection,
    protectedComposition: input.protectedComposition, nativeIsolation: input.nativeIsolation };
  return structuredClone(snapshot);
}
