import { describe, it, expect } from 'vitest';
import { HELP_SECTIONS, CHROME_HELP_SECTIONS, DISPATCHER_TOPIC, GROUP_PROJECT_TOPICS, getHelpSections } from './help-content';
import { PREPARE_HANDOFF_SKILL_MD } from '../../../shared/prepare-handoff-skill';
import { HELP_LINKS } from '../welcome-tour/tour-actions';

describe('help-content', () => {
  it('explains write-only Dispatcher telemetry export and human approval', () => {
    const article = HELP_SECTIONS.flatMap(section => section.topics).find(topic => topic.id === 'settings-logging')!.content;
    expect(article).toContain('get_telemetry_export'); expect(article).toContain('update_telemetry_export');
    expect(article).toContain('write-only'); expect(article).toContain('Needs you'); expect(article).toContain("don't start a history send");
    expect(article).toContain('Recorded history is sent only for events recorded as exportable.');
    expect(article).toContain('Each history send stays tied to its approved destination.');
    expect(article).toContain('Changing or turning off a destination stops any history send to it.');
    expect(article).toContain('Continuing requires a new **Send**.');
  });
  it('has 6 sections', () => {
    expect(HELP_SECTIONS).toHaveLength(6);
  });

  it('has the expected section IDs in order', () => {
    const ids = HELP_SECTIONS.map((s) => s.id);
    expect(ids).toEqual(['general', 'projects', 'agents', 'plugins', 'settings', 'troubleshooting']);
  });

  it('has 39 total topics', () => {
    const total = HELP_SECTIONS.reduce((sum, s) => sum + s.topics.length, 0);
    expect(total).toBe(39);
  });

  it('each section has at least 1 topic', () => {
    for (const section of HELP_SECTIONS) {
      expect(section.topics.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('all topic IDs are unique', () => {
    const ids = HELP_SECTIONS.flatMap((s) => s.topics.map((t) => t.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('all section IDs are unique', () => {
    const ids = HELP_SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('all topics have non-empty content', () => {
    for (const section of HELP_SECTIONS) {
      for (const topic of section.topics) {
        expect(topic.content.length).toBeGreaterThan(0);
      }
    }
  });

  it('General section has 6 topics', () => {
    const general = HELP_SECTIONS.find((s) => s.id === 'general');
    expect(general?.topics).toHaveLength(6);
  });

  it('Agents and orchestrators section has 19 topics', () => {
    const agents = HELP_SECTIONS.find((s) => s.id === 'agents');
    expect(agents?.topics).toHaveLength(19);
  });

  it('Settings section has 6 topics', () => {
    const settings = HELP_SECTIONS.find((s) => s.id === 'settings');
    expect(settings?.topics).toHaveLength(6);
  });

  it('no article points at the removed Home or Dashboard', () => {
    for (const t of HELP_SECTIONS.flatMap((s) => s.topics)) {
      expect(t.content, t.id).not.toMatch(/Dashboard|Go (to )?home|Cmd\+Shift\+H/i);
    }
  });

  it('includes key new topics', () => {
    const allTopicIds = HELP_SECTIONS.flatMap((s) => s.topics.map((t) => t.id));
    expect(allTopicIds).toContain('command-palette');
    expect(allTopicIds).not.toContain('hub');
    // Home and its Dashboard topic were removed for v1.
    expect(allTopicIds).not.toContain('dashboard');
    // Clubhouse Mode and personas left Help when Clubhouse-managed agents graduated (#2901).
    expect(allTopicIds).not.toContain('agents-clubhouse-mode');
    expect(allTopicIds.some((id) => id.startsWith('persona-'))).toBe(false);
    expect(allTopicIds).toContain('settings-sound');
    expect(allTopicIds).toContain('orchestrators');
  });

  describe('orchestrated helpers (#2233)', () => {
    const find = (sections: typeof HELP_SECTIONS, id: string) => sections.flatMap((s) => s.topics).find((t) => t.id === id)!;

    it('has the article after Terminal', () => {
      const agents = HELP_SECTIONS.find((s) => s.id === 'agents')!.topics.map((t) => t.id);
      expect(agents.indexOf('agents-orchestrated-helpers')).toBe(agents.indexOf('agents-terminal') + 1);
      expect(find(HELP_SECTIONS, 'agents-orchestrated-helpers').title).toBe('Helpers and Smart routing');
    });

    it('keeps the new copy free of em dashes', () => {
      for (const id of ['agents-orchestrated-helpers']) {
        expect(find(HELP_SECTIONS, id).content, id).not.toContain('\u2014');
      }
    });
  });

  it('calls the CLI field "Runs on" where help names it (#2233)', () => {
    const find = (id: string) => HELP_SECTIONS.flatMap((s) => s.topics).find((t) => t.id === id)!;
    // "Orchestrator" names a persona, so articles use it in bold only for that.
    const articles = HELP_SECTIONS.flatMap((s) => s.topics);
    for (const t of articles) expect(t.content, t.id).not.toMatch(/\*\*(Default )?Orchestrator\*\*(?! persona)/);
    expect(find('agents-durable').content).toContain('**Runs on**');
    expect(find('agents-quick').content).toContain('**Runs on**');
    expect(find('projects-settings').content).toContain('**Runs on**');
  });
});

describe('Antigravity CLI help (#3801)', () => {
  const find = (sections: typeof HELP_SECTIONS) => sections.flatMap((s) => s.topics).find((t) => t.id === 'agents-antigravity')!;

  it('follows Agents and CLIs', () => {
    const agents = HELP_SECTIONS.find((s) => s.id === 'agents')!.topics.map((t) => t.id);
    expect(agents.indexOf('agents-antigravity')).toBe(agents.indexOf('orchestrators') + 1);
    expect(find(HELP_SECTIONS).title).toBe('Antigravity CLI');
  });

  it('gives the install link, sign-in routes, trust prompt, headless limit and API key steps', () => {
    const content = find(HELP_SECTIONS).content;
    for (const part of [
      'https://antigravity.google/docs/getting-started/', 'agy --version', 'agy acp --login', 'asks whether you trust that folder',
      '`agy -p`', 'unmodified Antigravity runtime', 'not available for business or enterprise accounts',
      '"modelProvider": "gemini"', '`GEMINI_API_KEY`', '~/.gemini/antigravity-cli/log/acp-*.log', '~/.gemini', 'AGY_CLI_DISABLE_AUTO_UPDATE',
    ]) expect(content, part).toContain(part);
  });

  it('states the current terms and the verified CLI/chat catalogue limit', () => {
    const content = find(HELP_SECTIONS).content;
    expect(content).toContain('https://antigravity.google/docs/faq/');
    expect(content).toContain('https://antigravity.google/docs/ide/extensions/acp/');
    expect(content).toContain('2026-11-23');
    expect(content).toContain('checked on 2026-12-04');
    expect(content).toContain('without affecting the broader Google account');
    // Paraphrase, not copied passages: at most one short quoted phrase.
    expect(content).not.toMatch(/^>/m);
    const quoted = [...content.replace(/`[^`]*`/g, '').matchAll(/"([^"]+)"/g)].map((m) => m[1]).join(' ');
    expect(quoted.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(25);
    expect(content).toContain('1.5.25');
    expect(content).toContain("Chat's list can be narrower than the CLI catalogue");
    expect(content).toContain('exact model id from `list_models`');
    expect(content).toContain('through `--effort`; the model id stays unchanged');
    // No promise about plans, models or quotas.
    expect(content).not.toMatch(/\b(is|are) (allowed|permitted|supported on)\b|guarantee/i);
  });

  it('names only the workspace files Clubhouse writes and never writes to ~/.gemini', () => {
    const content = find(HELP_SECTIONS).content;
    for (const file of ['`AGENTS.md`', '`.agents/skills/`', '`.agents/mcp_config.json`', '`.agents/hooks.json`']) expect(content, file).toContain(file);
    expect(content).toContain('Clubhouse never writes to `~/.gemini`');
    expect(content).toContain('never reads, copies or stores your Antigravity credentials');
  });

  it('follows the copy rules and points only at pages that exist', () => {
    const content = find(HELP_SECTIONS).content;
    expect(content).not.toContain('\u2014');
    expect(content).not.toMatch(/[A-Z]{4,} [A-Z]{4,}/);
    expect(content).toContain('**Settings > Agents & CLIs**');
    // Graduated for v1.0: turned on in Agents & CLIs only, never from Experimental.
    expect(content).not.toContain('Settings > Experimental');
    expect(content).not.toContain('antigravityProvider');
    expect(content).not.toMatch(/\b(orchestrator|persona)\b/i);
  });

  it('is a row and a column in the provider matrix', () => {
    const matrix = find(HELP_SECTIONS) && HELP_SECTIONS.flatMap((s) => s.topics).find((t) => t.id === 'orchestrators')!.content;
    expect(matrix).toContain('| **Antigravity CLI** |');
    expect(matrix).toContain('| Hooks | Yes | Yes | Yes | Yes on macOS and Linux, no on Windows |');
    expect(matrix).toMatch(/\| Capability \| Claude Code \| Copilot CLI \| Codex CLI \| Antigravity CLI \|/);
  });
});

describe('the built-in article set', () => {
  const topics = () => HELP_SECTIONS.flatMap((s) => s.topics);
  // Articles written for the layout from before 1.0.
  const RETIRED = /Project Rail|Explorer Rail|Accessory Panel|Dashboard|Home icon|Cmd\+Shift\+H|ghost card/i;

  it('getHelpSections is the one list, under its older name too', () => {
    expect(getHelpSections()).toBe(HELP_SECTIONS);
    expect(CHROME_HELP_SECTIONS).toBe(HELP_SECTIONS);
  });

  it('keeps every topic id the welcome tour links to', () => {
    const ids = topics().map((t) => t.id);
    for (const id of Object.values(HELP_LINKS).flat()) expect(ids, id).toContain(id);
  });

  it('offers no way back to the classic layout', () => {
    for (const t of topics()) expect(t.content, t.id).not.toMatch(/\*\*Classic layout\*\*|classic layout (still|will|is)|In the classic layout|new layout/i);
  });

  it('uses sentence-case titles', () => {
    for (const s of HELP_SECTIONS) {
      expect(s.title).not.toMatch(/&/);
      for (const t of s.topics) {
        expect(t.title, t.title).not.toMatch(/ & |\s(?!Git\b|CLI\b|PR\b|UI\b|QA\b|A\/B\b|Clubhouse\b|Network\b|Smart routing\b)\(?[A-Z][a-z]/);
      }
    }
  });

  it('has no articles that describe the retired layout', () => {
    for (const t of topics()) expect(t.content, t.id).not.toMatch(RETIRED);
  });

  it('documents the new shortcut set', () => {
    const shortcuts = topics().find((t) => t.id === 'keyboard-shortcuts')!.content;
    for (const [slot, label] of ['Files', 'Changes', 'Terminal', 'Browser', 'Artifacts'].entries()) {
      expect(shortcuts).toContain(`| \`⌘${slot + 1}\` | ${label} panel |`);
    }
    expect(shortcuts).toContain('`⌘\\`');
    expect(shortcuts).not.toContain('title-bar tabs, in order');
    expect(shortcuts).toContain('`⌥⌘1` to `⌥⌘9`');
    expect(shortcuts).not.toMatch(/Toggle Accessory|Switch to Project/);
  });

  it('points only at settings pages that exist', () => {
    const pages = ['About', 'Agents & CLIs', 'Managed agents', 'Helpers', 'Smart routing', 'Actions', 'Dispatcher', 'Display & UI', 'External editor', 'Keyboard shortcuts',
      'Notifications & alerts', 'Experimental', 'Plugins', 'Annex', 'Annex Network', 'Annex control', 'Usage', 'Updates', 'Logging', 'Feedback', 'Group Projects', "What's new"];
    for (const t of topics()) {
      for (const m of t.content.matchAll(/\*\*Settings > ([^*]+)\*\*/g)) {
        const page = m[1].split(' > ')[0];
        expect(pages.map((p) => p.toLowerCase()), `${t.id}: ${m[1]}`).toContain(page.toLowerCase());
      }
    }
  });

  it('lists the Dispatcher after Orchestrated helpers (#3053)', () => {
    const ids = HELP_SECTIONS.find((s) => s.id === 'agents')!.topics.map((t) => t.id);
    expect(ids.indexOf('agents-dispatcher')).toBe(ids.indexOf('agents-orchestrated-helpers') + 1);
    expect(DISPATCHER_TOPIC.title).toBe('Dispatcher');
  });

  it('offers searchable group project help and glossary', () => {
    for (const topic of GROUP_PROJECT_TOPICS) expect(topics()).toContain(topic);
    expect(GROUP_PROJECT_TOPICS[0].content).toContain('Existing groups move to notices automatically');
    expect(GROUP_PROJECT_TOPICS[1].content).toContain('Group project admin');
    for (const topic of GROUP_PROJECT_TOPICS) expect(topic.content).not.toContain('—');
  });

  it('describes the Group Projects entry, Board, hosts, membership and roster that shipped (#3552)', () => {
    const content = GROUP_PROJECT_TOPICS[0].content;
    for (const part of [
      'only the selected one shows its label', 'All groups', 'lands on its **Board**', 'Start with every agent in', 'Include linked computers',
      'never added automatically', 'explicit project link', 'Offer to link', 'Coverage not verified on this computer', 'Needs you',
      'Waiting for approval', 'Members on this computer', 'On this computer', '**Applied** means that computer made it', '**Refused** gives that computer', 'stops only agents on linked computers', 'while its Dispatcher is off',
      'made by an earlier version keeps its earlier matching', 'still matches other computers\' projects by repository key', 'a phone paired with that computer',
    ]) expect(content, part).toContain(part);
    expect(content).not.toMatch(/[A-Z]{4,} [A-Z]{4,}/);
    // No sentence may say all network groups match by repository key, or that any phone in the network approves.
    expect(content).not.toContain('a phone in your network');
    expect(content).not.toContain('Clubhouse matches projects by their repository key');
  });

  it('describes what the Dispatcher does today, in plain words (#3053)', () => {
    const content = DISPATCHER_TOPIC.content;
    for (const part of [
      'on by default', 'Set up later', 'Try it out', 'What else can you do?', 'in the Dispatcher\'s words', 'Check-ins', 'Start new chat', 'Restart Dispatcher', 'Queued messages continue in order',
      'wakes it', '| Light | Standard | Thorough |', '~/.clubhouse/dispatcher/memory/', 'Forget everything', 'Dispatcher card',
      'Asking what it does…', 'tell me when main is pushed', 'adds or opens a project', 'Needs you', 'Runs on',
      'conversations and background work', 'On your phone',
    ]) expect(content, part).toContain(part);
    // One identity: no text names a second session or how the work is split.
    expect(content).not.toMatch(/\bcoordinators?\b|\b(?:second|hidden|background|two|other) (?:agent )?sessions?\b|\bphone ?book\b/i);
    expect(content).not.toMatch(/\u2014/);
  });

  it('lists Annex under Settings on every build, since Annex is stable (#2811)', () => {
    const settings = HELP_SECTIONS.find((s) => s.id === 'settings')!.topics.map((t) => t.id);
    expect(settings).toEqual(['settings-themes', 'settings-sound', 'settings-notifications', 'settings-annex', 'settings-logging', 'settings-privacy']);
  });
});

describe('Handoffs help (#3344)', () => {
  it('names the prepare-handoff skill and who gets it', () => {
    const topics = HELP_SECTIONS.flatMap((s) => s.topics);
    const topic = topics.find((t) => t.id === 'agents-handoffs');
    expect(topic?.content).toContain('prepare-handoff');
    expect(topic?.content).toContain('Offer handoffs');
    // It links the skill's own topic, which shows the exact text agents get.
    expect(topic?.content).toContain('](#help:agents-prepare-handoff)');
    const skill = topics.find((t) => t.id === 'agents-prepare-handoff');
    expect(skill?.content).toContain(PREPARE_HANDOFF_SKILL_MD.trimEnd());
  });
});

describe('1.0 pages (#3902)', () => {
  const topic = (id: string) => HELP_SECTIONS.flatMap((s) => s.topics).find((t) => t.id === id)!;
  const LINK = /\]\(#help:([a-z0-9-]+)\)/g;
  const PAGES = ['agents-access', 'agents-managed', 'agents-clis-usage', 'coming-from-classic', 'settings-privacy', 'agents-chat', 'agents-connections', 'canvas'];

  it('follows the copy rules and links only to topics that exist', () => {
    const ids = new Set(HELP_SECTIONS.flatMap((s) => s.topics.map((t) => t.id)));
    for (const t of PAGES.map(topic)) {
      expect(t.content, t.id).not.toContain('\u2014');
      expect(t.content, t.id).not.toMatch(/[A-Z]{4,} [A-Z]{4,}/);
      expect(t.content, t.id).not.toMatch(/\b(dispose|disposing|wires?)\b/i);
      for (const m of t.content.matchAll(LINK)) expect(ids.has(m[1]), `${t.id} links ${m[1]}`).toBe(true);
    }
  });

  describe('Coming from classic (#3899)', () => {
    it('follows Keyboard shortcuts in General', () => {
      const general = HELP_SECTIONS.find((s) => s.id === 'general')!.topics.map((t) => t.id);
      expect(general.indexOf('coming-from-classic')).toBe(general.indexOf('keyboard-shortcuts') + 1);
    });

    it('says what moved, what went and what happened to its data', () => {
      const content = topic('coming-from-classic').content;
      for (const part of [
        '**Free Agent Mode**', 'Off became Ask first, and on became Auto or Full access', '**Settings > Agents & CLIs**', '**Settings > Annex Network**',
        'Removed, with their data. Files git tracks in a project', 'Your old profiles file is kept as it was', 'API 0.7, 0.8 or 0.9',
        "**Copy this project's legacy defaults**", 'The classic layout has been removed',
      ]) expect(content, part).toContain(part);
    });
  });

  describe('Privacy and diagnostics (#3900)', () => {
    it('follows Logging and diagnostics in Settings', () => {
      const settings = HELP_SECTIONS.find((s) => s.id === 'settings')!.topics.map((t) => t.id);
      expect(settings.indexOf('settings-privacy')).toBe(settings.indexOf('settings-logging') + 1);
    });

    it('covers the local record, export, history, feedback reports and the developer switch', () => {
      const content = topic('settings-privacy').content;
      for (const part of [
        '`~/.clubhouse/logs`', '**Record locally**', 'never the value', '**Telemetry export**', 'Every destination is off until you set it up',
        '**Learn what\'s sent**', '**Preview data**', '**Not now**', '**Reset telemetry ID**', '**Delete local telemetry data**',
        '**Include recent diagnostics**', '**Send without screenshot**', '**Held reports**', '**Telemetry for the developer**',
      ]) expect(content, part).toContain(part);
      // Internal service names stay out of user text.
      expect(content).not.toMatch(/framebriar|workshop|backfill/i);
    });
  });

  describe('Managed agents (#3894)', () => {
    it('follows Agents in the agents section', () => {
      const agents = HELP_SECTIONS.find((s) => s.id === 'agents')!.topics.map((t) => t.id);
      expect(agents.indexOf('agents-managed')).toBe(agents.indexOf('agents-chat') + 1);
      expect(topic('agents-managed').title).toBe('Managed agents');
    });

    it('says how instructions are joined and which wildcards are filled', () => {
      const content = topic('agents-managed').content;
      expect(content).toContain('with a blank line between each one, and adds no text of its own');
      for (const w of ['`@@AgentName`', '`@@Path`', '`@@StandbyBranch`']) expect(content, w).toContain(w);
      expect(content).toContain('Any other `@@` word stays as you wrote it');
      expect(content).toContain('**Show wildcards**');
    });

    it('lists the files each CLI reads its setup from', () => {
      const content = topic('agents-managed').content;
      for (const row of [
        '| Claude Code | `CLAUDE.md` | `.claude/skills/` | `.mcp.json` |',
        '| Codex CLI | `AGENTS.md` | `.agents/skills/` | Given to Codex when it starts |',
        '| Copilot CLI | `.github/copilot-instructions.md` | `.github/skills/` | `.github/mcp.json` |',
        '| Antigravity CLI | `AGENTS.md` | `.agents/skills/` | `.agents/mcp_config.json` |',
      ]) expect(content, row).toContain(row);
    });

    it('covers the save dialog, the Setup changed bar, forking and the library with the labels that ship', () => {
      const content = topic('agents-managed').content;
      for (const label of [
        '**Restart**', '**Save and restart**', 'Restart keeps the session', '**Keep mine**', '**Take theirs**', '**What changed**',
        '**Fork**', '**Back to shared**', '"Coding standards, reviewer"', '**Make your copy**', '**Show parts used by one agent**',
        '**Give each agent its own copy**', '**Remove it from those agents**', '**Save template only**', '**Save as template**',
        '**Start with template**', '**Build from scratch**', '**Copy another agent**', '**Switch to plain**', '**Switch to managed**',
        '`.clubhouse/parts/`', 'Clubhouse stores no secrets',
      ]) expect(content, label).toContain(label);
    });
  });
});
