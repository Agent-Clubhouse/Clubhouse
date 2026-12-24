/** A library part's content: between the catalog's payload and what Clubhouse shows and saves. */
import type { AssetPayload, BlockAssetPayload, McpAssetPayload, SkillAssetPayload } from '../../../shared/asset-catalog-types';
import { findSkillFolderClash, skillFolderClashMessage, type ManagedPartContent, type ManagedPartKind } from '../../../shared/managed-agents-types';
import { ManagedError } from './managed-errors';

/**
 * A part's content as Clubhouse uses it. `droppedEnvValues` names the MCP
 * env entries that were stored with literal values: those values are no
 * longer used, so the person must set them in their environment (D46).
 */
export function payloadToContent(kind: ManagedPartKind, payload: AssetPayload): { content: ManagedPartContent; droppedEnvValues: string[] } {
  if (kind === 'block') return { content: { kind, content: (payload as BlockAssetPayload).content }, droppedEnvValues: [] };
  if (kind === 'skill') {
    const p = payload as SkillAssetPayload;
    return { content: { kind, skillName: p.skillName, files: p.files.map((f) => ({ ...f })) }, droppedEnvValues: [] };
  }
  const p = payload as McpAssetPayload;
  // Env values never leave the catalog (D46): a part saved with literal values
  // reads, forks and delivers as their names, taken from the signed-in environment.
  const droppedEnvValues = Object.keys(p.env ?? {});
  const envVars = [...new Set([...(p.envVars ?? []), ...droppedEnvValues])];
  return {
    content: {
      kind,
      serverKey: p.serverKey,
      transport: p.transport,
      ...(p.command !== undefined && { command: p.command }),
      ...(p.args && { args: [...p.args] }),
      ...(p.url !== undefined && { url: p.url }),
      ...((p.envVars || envVars.length > 0) && { envVars }),
    },
    droppedEnvValues,
  };
}

/** Managed MCP parts keep env names only. Values come from the person's signed-in environment. */
export function refuseEnvValues(content: ManagedPartContent | undefined): void {
  if (content?.kind !== 'mcp' || !content.env) return;
  const names = Object.keys(content.env);
  if (names.length === 0) return;
  throw new ManagedError('invalid', `MCP servers keep variable names only, never values. List ${names.join(', ')} under Environment (envVars) and set the values in your environment.`);
}

export function contentToPayload(content: ManagedPartContent): AssetPayload {
  if (content.kind === 'block') return { content: content.content };
  if (content.kind === 'skill') return { skillName: content.skillName, files: content.files.map((f) => ({ ...f })) };
  return {
    serverKey: content.serverKey,
    transport: content.transport,
    ...(content.command !== undefined && { command: content.command }),
    ...(content.args && { args: content.args }),
    ...(content.url !== undefined && { url: content.url }),
    ...(content.envVars && content.envVars.length > 0 && { envVars: content.envVars }),
    ...(content.env && Object.keys(content.env).length > 0 && { env: content.env }),
  } as McpAssetPayload;
}

export function previewOf(content: ManagedPartContent): string {
  if (content.kind === 'block') return content.content.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (content.kind === 'skill') return `${content.files.length} file${content.files.length === 1 ? '' : 's'}: ${content.files.map((f) => f.path).slice(0, 4).join(', ')}`;
  return content.transport === 'stdio' ? [content.command, ...(content.args ?? [])].filter(Boolean).join(' ') : content.url ?? '';
}

/** `wanted`, or with a number after it when that name is taken. `taken` holds lowercase names. */
export function freeName(wanted: string, taken: ReadonlySet<string>): string {
  if (!taken.has(wanted.toLowerCase())) return wanted;
  for (let n = 2; n < 1000; n++) if (!taken.has(`${wanted} ${n}`.toLowerCase())) return `${wanted} ${n}`;
  return `${wanted} ${Date.now()}`;
}

export function refuseSkillFolderClash(skills: Array<{ name: string; skillName: string }>): void {
  const clash = findSkillFolderClash(skills);
  if (clash) throw new ManagedError('invalid', skillFolderClashMessage(clash.a, clash.b, clash.folder));
}
