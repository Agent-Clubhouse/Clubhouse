/**
 * Opaque labels for helper evals, so whoever reads them can't favour a model or
 * CLI by name: "Candidate A", "Agent 1", "Project 1". It hides names, not every
 * trace: an error text or a tool's habits can still give a CLI away.
 */

function candidateLabelForIndex(index: number): string {
  let n = index;
  let letters = '';
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Candidate ${letters}`;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Known provider and bare model-family tokens scrubbed from blinded prose even before explicit registration. */
const GENERIC_PROVIDER_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:claude-code|codex-cli|github-copilot|anthropic|openai|copilot|antigravity)\b/gi,
  /\b(?:claude-[a-z0-9._-]+|gpt-[0-9][a-z0-9._-]*|o[134]-[a-z0-9._-]+|gemini-[a-z0-9._-]+)\b/gi,
  /\b(?:sonnet|opus|haiku|codex|gemini|gpt|claude|o1|o3|o4)\b/gi,
];

interface ModelIdentity {
  provider?: string | null;
  model?: string | null;
  canonicalModelId?: string | null;
}

export class BlindingSession {
  private readonly keyToAlias = new Map<string, string>();
  private readonly tokenToAlias = new Map<string, string>();
  private readonly tokenOwners = new Map<string, Set<string>>();
  private readonly agentIdToAlias = new Map<string, string>();
  private readonly projectIdToAlias = new Map<string, string>();

  private registerCandidateToken(
    token: string | null | undefined,
    alias: string,
    sharedPlaceholder: string,
  ): void {
    if (!token) return;
    const lower = token.trim().toLowerCase();
    if (lower.length < 3) return;
    let owners = this.tokenOwners.get(lower);
    if (!owners) {
      owners = new Set<string>();
      this.tokenOwners.set(lower, owners);
    }
    owners.add(alias);
    if (owners.size > 1) {
      // Shared provider/model token across multiple candidates: never mislabel as Candidate A.
      this.tokenToAlias.set(lower, sharedPlaceholder);
    } else if (!this.tokenToAlias.has(lower)) {
      this.tokenToAlias.set(lower, alias);
    }
  }

  aliasFor(identity: ModelIdentity): string {
    const provider = identity.provider?.trim() || null;
    const model = identity.model?.trim() || null;
    const canonicalModelId = identity.canonicalModelId?.trim() || null;
    const key = `${provider?.toLowerCase() ?? 'unknown'}::${(canonicalModelId ?? model)?.toLowerCase() ?? 'unknown'}`;
    let alias = this.keyToAlias.get(key);
    if (!alias) {
      alias = candidateLabelForIndex(this.keyToAlias.size);
      this.keyToAlias.set(key, alias);
    }
    // The compound `provider/model` first: blindText replaces the longest match first.
    if (provider && canonicalModelId) this.registerCandidateToken(`${provider}/${canonicalModelId}`, alias, '[blinded-model]');
    if (provider && model) this.registerCandidateToken(`${provider}/${model}`, alias, '[blinded-model]');
    this.registerCandidateToken(canonicalModelId, alias, '[blinded-model]');
    this.registerCandidateToken(model, alias, '[blinded-model]');
    this.registerCandidateToken(provider, alias, '[blinded-provider]');
    return alias;
  }

  agentAliasFor(agentId: string): string {
    return this.numberedAlias(this.agentIdToAlias, agentId, 'Agent');
  }

  projectAliasFor(projectId: string): string {
    return this.numberedAlias(this.projectIdToAlias, projectId, 'Project');
  }

  private numberedAlias(aliases: Map<string, string>, id: string, kind: string): string {
    const trimmed = id.trim();
    const existing = aliases.get(trimmed);
    if (existing) return existing;
    const alias = `${kind} ${aliases.size + 1}`;
    aliases.set(trimmed, alias);
    const token = trimmed.toLowerCase();
    if (trimmed.length >= 2 && !this.tokenToAlias.has(token)) this.tokenToAlias.set(token, alias);
    return alias;
  }

  /**
   * Replace known provider, model, and agent identifiers in prose with opaque
   * labels, and scrub any residual unregistered provider/model tokens.
   */
  blindText(text: string): string {
    if (!text) return text;
    let out = text;
    if (this.tokenToAlias.size > 0) {
      const tokens = [...this.tokenToAlias.entries()].sort((a, b) => b[0].length - a[0].length);
      for (const [tokenLower, alias] of tokens) {
        const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(tokenLower)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'gi');
        out = out.replace(re, alias);
      }
    }
    for (const pattern of GENERIC_PROVIDER_PATTERNS) {
      out = out.replace(pattern, '[blinded-model]');
    }
    return out;
  }
}
