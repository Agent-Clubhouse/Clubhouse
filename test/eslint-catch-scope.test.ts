import * as path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs') });
const ruleId = 'clubhouse-telemetry/catch-must-report';
const swallowed = 'export function probe(run: () => void) { try { run(); } catch {} }';

async function lint(code: string, relativePath: string) {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, relativePath) });
  expect(result.fatalErrorCount).toBe(0);
  return result.messages.filter(message => message.ruleId === ruleId);
}

describe('catch reporting through the actual flat config', () => {
  it.each([
    ['src/renderer/components/__catch_scope_probe.ts', 2],
    ['src/renderer/components/__catch_scope_probe.tsx', 2],
    ['src/renderer/components/new/subtree/__catch_scope_probe.ts', 2],
    ['src/renderer/components/new/subtree/__catch_scope_probe.tsx', 2],
    ['src/renderer/chrome/__catch_scope_probe.tsx', 2],
    ['src/renderer/panels/__catch_scope_probe.ts', 2],
    ['src/renderer/panels/__catch_scope_probe.tsx', 2],
    ['src/renderer/panels/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/dispatcher/__catch_scope_probe.ts', 2],
    ['src/renderer/features/dispatcher/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/dispatcher/inspector/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/welcome-tour/__catch_scope_probe.ts', 2],
    ['src/renderer/features/welcome-tour/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/welcome-tour/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/scribe/__catch_scope_probe.ts', 2],
    ['src/renderer/features/scribe/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/scribe/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/help/__catch_scope_probe.ts', 2],
    ['src/renderer/features/help/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/skills/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/feedback/__catch_scope_probe.ts', 2],
    ['src/renderer/features/feedback/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/app/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/app/nested/__catch_scope_probe.ts', 2],
    ['src/renderer/features/remote/__catch_scope_probe.ts', 2],
    ['src/renderer/features/remote/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/plugins/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/plugins/nested/__catch_scope_probe.ts', 2],
    ['src/renderer/features/popout/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/popout/nested/__catch_scope_probe.ts', 2],
    ['src/renderer/features/projects/__catch_scope_probe.ts', 2],
    ['src/renderer/features/projects/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/projects/nested/__catch_scope_probe.ts', 2],
    ['src/renderer/features/projects/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/projects/RemoteProjectDialog.tsx', 2],
    ['src/renderer/features/projects/RemoteProjectMaintenance.tsx', 2],
    ['src/renderer/features/projects/RepositoryImports.tsx', 2],
    ['src/renderer/features/projects/close-project.ts', 2],
    ['src/renderer/features/actions/__catch_scope_probe.ts', 2],
    ['src/renderer/features/actions/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/actions/nested/__catch_scope_probe.ts', 2],
    ['src/renderer/features/actions/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/actions/ActionForm.tsx', 2],
    ['src/renderer/features/actions/ActionsSurface.tsx', 2],
    ['src/renderer/features/actions/ActionCard.tsx', 2],
    ['src/renderer/features/actions/ActionSummaryCard.tsx', 2],
    ['src/renderer/features/agents/chat/rich/__catch_scope_probe.ts', 2],
    ['src/renderer/features/agents/chat/rich/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/agents/chat/rich/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/agents/pane/__catch_scope_probe.ts', 2],
    ['src/renderer/features/agents/pane/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/agents/pane/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/agents/review/__catch_scope_probe.ts', 2],
    ['src/renderer/features/agents/review/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/agents/states/__catch_scope_probe.ts', 2],
    ['src/renderer/features/agents/states/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/agents/states/nested/__catch_scope_probe.ts', 2],
    ['src/renderer/features/agents/helpers/__catch_scope_probe.ts', 2],
    ['src/renderer/features/agents/helpers/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/agents/helpers/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/agents/settings/__catch_scope_probe.ts', 2],
    ['src/renderer/features/agents/settings/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/agents/settings/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/command-palette/__catch_scope_probe.ts', 2],
    ['src/renderer/features/command-palette/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/command-palette/nested/__catch_scope_probe.tsx', 2],
    ['src/renderer/features/command-palette/use-command-source.ts', 2],
    ['src/main/services/canvas-layout/__catch_scope_probe.ts', 2],
    ['src/main/services/canvas-layout/nested/__catch_scope_probe.ts', 2],
    ['src/main/services/group-project-notice-ledger/__catch_scope_probe.ts', 2],
    ['src/main/services/group-project-notice-ledger/nested/__catch_scope_probe.ts', 2],
    ['src/main/services/framebriar/__catch_scope_probe.ts', 2],
    ['src/main/services/framebriar/nested/__catch_scope_probe.ts', 2],
    ['src/main/services/scribe/__catch_scope_probe.ts', 2],
    ['src/main/services/scribe/nested/__catch_scope_probe.ts', 2],
    ['src/main/services/__catch_scope_probe.ts', 1],
    ['src/main/services/actions/__catch_scope_probe.ts', 1],
    ['src/renderer/features/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/settings/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/scribes/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/scribe-archive/__catch_scope_probe.ts', 1],
    ['src/renderer/features/annex/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/app-shell/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/remote-hosts/__catch_scope_probe.ts', 1],
    ['src/renderer/features/helpers/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/plugins-extra/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/popouts/__catch_scope_probe.ts', 1],
    ['src/renderer/features/project/__catch_scope_probe.ts', 1],
    ['src/renderer/features/projects-extra/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/action/__catch_scope_probe.ts', 1],
    ['src/renderer/features/actions-extra/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/chat/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/chat/richer/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/chat/rich-extra/__catch_scope_probe.ts', 1],
    ['src/renderer/features/agents/chat/sibling/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/details/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/helpers-extra/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/helper/__catch_scope_probe.ts', 1],
    ['src/renderer/features/agents/settings-extra/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/setting/__catch_scope_probe.ts', 1],
    ['src/renderer/features/agents/pane-extra/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/reviews/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/agents/state/__catch_scope_probe.ts', 1],
    ['src/renderer/features/command-palette-extra/__catch_scope_probe.tsx', 1],
    ['src/renderer/features/command/__catch_scope_probe.ts', 1],
    ['src/main/services/canvas-layout-extra/__catch_scope_probe.ts', 1],
    ['src/main/services/group-project-notice-ledger-extra/__catch_scope_probe.ts', 1],
    ['src/main/services/group-project-notices/__catch_scope_probe.ts', 1],
  ] as const)('enforces %s at inherited severity %s', async (file, severity) => {
    const config = await eslint.calculateConfigForFile(path.join(root, file));
    expect(config.rules[ruleId]).toEqual([severity]);
    expect(await lint(swallowed, file)).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity }),
    ]);
  });

  it.each([
    'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }',
    'export function probe(run: () => void) { try { run(); } catch (error) { queueMicrotask(() => { throw error; }); } }',
    'export function probe(run: () => void) { try { run(); } catch { /* telemetry-exempt: */ } }',
  ])('keeps existing refusal semantics in the new strict scope: %s', async code => {
    expect(await lint(code, 'src/renderer/components/__catch_scope_probe.tsx')).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity: 2 }),
    ]);
  });

  it.each([
    ['src/renderer/panels/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/dispatcher/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { queueMicrotask(() => { throw error; }); } }'],
    ['src/main/services/framebriar/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { /* telemetry-exempt: */ } }'],
    ['src/renderer/features/welcome-tour/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/scribe/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/main/services/scribe/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/plugins/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/popout/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/projects/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/projects/nested/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch {} }'],
    ['src/renderer/features/projects/RemoteProjectDialog.tsx', 'export function probe(run: () => void) { try { run(); } catch { /* shown in the dialog */ } }'],
    ['src/renderer/features/actions/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/actions/nested/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch {} }'],
    ['src/renderer/features/actions/ActionForm.tsx', 'export function probe(run: () => void) { try { run(); } catch { /* shown inline */ } }'],
    ['src/renderer/features/actions/ActionsSurface.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { queueMicrotask(() => { throw error; }); } }'],
    ['src/renderer/features/agents/chat/rich/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/agents/chat/rich/nested/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch {} }'],
    ['src/renderer/features/agents/pane/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/agents/review/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/agents/states/nested/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/agents/helpers/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/agents/settings/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/agents/settings/nested/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch {} }'],
    ['src/main/services/canvas-layout/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/main/services/group-project-notice-ledger/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
    ['src/renderer/features/command-palette/use-command-source.ts', 'export function probe(run: () => void) { try { run(); } catch { /* ignore read errors for individual projects */ } }'],
    ['src/renderer/features/command-palette/nested/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }'],
  ] as const)('rejects swallowed catches in newly promoted tree %s', async (file, code) => {
    expect(await lint(code, file)).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity: 2 }),
    ]);
  });

  it.each([
    'export function probe(run: () => void) { try { run(); } catch (error) { throw error; } }',
    'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }',
    'export function probe(run: () => void) { try { run(); } catch (error) { reportMainProcessError("probe", error); } }',
    'export function probe(run: () => void) { try { run(); } catch (error) { tel.exception(error); } }',
    'export function probe(run: () => void) { try { run(); } catch { /* telemetry-exempt: the optional probe has no result */ return false; } }',
    'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: inline comment inside catch\n return false; } }',
  ])('retains existing reporting and exemption semantics: %s', async code => {
    expect(await lint(code, 'src/renderer/components/__catch_scope_probe.tsx')).toEqual([]);
  });

  it.each([
    ['src/renderer/panels/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }'],
    ['src/renderer/features/dispatcher/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }'],
    ['src/main/services/framebriar/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch (error) { reportMainProcessError("probe", error); } }'],
    ['src/renderer/features/welcome-tour/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/scribe/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/main/services/scribe/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/plugins/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/popout/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/projects/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }'],
    ['src/renderer/features/projects/nested/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/actions/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }'],
    ['src/renderer/features/actions/nested/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/actions/ActionForm.tsx', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: shown inline without applying the draft\n return false; } }'],
    ['src/renderer/features/actions/ActionsSurface.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { throw error; } }'],
    ['src/renderer/features/agents/chat/rich/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }'],
    ['src/renderer/features/agents/chat/rich/nested/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/agents/chat/rich/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch (error) { tel.exception(error); } }'],
    ['src/renderer/features/agents/pane/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }'],
    ['src/renderer/features/agents/review/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/agents/states/nested/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { tel.exception(error); } }'],
    ['src/renderer/features/agents/helpers/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }'],
    ['src/renderer/features/agents/helpers/nested/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/agents/settings/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }'],
    ['src/renderer/features/agents/settings/nested/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/main/services/canvas-layout/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/main/services/group-project-notice-ledger/__catch_scope_probe.ts', 'export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: logged and handled locally\n return false; } }'],
    ['src/renderer/features/command-palette/use-command-source.ts', 'export function probe(run: () => void) { try { run(); } catch { /* telemetry-exempt: best-effort list, partial results */ } }'],
    ['src/renderer/features/command-palette/nested/__catch_scope_probe.tsx', 'export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }'],
  ] as const)('accepts existing reporters and exemption markers in newly promoted tree %s', async (file, code) => {
    expect(await lint(code, file)).toEqual([]);
  });

  it.each([
    'src/renderer/components/__catch_scope_probe.test.ts',
    'src/renderer/components/nested/__catch_scope_probe.test.tsx',
    'src/renderer/chrome/__catch_scope_probe.test.tsx',
    'src/renderer/panels/__catch_scope_probe.test.tsx',
    'src/renderer/features/dispatcher/__catch_scope_probe.test.tsx',
    'src/renderer/features/welcome-tour/__catch_scope_probe.test.ts',
    'src/renderer/features/welcome-tour/nested/__catch_scope_probe.test.tsx',
    'src/renderer/features/scribe/__catch_scope_probe.test.ts',
    'src/renderer/features/scribe/nested/__catch_scope_probe.test.tsx',
    'src/renderer/features/help/__catch_scope_probe.test.ts',
    'src/renderer/features/skills/__catch_scope_probe.test.tsx',
    'src/renderer/features/feedback/nested/__catch_scope_probe.test.tsx',
    'src/renderer/features/app/__catch_scope_probe.test.tsx',
    'src/renderer/features/remote/__catch_scope_probe.test.ts',
    'src/renderer/features/plugins/__catch_scope_probe.test.tsx',
    'src/renderer/features/popout/nested/__catch_scope_probe.test.tsx',
    'src/renderer/features/projects/__catch_scope_probe.test.tsx',
    'src/renderer/features/projects/nested/__catch_scope_probe.test.ts',
    'src/renderer/features/projects/RemoteProjectDialog.test.tsx',
    'src/renderer/features/actions/__catch_scope_probe.test.tsx',
    'src/renderer/features/actions/nested/__catch_scope_probe.test.ts',
    'src/renderer/features/actions/ActionTelemetry.test.tsx',
    'src/renderer/features/actions/RemoteActionsSurface.test.tsx',
    'src/renderer/features/actions/action-draft.test.ts',
    'src/renderer/features/agents/chat/rich/__catch_scope_probe.test.tsx',
    'src/renderer/features/agents/chat/rich/nested/__catch_scope_probe.test.ts',
    'src/renderer/features/agents/pane/__catch_scope_probe.test.tsx',
    'src/renderer/features/agents/review/__catch_scope_probe.test.ts',
    'src/renderer/features/agents/states/nested/__catch_scope_probe.test.tsx',
    'src/renderer/features/agents/helpers/__catch_scope_probe.test.tsx',
    'src/renderer/features/agents/helpers/nested/__catch_scope_probe.test.ts',
    'src/renderer/features/agents/settings/__catch_scope_probe.test.tsx',
    'src/renderer/features/agents/settings/nested/__catch_scope_probe.test.ts',
    'src/renderer/features/agents/__catch_scope_probe.test.tsx',
    'src/renderer/features/command-palette/use-command-source.test.ts',
    'src/renderer/features/command-palette/nested/__catch_scope_probe.test.tsx',
    'src/main/services/canvas-layout/__catch_scope_probe.test.ts',
    'src/main/services/group-project-notice-ledger/nested/__catch_scope_probe.test.ts',
    'src/main/services/__catch_scope_probe.test.ts',
    'src/main/services/framebriar/__catch_scope_probe.test.ts',
    'src/main/services/scribe/__catch_scope_probe.test.ts',
    'src/renderer/features/__catch_scope_probe.test.tsx',
    'src/main/telemetry/__catch_scope_probe.ts',
    'src/renderer/telemetry/__catch_scope_probe.ts',
    'src/renderer/utils/__catch_scope_probe.ts',
    'src/renderer/hooks/__catch_scope_probe.ts',
    'src/main/util/__catch_scope_probe.ts',
  ])('preserves existing test, pipeline and unrelated-tree exclusions: %s', async file => {
    const config = await eslint.calculateConfigForFile(path.join(root, file));
    expect(config.rules[ruleId]).toBeUndefined();
    expect(await lint(swallowed, file)).toEqual([]);
  });

  it('keeps the existing component privacy exemptions valid without runtime changes', async () => {
    const [result] = await eslint.lintFiles([path.join(root, 'src/renderer/components/HtmlPreview.tsx')]);
    expect(result.fatalErrorCount).toBe(0);
    expect(result.messages.filter(message => message.ruleId === ruleId)).toEqual([]);
  });

  it.each(['help', 'skills', 'feedback', 'app', 'remote'])('rejects a console-only catch and accepts reporter or marker in features/%s', async folder => {
    const file = `src/renderer/features/${folder}/__catch_scope_probe.tsx`;
    expect(await lint('export function probe(run: () => void) { try { run(); } catch (error) { console.error(error); } }', file)).toEqual([
      expect.objectContaining({ ruleId, messageId: 'report', severity: 2 }),
    ]);
    expect(await lint('export function probe(run: () => void) { try { run(); } catch (error) { reportChromeActionFailed("probe", error); } }', file)).toEqual([]);
    expect(await lint('export function probe(run: () => void) { try { run(); } catch { // telemetry-exempt: shown to the user\n return false; } }', file)).toEqual([]);
  });

  it.each([
    'src/renderer/panels/ProjectRail.tsx',
    'src/renderer/features/dispatcher/ClearChat.tsx',
    'src/main/services/framebriar/feedback-service.ts',
    'src/main/services/scribe/scribe-store.ts',
    'src/renderer/features/welcome-tour/scene-engine.ts',
    'src/renderer/features/welcome-tour/welcomeTourStore.ts',
    'src/renderer/features/scribe/DispatcherScribeCard.tsx',
    'src/renderer/features/scribe/ScribeCard.tsx',
    'src/renderer/features/scribe/ScribeSettingsSection.tsx',
    'src/renderer/features/scribe/useScribeOverview.ts',
    'src/renderer/features/help/HelpView.tsx',
    'src/renderer/features/skills/SkillBundleEditor.tsx',
    'src/renderer/features/feedback/FeedbackButton.tsx',
    'src/renderer/features/feedback/FeedbackReviewDialog.tsx',
    'src/renderer/features/app/UpdateBanner.tsx',
    'src/renderer/features/remote/reviewed-operation.ts',
    'src/renderer/features/plugins/PluginUpdateBanner.tsx',
    'src/renderer/features/popout/PopoutWindow.tsx',
    'src/renderer/features/projects/RemoteProjectDialog.tsx',
    'src/renderer/features/projects/RemoteProjectMaintenance.tsx',
    'src/renderer/features/projects/RepositoryImports.tsx',
    'src/renderer/features/projects/close-project.ts',
    'src/renderer/features/actions/ActionForm.tsx',
    'src/renderer/features/actions/ActionsSurface.tsx',
    'src/renderer/features/actions/ActionCard.tsx',
    'src/renderer/features/actions/ActionSummaryCard.tsx',
    'src/renderer/features/actions/action-draft.ts',
    'src/renderer/features/agents/chat/rich/ChatImages.tsx',
    'src/renderer/features/agents/chat/rich/FileChips.tsx',
    'src/renderer/features/agents/chat/rich/MediaCards.tsx',
    'src/renderer/features/agents/chat/rich/RichLinks.tsx',
    'src/renderer/features/agents/chat/rich/link-tokens.ts',
    'src/renderer/features/agents/chat/rich/markdown-images.ts',
    'src/renderer/features/agents/chat/rich/media-cards.ts',
    'src/renderer/features/agents/chat/rich/pdf-document.ts',
    'src/renderer/features/agents/pane/AgentPaneToolbar.tsx',
    'src/renderer/features/agents/pane/useNarrow.ts',
    'src/renderer/features/agents/review/ChangesReview.tsx',
    'src/renderer/features/agents/review/review-git.ts',
    'src/renderer/features/agents/review/useAgentReview.ts',
    'src/renderer/features/agents/states/HeadlessRunFinished.tsx',
    'src/renderer/features/agents/states/useDiffStats.ts',
    'src/renderer/features/agents/states/useLastSession.ts',
    'src/renderer/features/agents/states/useRunTranscript.ts',
    'src/renderer/features/agents/helpers/ConnectionGuidanceEditor.tsx',
    'src/renderer/features/agents/helpers/ConnectionOpenAction.tsx',
    'src/renderer/features/agents/helpers/ConnectionPicker.tsx',
    'src/renderer/features/agents/helpers/ConnectionSourcesDialog.tsx',
    'src/renderer/features/agents/helpers/DisposeHelperDialog.tsx',
    'src/renderer/features/agents/helpers/HelpersCard.tsx',
    'src/renderer/features/agents/helpers/TurnOffOrchestrationDialog.tsx',
    'src/renderer/features/agents/helpers/connection-target-navigation.ts',
    'src/renderer/features/agents/helpers/orchestration-hooks.ts',
    'src/renderer/features/agents/settings/AutoRoutingSection.tsx',
    'src/renderer/features/agents/settings/confirmedWrite.ts',
    'src/renderer/features/agents/settings/useInstructionsSettings.ts',
    'src/renderer/features/agents/settings/useLaunchWrapper.ts',
    'src/renderer/features/agents/settings/useQuickDefaults.ts',
    'src/renderer/features/agents/settings/useRuntimeSettings.ts',
    'src/renderer/features/agents/settings/useSaveBar.ts',
    'src/renderer/features/command-palette/use-command-source.ts',
    'src/main/services/canvas-layout/canvas-layout.ts',
    'src/main/services/canvas-layout/elk-layout.ts',
    'src/main/services/group-project-notice-ledger/durability.ts',
    'src/main/services/group-project-notice-ledger/pages.ts',
  ])('lints representative real file in newly enforced tree without catch-rule errors: %s', async file => {
    const [result] = await eslint.lintFiles([path.join(root, file)]);
    expect(result.fatalErrorCount).toBe(0);
    expect(result.messages.filter(message => message.ruleId === ruleId)).toEqual([]);
  });
});
