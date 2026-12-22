/**
 * The two kinds of shared part whose content travels in checked chunks: skills and MCP servers.
 * Reading, reviewing and saving them on another computer is one implementation. This file is
 * everything that differs.
 */
import type { McpAssetPayload, SkillAssetPayload } from '../../shared/asset-catalog-types';
import { CLUBHOUSE_MCP_PART_ID, type ManagedMcpContent, type ManagedPartContent } from '../../shared/managed-agents-types';
import type { ManagedPartTarget } from '../../shared/remote-managed-parts';
import { isManagedSkillChange, isManagedSkillHeader, type ManagedSkillChange, type ManagedSkillDraft, type ManagedSkillHeader, type ManagedSkillSummary } from '../../shared/remote-managed-payloads';
import { isManagedMcpChange, isManagedMcpHeader, type ManagedMcpDraft, type ManagedMcpSummary } from '../../shared/remote-managed-mcps';
import { MCP_STAGE, SKILL_STAGE, type ManagedPayloadStage } from './annex-managed-payload-staging-routes';
import { payloadToContent } from './managed-agents/service';
import { encodeManagedMcpDraft, parseManagedMcpDraft, parseManagedMcpRevision } from './managed-mcp-payload';
import { parseManagedSkillDraft, parseManagedSkillRevision } from './managed-skill-payload';

export type PayloadDraft = ManagedSkillDraft | ManagedMcpDraft;
export type PayloadChange = ManagedSkillChange;
export type PayloadHeader = ManagedSkillHeader;
/** What a review shows about any part. Each kind adds what is in its content. */
export type PayloadSummary = Pick<ManagedSkillSummary, 'action' | 'name' | 'description' | 'payloadHash' | 'shared' | 'stageDigest'>;

export interface ManagedPayloadKind<Draft extends PayloadDraft, Summary extends PayloadSummary> extends ManagedPayloadStage {
  kind: 'skill' | 'mcp';
  /** Where an agent's setup lists parts of this kind. */
  setup: 'skills' | 'mcps';
  parseDraft(bytes: Buffer, options?: { builtin?: boolean; preserve?: boolean }): Draft;
  encodeDraft(draft: Draft): Buffer;
  /** A saved revision, exactly as it is on disk: the catalog's hash covers all of it. */
  parseRevision(bytes: Buffer, builtin: boolean): { assetId: string; revision: number; payload: unknown };
  /** The part of a saved revision that a person may see. */
  visible(payload: unknown): Draft['content'];
  toContent(content: Draft['content']): ManagedPartContent;
  /** False for a part that must stay as it is. */
  mayFork?(partId: string): boolean;
  describe(content: Draft['content']): Omit<Summary, keyof PayloadSummary>;
  isChange(value: unknown): value is PayloadChange;
  isHeader(value: unknown, target: ManagedPartTarget): value is PayloadHeader;
}

const fileBytes = (file: SkillAssetPayload['files'][number]) => file.encoding === 'base64' ? Buffer.from(file.content, 'base64').length : Buffer.byteLength(file.content);
export const SKILL_PAYLOADS: ManagedPayloadKind<ManagedSkillDraft, ManagedSkillSummary> = {
  kind: 'skill', setup: 'skills', ...SKILL_STAGE,
  parseDraft: parseManagedSkillDraft, encodeDraft: draft => Buffer.from(JSON.stringify(draft)), parseRevision: parseManagedSkillRevision,
  visible: payload => payload as SkillAssetPayload, toContent: content => ({ kind: 'skill', ...content }),
  describe: content => ({ skillName: content.skillName, files: content.files.length, bytes: content.files.reduce((total, file) => total + fileBytes(file), 0) }),
  isChange: isManagedSkillChange, isHeader: isManagedSkillHeader,
};
export const MCP_PAYLOADS: ManagedPayloadKind<ManagedMcpDraft, ManagedMcpSummary> = {
  kind: 'mcp', setup: 'mcps', ...MCP_STAGE,
  parseDraft: parseManagedMcpDraft, encodeDraft: encodeManagedMcpDraft, parseRevision: parseManagedMcpRevision,
  // Saved environment values, authentication and the upstream stay on the host.
  visible(payload) { const { kind: _kind, ...content } = payloadToContent('mcp', payload as McpAssetPayload).content as ManagedMcpContent; return content; },
  toContent: content => ({ kind: 'mcp', ...content }),
  mayFork: partId => partId !== CLUBHOUSE_MCP_PART_ID,
  describe: content => ({ serverKey: content.serverKey, transport: content.transport }),
  isChange: isManagedMcpChange, isHeader: isManagedMcpHeader,
};
