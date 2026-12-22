import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { BUILTIN_PROVIDER_IDS, CAPACITY_WIRE_ORDER, PROVIDER_DESCRIPTORS, providerDescriptor, providerIdsWhere, providerTelemetryCode } from './descriptors';
import { accessLevelsFor } from '../agent-access';
import { AUTO_CANDIDATE_PROVIDERS, BUILTIN_PRESETS, PRESET_PROVIDERS, autoPolicySkip, autoPolicySkipFor, isLastResortProvider } from '../helper-routing';
import { AUTO_RESERVE_PROVIDERS, defaultAutoBudgetPolicy } from '../helper-auto-budget';
import { CAPACITY_PROVIDERS, parseHandoffCapacity } from '../handoff-capacity';
import { ATTR } from '../telemetry/attributes';

/**
 * Each former literal list, copied from 817ef3827 before #3787, and the value
 * the descriptors now give. A difference here is a behaviour change for an
 * existing provider.
 */
describe('descriptors reproduce the former lists exactly', () => {
  it('access levels per runtime (agent-access.ts LEVELS)', () => {
    const ALL = ['plan', 'ask', 'auto_edit', 'auto', 'full_access'];
    const former: Record<string, { chat: string[]; terminal: string[] }> = {
      'claude-code': { chat: ALL, terminal: ALL },
      'codex-cli': { chat: ALL, terminal: ['ask', 'auto', 'full_access'] },
      'copilot-cli': { chat: ['plan', 'ask', 'auto_edit', 'full_access'], terminal: ['ask', 'full_access'] },
    };
    for (const [id, row] of Object.entries(former)) {
      expect(accessLevelsFor(id, 'chat')).toEqual(row.chat);
      expect(accessLevelsFor(id, 'terminal')).toEqual(row.terminal);
    }
    expect(accessLevelsFor('gemini-cli')).toEqual(['ask']);
    expect(accessLevelsFor(undefined, 'chat')).toEqual(['ask']);
  });

  it('helper routing lists and built-in presets (helper-routing.ts)', () => {
    expect(PRESET_PROVIDERS).toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']);
    expect(AUTO_CANDIDATE_PROVIDERS).toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']);
    expect(BUILTIN_PRESETS).toEqual({
      'claude-code': { easy: { model: 'haiku', effort: 'low' }, medium: { model: 'sonnet', effort: 'medium' }, hard: { model: 'opus', effort: 'high' } },
      'codex-cli': { easy: { model: 'gpt-6-luna', effort: 'low' }, medium: { model: 'gpt-6.1-terra', effort: 'medium' }, hard: { model: 'gpt-6.1-sol', effort: 'high' } },
      'copilot-cli': { easy: { model: 'claude-haiku-5.5', effort: 'low' }, medium: { model: 'claude-sonnet-5.5', effort: 'medium' }, hard: { model: 'claude-opus-5.5', effort: 'high' } },
      'antigravity-cli': { easy: { model: 'default', effort: null }, medium: { model: 'default', effort: null }, hard: { model: 'default', effort: null } },
    });
    // mobile-helper-routing.ts lastResortCandidates: ['copilot-cli'].
    expect(AUTO_CANDIDATE_PROVIDERS.filter(isLastResortProvider)).toEqual(['copilot-cli']);
  });

  it('Auto budget reserves (helper-auto-budget.ts)', () => {
    expect(AUTO_RESERVE_PROVIDERS).toEqual(['claude-code', 'codex-cli', 'antigravity-cli']);
    expect(defaultAutoBudgetPolicy()).toEqual({ version: 1, enabled: true, reserves: { 'claude-code': 10, 'codex-cli': 10, 'antigravity-cli': 10 } });
  });

  it('handoff capacity keys (handoff-capacity.ts); the legacy three keep their wire order', () => {
    expect(CAPACITY_PROVIDERS.slice(0, 3)).toEqual(['claude-code', 'copilot-cli', 'codex-cli']);
    expect([...CAPACITY_WIRE_ORDER].sort()).toEqual([...providerIdsWhere((d) => d.capacityTracked)].sort());
    const parsed = parseHandoffCapacity({
      machine: Array(32).fill('ab').join(':'), online: true, sampledAt: 1, lastSeen: null,
      agents: { running: 0, sleeping: 0, idleDurable: 0 }, load: 'low', disk: 'ample',
      providers: { 'claude-code': 'available', 'copilot-cli': 'limited', 'codex-cli': 'unknown' }, accepting_handoffs: true,
    });
    expect(JSON.stringify(parsed.online && parsed.providers)).toBe('{"claude-code":"available","copilot-cli":"limited","codex-cli":"unknown","antigravity-cli":"unknown"}');
  });

  it('display strings per surface', () => {
    const d = PROVIDER_DESCRIPTORS;
    // orchestrator-colors.ts ORCHESTRATOR_DISPLAY_NAMES
    expect([d['claude-code'].displayName, d['copilot-cli'].displayName, d['codex-cli'].displayName]).toEqual(['Claude Code', 'GitHub Copilot', 'Codex']);
    // HelperPresetsSection.tsx PROVIDER_NAMES
    expect([d['claude-code'].shortName, d['codex-cli'].shortName, d['copilot-cli'].shortName]).toEqual(['Claude Code', 'Codex', 'Copilot']);
    // chat-version-policy.ts PROVIDER_LABELS
    expect([d['claude-code'].cliLabel, d['codex-cli'].cliLabel, d['copilot-cli'].cliLabel]).toEqual(['Claude Code', 'Codex', 'Copilot CLI']);
    // OrchestratorGlyph.tsx ORCH_GLYPH
    expect([d['claude-code'].glyph, d['codex-cli'].glyph, d['copilot-cli'].glyph]).toEqual(['C', 'X', 'G']);
    // orchestrator-colors.ts ORCHESTRATOR_COLORS
    expect([d['claude-code'].badgeColor, d['copilot-cli'].badgeColor, d['codex-cli'].badgeColor]).toEqual(['orange', 'blue', 'teal']);
    // SleepingAgent.tsx cliName
    expect([d['claude-code'].command, d['codex-cli'].command, d['copilot-cli'].command]).toEqual(['claude', 'codex', 'copilot']);
    // FirstRun.tsx INSTALL_URLS
    expect([d['claude-code'].install.docsUrl, d['codex-cli'].install.docsUrl, d['copilot-cli'].install.docsUrl]).toEqual([
      'https://docs.claude.com/en/docs/claude-code/setup', 'https://github.com/openai/codex', 'https://github.com/github/copilot-cli',
    ]);
  });

  it('state folders (provider-profiles-removed.ts STATE_DIR)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => providerDescriptor(id)?.stateDir)).toEqual([
      { env: 'CLAUDE_CONFIG_DIR', fallback: '.claude' }, { env: 'CODEX_HOME', fallback: '.codex' }, { env: 'COPILOT_HOME', fallback: '.copilot' },
      // Antigravity documents no config-dir override.
      undefined,
    ]);
  });

  it('terminal usage formats (terminal-usage.ts terminalUsageFormat)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => [id, providerDescriptor(id)?.terminalUsageFormat])).toEqual([
      ['claude-code', 'claude'],
      ['codex-cli', 'codex'],
      // Copilot and Antigravity session files are not read.
      ['copilot-cli', undefined],
      ['antigravity-cli', undefined],
    ]);
  });

  it('pins reviewed provider-local MCP editing to the same files and formats', () => {
    expect(Object.fromEntries(providerIdsWhere(d => !!d.providerLocalMcpFile).map(id => [id, providerDescriptor(id)?.providerLocalMcpFile]))).toEqual({
      'claude-code': { relative: '.mcp.json', format: 'json' },
      'codex-cli': { relative: '.codex/config.toml', format: 'toml' },
      'copilot-cli': { relative: '.github/mcp.json', format: 'json' },
      'antigravity-cli': { relative: '.agents/mcp_config.json', format: 'json' },
    });
    for (const id of ['unknown-cli', '__proto__', 'constructor']) expect(providerDescriptor(id)?.providerLocalMcpFile).toBeUndefined();
  });

  it('MCP format, instructions location and hook toggle behavior (#5489)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => {
      const d = providerDescriptor(id);
      return [id, d?.providerLocalMcpFile?.format, d?.instructionsInConfigDir, d?.terminalOnlyHooks, d?.hookRepairNoticeCode];
    })).toEqual([
      ['claude-code', 'json', undefined, undefined, undefined],
      ['codex-cli', 'toml', undefined, undefined, undefined],
      ['copilot-cli', 'json', true, true, 'copilot_hooks_repair'],
      ['antigravity-cli', 'json', undefined, undefined, undefined],
    ]);
  });

  it('execution policy, hook server and chat failure behavior (#5489)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => {
      const d = providerDescriptor(id);
      return [id, d?.independentExecutionPolicy, d?.hookServerDefaultEnabled, d?.hookEnableHint, d?.explicitChatFailure];
    })).toEqual([
      ['claude-code', undefined, true, undefined, undefined],
      ['codex-cli', true, undefined, 'Approve once with /hooks in a Codex agent.', undefined],
      ['copilot-cli', undefined, undefined, undefined, undefined],
      ['antigravity-cli', undefined, undefined, undefined, true],
    ]);
  });

  it('quota pools, weekly quota, budget reserve and usage note behavior (#5489)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => {
      const d = providerDescriptor(id);
      return [id, d?.helperRouting.quotaPools, d?.helperRouting.requireKnownWeeklyQuota, d?.helperRouting.optionalBudgetReserve, d?.usageNote];
    })).toEqual([
      ['claude-code', undefined, undefined, undefined, undefined],
      ['codex-cli', undefined, undefined, undefined, undefined],
      ['copilot-cli', undefined, undefined, undefined, 'Terminal runs and plan limits are not reported by the CLI.'],
      ['antigravity-cli', true, true, true, 'ACP reports context fill rather than per-turn token counts; terminal runs are not metered.'],
    ]);
  });

  it('chat driver, access refusal and MCP tool behavior (#5489)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => {
      const d = providerDescriptor(id);
      return [id, d?.fixedChatDriver, d?.headlessRequiresFullAccess, d?.refusesUnsupportedTerminalAccess, d?.prefersCallWireTool, d?.sanitizeGeminiToolSchema, d?.mcpToolNameLimit];
    })).toEqual([
      ['claude-code', undefined, undefined, undefined, undefined, undefined, undefined],
      ['codex-cli', undefined, undefined, undefined, undefined, undefined, undefined],
      ['copilot-cli', 'copilot_sdk', undefined, undefined, undefined, undefined, undefined],
      ['antigravity-cli', undefined, true, true, true, true, 50],
    ]);
    for (const id of ['unknown-cli', '', '__proto__', 'constructor']) expect(providerDescriptor(id)).toBeUndefined();
  });

  it('model, effort and Dispatcher behavior (#5489)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => {
      const d = providerDescriptor(id);
      return [id, d?.helperRouting.allowsDefaultModelPreset, d?.helperRouting.cliAutoModelAlias, d?.acceptsModelFamilyAliases, d?.provenModelAliasMapping, d?.validatesStaticEffortValues, d?.dispatcherUnsupported];
    })).toEqual([
      ['claude-code', undefined, undefined, true, true, undefined, undefined],
      ['codex-cli', undefined, undefined, undefined, undefined, undefined, undefined],
      ['copilot-cli', undefined, 'auto', undefined, undefined, undefined, undefined],
      ['antigravity-cli', true, undefined, undefined, undefined, true, true],
    ]);
  });

  it('policy, MCP installation, terminal, session output and chat control behavior (#5489)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => {
      const d = providerDescriptor(id);
      return [id, d?.legacyAccessMapping, d?.quickToolsIgnoreAccess, d?.requiresBridgeAuthForTools, d?.terminalActivityFromScreen];
    })).toEqual([
      ['claude-code', 'standard', undefined, undefined, undefined],
      ['codex-cli', 'standard', undefined, undefined, undefined],
      ['copilot-cli', undefined, true, undefined, undefined],
      ['antigravity-cli', 'free_agent_bypass', undefined, true, true],
    ]);
    expect(BUILTIN_PROVIDER_IDS.map((id) => {
      const d = providerDescriptor(id);
      return [id, d?.sessionOutputInStateDir, d?.supportsMcpInstallations, d?.supportsContextTierRequest, d?.reportsSystemInitSkills];
    })).toEqual([
      ['claude-code', undefined, true, undefined, true],
      ['codex-cli', undefined, undefined, undefined, undefined],
      ['copilot-cli', true, undefined, true, undefined],
      ['antigravity-cli', undefined, undefined, undefined, undefined],
    ]);
  });

  it('managed delivery behavior (#5489)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => {
      const d = providerDescriptor(id);
      return [id, d?.hasManagedInstructionsByteBudget, d?.managedMcpMergeModel, d?.usesClaudeGitExcludes, d?.usesAgentsMdInstructions, d?.supportsReadOnlyManagedMcpArgs];
    })).toEqual([
      ['claude-code', undefined, undefined, true, undefined, undefined],
      ['codex-cli', undefined, undefined, undefined, true, true],
      ['copilot-cli', undefined, undefined, undefined, undefined, undefined],
      ['antigravity-cli', true, 'shared_user_file', undefined, true, undefined],
    ]);
    for (const id of ['unknown-cli', '', '__proto__', 'constructor', undefined]) expect(providerDescriptor(id)).toBeUndefined();
  });

  it('quick tools, preapproval, voice, usage scoping and skill report behavior (#5489)', () => {
    expect(BUILTIN_PROVIDER_IDS.map((id) => {
      const d = providerDescriptor(id);
      return [id, d?.omitsQuickDefaultAllowedTools, d?.supportsPreapprovedClubhouseTools, d?.voiceApprovalProtocol, d?.suppressesScopedUsagePools, d?.reportedSkillsContract];
    })).toEqual([
      ['claude-code', undefined, true, 'claude', true, 'claude_system_init'],
      ['codex-cli', undefined, undefined, 'codex', undefined, undefined],
      ['copilot-cli', true, undefined, undefined, undefined, undefined],
      ['antigravity-cli', undefined, undefined, undefined, undefined, undefined],
    ]);
    // `copilot` is a wire tag in provider reports, not a CLI id.
    for (const id of ['unknown-cli', 'copilot', '', '__proto__', 'constructor', undefined]) expect(providerDescriptor(id)).toBeUndefined();
  });

  it('only Claude Code asks at Full access', () => {
    expect(BUILTIN_PROVIDER_IDS.filter((id) => providerDescriptor(id)?.asksAtFullAccess)).toEqual(['claude-code']);
  });

  it('telemetry codes stay closed (attributes.ts and the six knownCli checks)', () => {
    for (const id of ['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']) expect(providerTelemetryCode(id)).toBe(id);
    for (const id of ['gemini-cli', '', null, undefined, '__proto__', 'toString']) expect(providerTelemetryCode(id)).toBe('other');
    expect(ATTR.orchestrator('claude-code').value).toBe('claude-code');
    expect(ATTR.orchestrator('antigravity-cli').value).toBe('antigravity-cli');
    expect(ATTR.orchestrator('gemini-cli' as never).value).toBe('other');
    expect(ATTR.helperRoutingRequestedCli('auto').value).toBe('auto');
    expect(ATTR.helperAskerCli('none').value).toBe('none');
  });

  it('every Auto candidate has presets', () => {
    for (const id of AUTO_CANDIDATE_PROVIDERS) expect(PROVIDER_DESCRIPTORS[id].helperRouting.presets).toBeDefined();
  });

  it('only own keys resolve', () => {
    expect(providerDescriptor('constructor')).toBeUndefined();
    expect(providerIdsWhere(() => true)).toEqual(BUILTIN_PROVIDER_IDS);
  });
});

/**
 * Antigravity (#3785) is added with conservative values. None of them changes
 * a list the existing three providers produce (the tests above).
 */
describe('Antigravity descriptor', () => {
  const d = PROVIDER_DESCRIPTORS['antigravity-cli'];

  it('offers no Auto level, in either runtime (#3791)', () => {
    expect(accessLevelsFor('antigravity-cli', 'terminal')).toEqual(['plan', 'ask', 'auto_edit', 'full_access']);
    expect(accessLevelsFor('antigravity-cli', 'chat')).toEqual(['plan', 'ask', 'auto_edit', 'full_access']);
  });

  it('joins Auto with CLI-default mappings and readable quota (#4629)', () => {
    expect(d.helperRouting.auto).toBe('candidate');
    expect(d.helperRouting.quota).toBe('reader');
    expect(d.helperRouting.presets.hard).toEqual({ model: 'default', effort: null });
    expect(AUTO_CANDIDATE_PROVIDERS).toContain('antigravity-cli');
    expect(PRESET_PROVIDERS).toContain('antigravity-cli');
  });

  it('has its reviewed telemetry value, and is capacity-tracked behind the capacity-providers feature', () => {
    expect(d.telemetryCode).toBe('antigravity-cli');
    expect(CAPACITY_PROVIDERS).toContain('antigravity-cli');
    expect(AUTO_RESERVE_PROVIDERS).toContain('antigravity-cli');
  });

  it('declares no session history, since the transcript format is undocumented', () => {
    expect(d.features.common.session_history.support).toBe('unsupported');
  });
});

describe('Auto policy (#3803)', () => {
  it.each([
    ['claude-code', undefined, undefined],
    ['codex-cli', undefined, undefined],
    // Copilot's copilotAuto reads as on unless saved off.
    ['copilot-cli', true, undefined],
    ['copilot-cli', false, 'auto_disabled'],
    ['antigravity-cli', true, undefined],
  ] as const)('%s allowed=%s skips with %s', (id, allowed, skip) => {
    expect(autoPolicySkip(id, allowed)).toBe(skip);
  });

  it.each([
    ['candidate', undefined, undefined],
    ['candidate', true, undefined],
    ['candidate', false, 'auto_disabled'],
    ['opt_in', undefined, 'auto_disabled'],
    ['opt_in', false, 'auto_disabled'],
    ['opt_in', true, undefined],
    ['excluded', true, 'auto_not_supported'],
    ['excluded', undefined, 'auto_not_supported'],
    [undefined, true, 'auto_not_supported'],
  ] as const)('policy %s, allowed=%s skips with %s', (auto, allowed, skip) => {
    expect(autoPolicySkipFor(auto, allowed)).toBe(skip);
  });

  it('only an unknown-quota candidate ranks as a last resort', () => {
    expect(isLastResortProvider('copilot-cli')).toBe(true);
    expect(isLastResortProvider('claude-code')).toBe(false);
    expect(isLastResortProvider('codex-cli')).toBe(false);
    expect(isLastResortProvider('antigravity-cli')).toBe(false);
  });
});

/**
 * #3787 acceptance: no non-test file outside the provider descriptor and the
 * provider implementations quotes all three built-in provider ids. That is all
 * this checks: a list of two ids, a template literal or a partial list passes,
 * as does a file that names each id for its own provider-specific behaviour.
 */
describe('provider lists come from descriptors', () => {
  const root = path.resolve(__dirname, '../..');
  const EXEMPT_DIRS = ['main/orchestrators/', 'shared/providers/'];
  /** Files that may name every provider, and why. Keep this short. */
  const EXEMPT_FILES: Record<string, string> = {
    'renderer/features/agents/chat/fixtures/providers.ts': 'design-gallery fixtures, one sample session per provider',
  };
  /** The mascot drawings tag their own provider (`data-mascot="codex-cli"`), one id per element; only that file's attributes are ignored. */
  const MASCOT_FILE = 'renderer/features/agents/SleepingMascots.tsx';
  const isTest = (rel: string) => /\.(test|spec|qa)\.tsx?$|\.runtime\.qa\.ts$|(^|\/)__(tests|fixtures)__\//.test(rel);

  function walk(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (/\.tsx?$/.test(entry.name)) out.push(full);
    }
    return out;
  }

  it('finds no new enumeration', () => {
    const offenders = walk(root)
      .map((file) => path.relative(root, file).split(path.sep).join('/'))
      .filter((rel) => !isTest(rel) && !EXEMPT_DIRS.some((d) => rel.startsWith(d)) && !(rel in EXEMPT_FILES))
      .filter((rel) => {
        const raw = fs.readFileSync(path.join(root, rel), 'utf8');
        const text = rel === MASCOT_FILE ? raw.replace(/\bdata-mascot="[a-z-]+"/g, '') : raw;
        return BUILTIN_PROVIDER_IDS.every((id) => text.includes(`'${id}'`) || text.includes(`"${id}"`));
      });
    expect(offenders).toEqual([]);
  });
});
