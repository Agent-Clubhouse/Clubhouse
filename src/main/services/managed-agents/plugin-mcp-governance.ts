/** Host-only, boot-scoped bundled MCP ledger. No record is serialized into a setup or catalog. */
import { randomUUID } from 'node:crypto';
import type { InstallationOwner } from '../../../shared/mcp-installation';
import type { McpAssetPayload } from '../../../shared/asset-catalog-types';
import type { ManagedPluginMcpGovernanceStatus } from '../../../shared/managed-agents-types';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { INSTALLATION_ROUTES, sameOwner } from '../mcp-installations/policy';

export const PLUGIN_MCP_ROUTE_CONTRACT_VERSION = 1;

/** Supplied exclusively by the host reader; binding versions never contain secret values. */
export interface PluginMcpGovernanceInput {
  owner: InstallationOwner;
  agentId: string;
  session: string;
  provider: string;
  runtime: string;
  driver: string | null;
  authorizationDigest: string;
  pluginId: string;
  pluginRevision: number;
  pluginSha256: string;
  constituentKey: string;
  childId: string;
  childRevision: number;
  childSha256: string;
  definition: McpAssetPayload;
  bindingVersions: Readonly<Record<string, string>>;
  enabled: boolean;
  excluded: boolean;
  /** Includes the host grant, registry, policy, owner and immutable revision witnesses. */
  current(): void;
}

/** Full execution values are hashed only on the host. Public results contain no launch/settings values. */
export function pluginMcpExecutionDigest(input: PluginMcpGovernanceInput): string {
  return canonicalHash({
    domain: 'clubhouse.bundled-mcp-governance', version: 1,
    owner: input.owner, agentId: input.agentId, session: input.session,
    provider: input.provider, runtime: input.runtime, driver: input.driver, authorizationDigest: input.authorizationDigest,
    plugin: { id: input.pluginId, revision: input.pluginRevision, sha256: input.pluginSha256 },
    child: { key: input.constituentKey, id: input.childId, revision: input.childRevision, sha256: input.childSha256 },
    execution: {
      serverKey: input.definition.serverKey, transport: input.definition.transport,
      command: input.definition.command ?? null, args: input.definition.args ?? [], url: input.definition.url ?? null,
      envKeys: Object.keys(input.definition.env ?? {}).sort(),
      envContentDigest: canonicalHash(input.definition.env ?? {}),
      forwardedKeys: [...new Set(input.definition.envVars ?? [])].sort(), auth: input.definition.auth ?? null,
      bindingVersions: input.bindingVersions,
    },
    enabled: input.enabled, excluded: input.excluded,
    routeContractVersion: PLUGIN_MCP_ROUTE_CONTRACT_VERSION, routes: INSTALLATION_ROUTES,
  });
}

type Row = {
  id: string; owner: InstallationOwner; session: string; digest: string;
  pluginId: string; constituentKey: string; state: ManagedPluginMcpGovernanceStatus['state'];
  review: ManagedPluginMcpGovernanceStatus['review']; enabled: boolean; excluded: boolean; current: (() => void) | null;
};

/** There is deliberately no approval import, token consumption, Allow shortcut, or route switch. */
export class PluginMcpGovernance {
  private readonly rows = new Map<string, Row>();

  private key(input: PluginMcpGovernanceInput): string {
    return canonicalHash([input.owner, input.session, input.pluginId, input.constituentKey]);
  }

  private live(row: Row): boolean {
    try { if (!row.current) return false; row.current(); return true; }
    catch { // telemetry-exempt: private witness failures become metadata-only re-review status
      row.state = 'review_required'; row.review = 'stale'; row.current = null; return false;
    }
  }

  private check(input: PluginMcpGovernanceInput): void {
    try { input.current(); }
    catch { // telemetry-exempt: native witness diagnostics never reach public status or logs
      this.retire(input.owner, input.session);
      throw new Error('Bundled MCP governance evidence is unavailable.');
    }
  }

  private reconcile(input: PluginMcpGovernanceInput): Row | undefined {
    this.check(input);
    const row = this.rows.get(this.key(input));
    if (row && row.state !== 'retired' && (!this.live(row) || row.digest !== pluginMcpExecutionDigest(input))) {
      row.state = 'review_required'; row.review = 'stale'; row.current = null;
    }
    if (row && ((row.enabled && !input.enabled) || (!row.excluded && input.excluded))) {
      row.state = 'retired'; row.review = 'revoked'; row.current = null;
    }
    return row;
  }

  status(input: PluginMcpGovernanceInput): ManagedPluginMcpGovernanceStatus {
    const row = this.reconcile(input);
    return Object.freeze({
      pluginId: input.pluginId, constituentKey: input.constituentKey,
      digest: pluginMcpExecutionDigest(input), proposalDigest: row?.digest ?? null, recordId: row?.id ?? null,
      state: row?.state ?? 'unapproved', review: row?.review ?? 'not_requested',
      enabled: input.enabled, excluded: input.excluded,
      route: 'installation_route_disabled', verification: 'unavailable', admission: 'blocked', consent: 'needs_you',
      routeContractVersion: PLUGIN_MCP_ROUTE_CONTRACT_VERSION,
    });
  }

  propose(input: PluginMcpGovernanceInput): ManagedPluginMcpGovernanceStatus {
    this.reconcile(input);
    if (this.rows.size >= 64 && !this.rows.has(this.key(input))) {
      for (const [key, row] of this.rows) if (row.state === 'retired' || row.state === 'review_required' || !this.live(row)) this.rows.delete(key);
      if (this.rows.size >= 64) throw new Error('Bundled MCP review capacity is unavailable.');
    }
    this.check(input);
    // The ledger retains only pins and synchronous witnesses, never definitions or binding values.
    this.rows.set(this.key(input), {
      id: randomUUID(), owner: Object.freeze({ ...input.owner }), session: input.session,
      digest: pluginMcpExecutionDigest(input), pluginId: input.pluginId, constituentKey: input.constituentKey,
      state: 'proposed', review: 'not_requested', enabled: input.enabled, excluded: input.excluded, current: input.current,
    });
    return this.status(input);
  }

  review(input: PluginMcpGovernanceInput, recordId: string, digest: string): ManagedPluginMcpGovernanceStatus {
    const row = this.reconcile(input);
    if (!row || row.id !== recordId || row.digest !== digest || row.digest !== pluginMcpExecutionDigest(input)
      || row.state === 'retired' || row.state === 'review_required' || !this.live(row)) {
      throw new Error('Bundled MCP review changed. Propose again.');
    }
    // An unavailable route cannot issue a Needs you approval, installation verification or admission.
    row.review = 'route_unavailable';
    return this.status(input);
  }

  revoke(input: PluginMcpGovernanceInput, recordId: string): ManagedPluginMcpGovernanceStatus {
    const row = this.reconcile(input);
    if (!row || row.id !== recordId) throw new Error('Bundled MCP review changed. Read status again.');
    row.state = 'retired'; row.review = 'revoked'; row.current = null;
    return this.status(input);
  }

  /** Removal, unselection, provider/session changes and revocation fence every prior record. */
  retire(owner: InstallationOwner, session?: string): void {
    for (const row of this.rows.values()) {
      if (sameOwner(row.owner, owner) && (session === undefined || row.session === session)) {
        row.state = 'retired'; row.review = 'revoked'; row.current = null;
      }
    }
  }

  retirePlugin(pluginId: string): void {
    for (const row of this.rows.values()) if (row.pluginId === pluginId) { row.state = 'retired'; row.review = 'revoked'; row.current = null; }
  }

  invalidate(pluginId?: string): void {
    for (const row of this.rows.values()) if (row.state !== 'retired' && (pluginId === undefined || row.pluginId === pluginId)) { row.state = 'review_required'; row.review = 'stale'; row.current = null; }
  }

  /** Every production route remains disabled, regardless of caller grants, tokens, or review state. */
  verify(input: PluginMcpGovernanceInput): never { this.reconcile(input); throw new Error('installation_route_disabled'); }
  admit(input: PluginMcpGovernanceInput): never { this.reconcile(input); throw new Error('installation_route_disabled'); }
}
