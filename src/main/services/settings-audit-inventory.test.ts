import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * Pins what the settings audit covers (#2671), so a new settings file or writer
 * is a decision and not something that quietly goes unrecorded.
 */

const MAIN = path.join(__dirname, '..');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__fixtures__' ? [] : sources(full);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full] : [];
  });
}

/** A store or replica disk call's text, through its closing parenthesis. */
function wholeCall(text: string, start: number): string {
  let depth = 0;
  for (let i = text.indexOf('(', start); i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

/** Not a person's choices: where the app keeps its own place. */
const NOT_SETTINGS = new Set([
  // Delivery receipts for notices are operational state, not personal settings.
  'one-time-notices.json',
  // Actions (#2918): the actions themselves and their run history, kept and shown by Actions.
  'actions.json',
  'action-history.json',
  // Handoff lifecycle records and append-only history are operational state, not a person's settings.
  'handoffs.json',
  'handoff-commands.json',
  'handoff-preparations.json',
  // Local receipt times for finished handoffs determine how long their history is retained.
  'handoff-receipts.json',
  // The parameterized Annex store holds operational outbox/inbox, receipt and status records.
  path.join('services', 'annex-delivery-store.ts'),
  // Federated requests and outcomes are operational delivery history.
  path.join('services', 'dispatcher-federation-requests.ts'),
  // Local delegation provenance is expiring delivery history, never a person's choices.
  path.join('services', 'dispatcher-federation-local-work.ts'),
  'annex-ports.json',
  // Annex Network membership state (removals, confirmations), kept by Clubhouse: not settings.
  'annex-network.json',
  'finished-quick-agents.json',
  'project-state.json',
  // Pin and Mark inactive of linked copies: the shared form of project-state.json.
  'network-linked-project-state.json',
  // Auto's last fair-tie choice is internal scheduling history, not a person's setting.
  'helper-auto-rotation.json',
  'helper-model-catalogs.json',
  // Import previews and per-operation progress/recovery receipts are lifecycle history, not user settings.
  'project-imports.json',
  // How far the welcome tour got (#2814): the tour's own place, never a setting.
  'welcome-tour.json',
  // Project groups an older build saved, still honored: nothing writes them now.
  'handoff-project-links.json',
  // Recent plan-limit readings for the Usage page's projection (#4788): measurements, not choices.
  'usage-quota-history.json',
  // Scribe inactivity alert rules and pending waits (#4753): registered by Scribes at runtime, not a person's choices.
  path.join('services', 'scribe', 'inactivity-alerts.ts'),
  // Experimental voice: today's voice minutes, for the displayed estimate. Measurements, not choices.
  'voice-usage.json',
  // Experimental voice: that the person read the disclosure, and for which version. A record of consent, like
  // the welcome tour's place, not a setting. disclosure.ts also names createSettingsStore in its cached store's type.
  'voice-disclosure.json',
  path.join('services', 'voice', 'disclosure.ts'),
]);

/** Per-project policy stores audit their person-facing writer, without exposing the policy map. */
const MANUALLY_AUDITED = new Map([
  [path.join('services', 'html-preview-permissions.ts'), "auditChanged('app', 'html_preview')"],
  ['network-project-links.json', "auditChanged('app', 'annex.project_links')"],
  ['handoff-transfer-settings.json', "auditChanged('project', 'handoff.transfer_bounds', projectId)"],
  ['handoff-secret-settings.json', "auditChanged('project', 'handoff.not_secret_paths', projectId)"],
]);

describe('settings audit inventory', () => {
  it('every settings store either reports to the audit or is named here as not settings', () => {
    const missing: string[] = [];
    for (const file of sources(MAIN)) {
      // Parameterized wrappers: their concrete callers declare the filenames to audit.
      if (file.endsWith('settings-store.ts') || file.endsWith('replica-store.ts')) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(/(?:createSettingsStore|createReplicaDisk|createGuardedDisk)</g)) {
        const call = wholeCall(text, match.index);
        if (call.includes('audit:')) continue;
        const name = /'([^']+\.json)'/.exec(call)?.[1] ?? path.relative(MAIN, file);
        const writer = MANUALLY_AUDITED.get(name);
        if (writer) { expect(text).toContain(writer); continue; }
        if (!NOT_SETTINGS.has(name)) missing.push(name);
      }
    }
    expect(missing).toEqual([]);
  });

  it('the writers a person reaches are hooked', () => {
    const read = (rel: string) => fs.readFileSync(path.join(MAIN, rel), 'utf8');
    expect(read('services/agent-config.ts')).toContain("auditChanges('agent', 'agent', agentId, auditBefore, pickAudited(agent, AGENT_AUDIT_CATALOG)");
    expect(read('services/agent-config.ts')).toContain('AGENT_IDENTITY_AUDIT_CATALOG), AGENT_IDENTITY_AUDIT_CATALOG');
    expect(read('services/project-store.ts')).toContain("auditChanges('project', 'project', id");
    expect(read('services/agent-settings-service.ts')).toContain("auditChanges('project', 'project.defaults'");
    expect(read('services/orchestration-policy.ts')).toContain('auditPolicyChange(audit, storedBefore, stored)');
    expect(read('services/helper-routing.ts')).toContain('auditPresetChanges(before, result, surface)');
    // A saved revision is committed with its audit key, and every commit is audited as an app setting.
    const catalog = read('services/asset-catalog/store.ts').replace(/\r\n/g, '\n');
    expect(catalog).toContain('commitEntry(index, updated, `assetCatalog.${entry.kind}.revision`, beforeCommit, precondition)');
    expect(catalog).toMatch(/async function commitEntry\((?:(?!\n {2}}\n)[\s\S])*\n {4}await auditCommitted\(auditKey, entry\.id\);\n/);
    expect(catalog).toMatch(/async function auditCommitted\(key: string, targetId: string\)(?:(?!\n {2}}\n)[\s\S])*await auditChanged\('app', key, targetId\);/);
    expect(read('ipc/index.ts')).toContain('enableSettingsAudit()');
  });

  it('managed agents\' setups, parts, templates and helper settings are hooked (D13)', () => {
    const read = (rel: string) => fs.readFileSync(path.join(MAIN, rel), 'utf8');
    // Every setup write, whoever makes it (the builder, a push, a fork, a helper's start, unmanage).
    expect(read('services/agent-config.ts')).toContain("auditChanges('agent', 'agent', agentId, managedBefore, managedAuditFields(agent), MANAGED_AUDIT_CATALOG)");
    expect(read('services/agent-config.ts')).toContain("{ clubhouseFeatures: 'value' }");
    // managed-agents/state.json isn't a settings store: its writers report by key.
    const service = read('services/managed-agents/service.ts');
    for (const key of ['managed.part.created', 'managed.part.updated', 'managed.part.deleted', 'managed.template.saved', 'managed.template.deleted', 'managed.template.pushed']) {
      expect(service).toContain(`auditManaged('${key}'`);
    }
    expect(service).toContain("auditManagedSetting('defaultHelperTemplate'");
    expect(service).toContain("auditManagedSetting('helperTemplateChoice'");
  });

  it('each entry point says who is asking', () => {
    const read = (rel: string) => fs.readFileSync(path.join(MAIN, rel), 'utf8');
    expect(read('ipc/validation.ts')).toContain("withSettingsSurface('ui'");
    expect(read('services/clubhouse-mcp/tool-registry.ts')).toContain("withSettingsSurface('mcp', agentId");
    // A controlling device's commands: the device's kind, `mobile` unless annex-server says it's another computer (#3205).
    expect(read('services/mobile-control.ts')).toContain("surface: SettingsAuditSurface = 'mobile'");
    expect(read('services/mobile-control.ts')).toContain('withSettingsSurface(surface, principal');
    expect(read('services/annex-server.ts')).toContain('controllerSurface(peer)');
    expect(read('services/cli-endpoint.ts')).toContain("withSettingsSurface('cli'");
    // Personas were retired (#2901): the 'persona' surface stays for the orchestration fields carried from the old persona layer.
    expect(read('services/orchestration-policy.ts')).toContain("surface: 'persona'");
  });
});
