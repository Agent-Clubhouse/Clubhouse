import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import importX from 'eslint-plugin-import-x';
import { catchMustReport } from './eslint-rules/catch-must-report.mjs';
import { noE2eWaitForTimeout, loadE2eWaitForTimeoutBaseline } from './eslint-rules/no-e2e-wait-for-timeout.mjs';
import { noHelperCopies } from './eslint-rules/no-helper-copies.mjs';
import { noMessageLiteralMatch, loadMessageLiteralMatchBaseline } from './eslint-rules/no-message-literal-match.mjs';
import { noProviderIdComparison, loadProviderIdComparisonBaseline, PROVIDER_ID_COMPARISON_FILES, PROVIDER_ID_COMPARISON_IGNORES } from './eslint-rules/no-provider-id-comparison.mjs';
import { noProductionSourceRead, loadSourceReadBaseline, sourceReadInventoryHash } from './eslint-rules/no-production-source-read.mjs';
import { noUnitTestLiteralSleep, loadUnitTestLiteralSleepBaseline, unitTestLiteralSleepBaselineScopes } from './eslint-rules/no-unit-test-literal-sleep.mjs';
import { requireDisableDescription } from './eslint-rules/require-disable-description.mjs';
import { requireUnitTestTimeoutReason, loadUnitTestTimeoutReasonBaseline } from './eslint-rules/require-unit-test-timeout-reason.mjs';
import { stateWriteCatch } from './eslint-rules/state-write-catch.mjs';
import { annexRequestBoundary } from './eslint-rules/annex-request-boundary.mjs';
import { wsHandlerSafeSend } from './eslint-rules/ws-handler-safe-send.mjs';
import { VOICE_ARBITER_FORBIDDEN_IMPORT_REGEX, VOICE_CONSENT_ARBITER, VOICE_FORBIDDEN_CALLS, VOICE_FORBIDDEN_IMPORT_REGEX } from './eslint-rules/voice-approval-boundary.mjs';

const builtinHostImportAllowlist = new Set([
  'src/renderer/plugins/builtin/browser/BrowserCanvasWidget.tsx',
  'src/renderer/plugins/builtin/canvas/AgentCanvasView.tsx',
  'src/renderer/plugins/builtin/canvas/CanvasView.tsx',
  // Split out of CanvasView and CanvasControls; same Tooltip import.
  'src/renderer/plugins/builtin/canvas/canvas-buttons.tsx',
  'src/renderer/plugins/builtin/canvas/CanvasWorkspace.tsx',
  'src/renderer/plugins/builtin/canvas/CanvasContextMenu.tsx',
  // Adapts the shared file tree in features/files (#5458).
  'src/renderer/plugins/builtin/canvas/CanvasFileTree.tsx',
  'src/renderer/plugins/builtin/canvas/ZoomedViewOverlay.tsx',
  'src/renderer/plugins/builtin/canvas/CanvasSearch.tsx',
  'src/renderer/plugins/builtin/canvas/CanvasControls.tsx',
  'src/renderer/plugins/builtin/canvas/CanvasTabBar.tsx',
  'src/renderer/plugins/builtin/canvas/LinkDropdown.tsx',
  'src/renderer/plugins/builtin/canvas/WireConfigPopover.tsx',
  'src/renderer/plugins/builtin/canvas/PendingWidgetPlaceholder.tsx',
  'src/renderer/plugins/builtin/canvas/ResizableSidebar.tsx',
  'src/renderer/plugins/builtin/canvas/WireOverlay.tsx',
  'src/renderer/plugins/builtin/canvas/WireToolPermissionsDialog.tsx',
  'src/renderer/plugins/builtin/canvas/WireInstructionsDialog.tsx',
  'src/renderer/plugins/builtin/canvas/WidgetPicker.tsx',
  'src/renderer/plugins/builtin/canvas/ZoneDeleteDialog.tsx',
  // Same Modal/Button imports as ZoneDeleteDialog (#4467).
  'src/renderer/plugins/builtin/canvas/CanvasDeleteDialog.tsx',
  // The header button four cards had their own copy of.
  'src/renderer/plugins/builtin/canvas/CardToolbarButton.tsx',
  'src/renderer/plugins/builtin/canvas/ZoneCard.tsx',
  'src/renderer/plugins/builtin/canvas/canvas-card-status.ts',
  'src/renderer/plugins/builtin/canvas/canvas-store.ts',
  'src/renderer/plugins/builtin/canvas/canvas-sync.ts',
  'src/renderer/plugins/builtin/canvas/main.ts',
  'src/renderer/plugins/builtin/canvas/useViewportControls.ts',
  'src/renderer/plugins/builtin/canvas/useWiring.ts',
  // Split out of main.ts / canvas-store.ts; same McpBindingEntry type import.
  'src/renderer/plugins/builtin/canvas/wire-binding.ts',
  'src/renderer/plugins/builtin/canvas/canvas-bindings.ts',
  'src/renderer/plugins/builtin/canvas/canvas-deleted-copies.ts',
  'src/renderer/plugins/builtin/canvas/canvas-store-state.ts',
  'src/renderer/plugins/builtin/canvas/wire-reconcile.ts',
  'src/renderer/plugins/builtin/canvas/wire-render-contract.ts',
  // Split out of canvas-store.ts; same mcpBindingStore and remoteProjectStore imports.
  'src/renderer/plugins/builtin/canvas/canvas-store-editing.ts',
  'src/renderer/plugins/builtin/files/FileViewerCanvasWidget.tsx',
  'src/renderer/plugins/builtin/files/MermaidDiagram.ts',
  'src/renderer/plugins/builtin/files/MonacoEditor.ts',
  // Split out of the four Monaco editors; same themeStore import.
  'src/renderer/plugins/builtin/files/monaco-surface.tsx',
  'src/renderer/plugins/builtin/git/GitCanvasWidget.tsx',
  'src/renderer/plugins/builtin/git/remote-git.ts',
  'src/renderer/plugins/builtin/group-project/GroupProjectCanvasWidget.tsx',
  'src/renderer/plugins/builtin/group-project/GroupProjectPanelSidebar.tsx',
  'src/renderer/plugins/builtin/group-project/main.ts',
  'src/renderer/plugins/builtin/group-project/useGroupProjectContext.ts',
  'src/renderer/plugins/builtin/terminal/TerminalCanvasWidget.tsx',
]);

const builtinImportBoundary = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const filename = context.filename.replaceAll('\\', '/');
    if (!filename.includes('/src/renderer/plugins/builtin/')) return {};
    const relativeFilename = filename.slice(filename.lastIndexOf('src/'));
    if (relativeFilename.endsWith('.test.ts') || relativeFilename.endsWith('.test.tsx')) return {};

    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (
          /(?:^|\/)(?:stores|hooks|features|components)(?:\/|$)/.test(source)
          && !builtinHostImportAllowlist.has(relativeFilename)
        ) {
          context.report({
            node,
            message: 'Builtin plugins may not import host internals outside the documented allowlist.',
          });
        }
      },
    };
  },
};

const clubhouseTelemetryPlugin = { rules: { 'catch-must-report': catchMustReport } };
const clubhouseStatePlugin = { rules: { 'state-write-catch': stateWriteCatch } };

export default tseslint.config(
  {
    ignores: [
      '.webpack/**',
      'out/**',
      'dist/**',
      'node_modules/**',
      'recovery/**',
      '.clubhouse/agents/**/.webpack/**',
      '.clubhouse/agents/**/out/**',
      '.clubhouse/agents/**/dist/**',
      '.clubhouse/agents/**/node_modules/**',
      // Vendored output of `codex app-server generate-ts`; see scripts/generate-codex-app-server-types.mjs.
      'src/main/orchestrators/adapters/codex-protocol/generated/**',
      'src/main/orchestrators/adapters/codex-protocol/generated-meta.ts',
      // Generated by scripts/sync-builtin-text.mjs from builder exports.
      'src/main/services/managed-agents/builtin-text/index.ts',
      // Vendored Framebriar SDK, pinned in VENDORED.json; see scripts/vendor-framebriar.mjs.
      'src/main/vendor/framebriar/**',
    ],
  },
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { 'clubhouse-comments': { rules: { 'require-disable-description': requireDisableDescription } } },
    rules: { 'clubhouse-comments/require-disable-description': 'error' },
  },
  {
    plugins: {
      'import-x': importX,
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/ban-ts-comment': ['error', {
        'ts-expect-error': 'allow-with-description',
        'ts-ignore': true,
        'ts-nocheck': true,
        minimumDescriptionLength: 10,
      }],
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        destructuredArrayIgnorePattern: '^_',
      }],
      'no-empty': 'off',
      'prefer-const': 'warn',
    },
    languageOptions: {
      globals: {
        // Browser
        window: 'readonly',
        document: 'readonly',
        navigator: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        requestAnimationFrame: 'readonly',
        cancelAnimationFrame: 'readonly',
        fetch: 'readonly',
        URL: 'readonly',
        HTMLElement: 'readonly',
        HTMLDivElement: 'readonly',
        HTMLInputElement: 'readonly',
        HTMLTextAreaElement: 'readonly',
        HTMLSelectElement: 'readonly',
        HTMLButtonElement: 'readonly',
        Element: 'readonly',
        Event: 'readonly',
        KeyboardEvent: 'readonly',
        MouseEvent: 'readonly',
        MutationObserver: 'readonly',
        ResizeObserver: 'readonly',
        IntersectionObserver: 'readonly',
        FileReader: 'readonly',
        Blob: 'readonly',
        AbortController: 'readonly',
        // Node
        process: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        module: 'readonly',
        require: 'readonly',
        exports: 'readonly',
        global: 'readonly',
        Buffer: 'readonly',
      },
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}', '**/*.spec.{ts,tsx}', '**/*.qa.ts', '**/__fixtures__/**', '**/__tests__/**'],
    rules: {
      'no-warning-comments': ['error', { terms: ['todo', 'fixme', 'hack', 'xxx'], location: 'start' }],
    },
  },
  {
    files: ['src/renderer/plugins/builtin/**/*.{ts,tsx}'],
    plugins: { clubhouse: { rules: { 'builtin-import-boundary': builtinImportBoundary } } },
    rules: { 'clubhouse/builtin-import-boundary': 'error' },
  },
  {
    files: ['src/main/services/annex-server.ts'],
    plugins: { 'clubhouse-annex': { rules: { 'ws-handler-safe-send': wsHandlerSafeSend } } },
    rules: { 'clubhouse-annex/ws-handler-safe-send': 'error' },
  },
  {
    // A separate rule preserves the global no-restricted-imports restrictions.
    // All value import forms must go through annex-request.ts (#4406, #5698).
    files: ['src/main/services/annex-client*.ts', 'src/main/services/annex-*-client.ts', 'src/main/services/annex-{host,parity}-call.ts',
      'src/main/services/annex-{discovery,remote-terminals,satellite-link,stream-canvases}.ts', 'src/main/services/annex-startup-probe.ts'],
    ignores: ['**/*.test.ts'],
    plugins: { 'clubhouse-annex': { rules: { 'annex-request-boundary': annexRequestBoundary } } },
    rules: { 'clubhouse-annex/annex-request-boundary': 'error' },
  },
  {
    files: [
      '**/*.test.ts',
      '**/*.test.tsx',
      '**/*.spec.ts',
      '**/*.spec.tsx',
      'test/**/*.ts',
    ],
    plugins: { 'clubhouse-tests': { rules: { 'no-production-source-read': noProductionSourceRead } } },
    rules: {
      'clubhouse-tests/no-production-source-read': ['error', { baseline: loadSourceReadBaseline(), productionInventoryHash: sourceReadInventoryHash() }],
    },
  },
  {
    // Vitest unit-test files only (vitest.config.ts projects); not e2e/, helpers or production.
    files: ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts', 'test/**/*.test.ts'],
    plugins: { 'clubhouse-unit-sleeps': { rules: { 'no-literal-promise-sleep': noUnitTestLiteralSleep } } },
    rules: {
      'clubhouse-unit-sleeps/no-literal-promise-sleep': ['error', { baseline: {} }],
    },
  },
  // Each baselined file's resolved options carry only its own allowance, so a row edit
  // invalidates only that file's warm ESLint result (#4524). Absent rows stay at zero.
  ...unitTestLiteralSleepBaselineScopes(loadUnitTestLiteralSleepBaseline()).map(({ files, baseline }) => ({
    files,
    rules: { 'clubhouse-unit-sleeps/no-literal-promise-sleep': ['error', { baseline }] },
  })),
  {
    // A numeric test timeout says why (#4529). Same unit-test files as above;
    // existing unexplained ones are counted per file.
    files: ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts', 'test/**/*.test.ts'],
    plugins: { 'clubhouse-unit-timeouts': { rules: { 'require-timeout-reason': requireUnitTestTimeoutReason } } },
    rules: {
      'clubhouse-unit-timeouts/require-timeout-reason': ['error', { baseline: loadUnitTestTimeoutReasonBaseline() }],
    },
  },
  {
    files: ['e2e/**/*.{js,cjs,mjs,jsx,ts,tsx,cts,mts}'],
    plugins: { 'clubhouse-e2e': { rules: { 'no-wait-for-timeout': noE2eWaitForTimeout } } },
    rules: {
      'clubhouse-e2e/no-wait-for-timeout': ['error', { baseline: loadE2eWaitForTimeoutBaseline() }],
    },
  },
  {
    files: ['src/**/*.tsx', 'src/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXAttribute[name.name='className'][value.value=/\\bz-modal\\b/]",
          message: 'Use <Modal> from src/renderer/components/Modal.tsx instead of a bespoke fixed overlay with z-modal.',
        },
        {
          selector: "JSXAttribute[name.name='className'][value.value=/text-\\[10px\\]/]",
          message: 'Use text-xs (12px) instead of text-[10px] — WCAG minimum font-size requirement.',
        },
      ],
    },
  },
  {
    // Swallowed errors must reach telemetry (telemetry spec §12.4). Warn on the
    // remaining legacy feature/service trees; enforce as error in clean UI and
    // service subtrees (below).
    // src/main/telemetry and src/renderer/telemetry are outside both lists on
    // purpose: the pipeline can't report its own failures into itself.
    files: ['src/renderer/features/**/*.{ts,tsx}', 'src/main/services/**/*.ts'],
    ignores: ['**/*.test.ts', '**/*.test.tsx'],
    plugins: { 'clubhouse-telemetry': clubhouseTelemetryPlugin },
    rules: { 'clubhouse-telemetry/catch-must-report': 'warn' },
  },
  {
    files: [
      'src/renderer/utils/**/*.{ts,tsx}',
      'src/renderer/hooks/**/*.{ts,tsx}',
      'src/renderer/chrome/**/*.{ts,tsx}',
      'src/renderer/components/**/*.{ts,tsx}',
      'src/renderer/panels/**/*.{ts,tsx}',
      'src/renderer/stores/**/*.{ts,tsx}',
      'src/renderer/services/**/*.{ts,tsx}',
      'src/renderer/sync/**/*.{ts,tsx}',
      'src/renderer/themes/**/*.{ts,tsx}',
      'src/renderer/types/**/*.{ts,tsx}',
      // Top-level renderer files only (single `*`): not src/renderer/telemetry or src/renderer/plugins.
      'src/renderer/*.{ts,tsx}',
      'src/renderer/plugins/**/*.{ts,tsx}',
      'src/renderer/features/dispatcher/**/*.{ts,tsx}',
      'src/renderer/features/command-palette/**/*.{ts,tsx}',
      'src/renderer/features/welcome-tour/**/*.{ts,tsx}',
      'src/renderer/features/scribe/**/*.{ts,tsx}',
      'src/renderer/features/help/**/*.{ts,tsx}',
      'src/renderer/features/managed/**/*.{ts,tsx}',
      'src/renderer/features/annex/**/*.{ts,tsx}',
      'src/renderer/features/skills/**/*.{ts,tsx}',
      'src/renderer/features/feedback/**/*.{ts,tsx}',
      'src/renderer/features/app/**/*.{ts,tsx}',
      'src/renderer/features/remote/**/*.{ts,tsx}',
      'src/renderer/features/plugins/**/*.{ts,tsx}',
      'src/renderer/features/popout/**/*.{ts,tsx}',
      'src/renderer/features/projects/**/*.{ts,tsx}',
      'src/renderer/features/group-projects/**/*.{ts,tsx}',
      'src/renderer/features/terminal/**/*.{ts,tsx}',
      'src/renderer/features/files/**/*.{ts,tsx}',
      'src/renderer/features/remote-mcp/**/*.{ts,tsx}',
      'src/renderer/features/agents/**/*.{ts,tsx}',
      'src/renderer/features/settings/**/*.{ts,tsx}',
      'src/main/chat/**/*.ts',
      'src/main/ipc/**/*.ts',
      'src/main/orchestrators/**/*.ts',
      // Root service files by tail domain prefix (#4524; single `*`: not subfolders, not a bare prefix.ts).
      'src/main/services/agents-*.ts',
      'src/main/services/chat-*.ts',
      'src/main/services/clipboard-*.ts',
      'src/main/services/config-*.ts',
      'src/main/services/display-*.ts',
      'src/main/services/file-*.ts',
      'src/main/services/fs-*.ts',
      'src/main/services/host-*.ts',
      'src/main/services/human-*.ts',
      'src/main/services/instruction-*.ts',
      'src/main/services/jsonl-*.ts',
      'src/main/services/notification-*.ts',
      'src/main/services/orchestrator-*.ts',
      'src/main/services/protocol-*.ts',
      'src/main/services/safe-*.ts',
      'src/main/services/save-*.ts',
      'src/main/services/selected-*.ts',
      'src/main/services/startup-*.ts',
      'src/main/services/telemetry-*.ts',
      'src/main/services/terminal-*.ts',
      'src/main/services/actions/**/*.ts',
      'src/main/services/agent-runtime/**/*.ts',
      'src/main/services/asset-catalog/**/*.ts',
      'src/main/services/canvas-layout/**/*.ts',
      'src/main/services/clubhouse-mcp/**/*.ts',
      'src/main/services/dispatcher/**/*.ts',
      'src/main/services/framebriar/**/*.ts',
      'src/main/services/group-project-notice-ledger/**/*.ts',
      'src/main/services/helper-ownership/**/*.ts',
      'src/main/services/managed-agents/**/*.ts',
      // Root service files by domain prefix (#4524; single `*`: not subfolders such as dispatcher/ or remote-mcp/).
      'src/main/services/dispatcher-*.ts',
      'src/main/services/durable-*.ts',
      'src/main/services/icon-*.ts',
      'src/main/services/managed-*.ts',
      'src/main/services/project-*.ts',
      'src/main/services/remote-*.ts',
      'src/main/services/project-import/**/*.ts',
      'src/main/services/remote-mcp/**/*.ts',
      'src/main/services/scribe/**/*.ts',
      'src/main/services/voice/**/*.ts',
      // Annex root service files i-z (#4524; single `*`: not subfolders). annex-[a-h]*.ts is promoted separately.
      'src/main/services/annex-[i-z]*.ts',
      // Root service files by domain prefix (single `*`: not subfolders such as clubhouse-mcp/).
      'src/main/services/auto-*.ts',
      'src/main/services/clubhouse-*.ts',
      'src/main/services/hook-*.ts',
      'src/main/services/marketplace-*.ts',
      'src/main/services/pty-*.ts',
      'src/main/services/restart-*.ts',
      'src/main/services/search-*.ts',
      'src/main/services/settings-*.ts',
      // Root service files by domain prefix (single `*`: not subfolders such as group-project-notice-ledger/).
      'src/main/services/git-*.ts',
      'src/main/services/group-project-*.ts',
      'src/main/services/handoff-*.ts',
      'src/main/services/plugin-*.ts',
      // Root service files by domain prefix (#4524; single `*`: not subfolders such as canvas-layout/, and not a bare prefix.ts).
      'src/main/services/app-*.ts',
      'src/main/services/canvas-*.ts',
      'src/main/services/connection-*.ts',
      'src/main/services/grant-*.ts',
      'src/main/services/headless-*.ts',
      'src/main/services/html-*.ts',
      'src/main/services/mobile-*.ts',
      'src/main/services/provider-*.ts',
      'src/main/services/quota-*.ts',
      'src/main/services/read-*.ts',
      'src/main/services/session-*.ts',
      'src/main/services/update-*.ts',
      'src/main/services/usage-*.ts',
      // Root Annex service files annex-a* .. annex-h* (#4524; single `*`: not subfolders, and not annex-i* .. annex-z*).
      'src/main/services/annex-[a-h]*.ts',
      'src/main/util/**/*.ts',
      // Top-level main files only (single `*`): not src/main/telemetry or the rest of src/main/services.
      'src/main/*.ts',
      'src/preload/**/*.ts',
      'src/shared/**/*.ts',
    ],
    // src/shared/telemetry is the pipeline itself, like src/main/telemetry.
    ignores: ['**/*.test.ts', '**/*.test.tsx', 'src/shared/telemetry/**'],
    plugins: { 'clubhouse-telemetry': clubhouseTelemetryPlugin },
    rules: { 'clubhouse-telemetry/catch-must-report': 'error' },
  },
  {
    // Clean files with verified direct filesystem-write catches (#4524 Part A
    // step 5): a failed persistent write must be logged, reported or
    // rethrown, enforced separately from catch-must-report.
    files: [
      'src/main/services/auto-update-service.ts',
      'src/main/services/dispatcher/dispatcher-memory-migration.ts',
      'src/main/services/dispatcher/dispatcher-memory.ts',
      'src/main/services/dispatcher/dispatcher-news.ts',
      'src/main/services/plugin-storage.ts',
    ],
    plugins: { 'clubhouse-state': clubhouseStatePlugin },
    rules: { 'clubhouse-state/state-write-catch': 'error' },
  },
  {
    // Outcomes are not decided by matching error text (#4524 Part B step 3).
    // A separate rule, not no-restricted-syntax: a second block for that rule
    // would replace the selectors above. Existing matches are counted per file.
    files: ['src/main/**/*.ts'],
    ignores: ['**/*.test.ts', '**/*.spec.ts', '**/*.qa.ts', '**/__fixtures__/**', '**/__tests__/**'],
    plugins: { 'clubhouse-errors': { rules: { 'no-message-literal-match': noMessageLiteralMatch } } },
    rules: {
      'clubhouse-errors/no-message-literal-match': ['error', { baseline: loadMessageLiteralMatchBaseline() }],
    },
  },
  {
    // Fixtures keep what older versions had, and voice code imports only what test/voice-approval-boundary.test.ts lists.
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['src/shared/records.ts', 'src/shared/error-text.ts', '**/*.test.ts', '**/*.test.tsx', '**/*.fixture.ts', '**/__fixtures__/**', 'src/main/services/voice/**'],
    plugins: { 'clubhouse-helpers': { rules: { 'no-helper-copies': noHelperCopies } } },
    rules: { 'clubhouse-helpers/no-helper-copies': 'error' },
  },
  {
    // Behaviour comes from ProviderDescriptor or OrchestratorProvider, not from
    // comparing CLI ids (#5489). Existing comparisons are counted per file.
    files: PROVIDER_ID_COMPARISON_FILES,
    ignores: PROVIDER_ID_COMPARISON_IGNORES,
    plugins: { 'clubhouse-providers': { rules: { 'no-provider-id-comparison': noProviderIdComparison } } },
    rules: {
      'clubhouse-providers/no-provider-id-comparison': ['error', { baseline: loadProviderIdComparisonBaseline() }],
    },
  },
  {
    // Telemetry attributes go through the typed registry (src/shared/telemetry/
    // attributes.ts); nobody outside the telemetry modules may reach the OTel
    // API and call span.setAttribute('cwd', ...) directly (spec §5.1).
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['src/main/telemetry/**', 'src/renderer/telemetry/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@opentelemetry/*', '@azure/monitor-opentelemetry-exporter'],
              message: 'Use tel/ATTR from src/main/telemetry instead of the OpenTelemetry API directly.',
            },
          ],
        },
      ],
    },
  },
  {
    // Experimental voice never answers an approval or a Needs-you item: only a
    // person's click does. Code under src/main/services/voice can't import an
    // approval, grant or permission path, or call a method that answers one.
    // voice-approval-boundary.test.ts checks the same with the import graph.
    // It comes after the OpenTelemetry block and repeats its restriction: a
    // later no-restricted-imports entry replaces an earlier one for the same
    // files, so this block must be last to apply at all.
    // The phone voice broker drives the same voice code from Annex, so the same block holds it.
    files: ['src/main/services/voice/**/*.ts', 'src/main/services/annex-voice-broker.ts'],
    ignores: ['**/*.test.ts', VOICE_CONSENT_ARBITER],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'electron', importNames: ['ipcMain', 'ipcRenderer'], message: 'Voice has no IPC of its own; it cannot reach permission or question answers.' },
          ],
          patterns: [
            {
              regex: VOICE_FORBIDDEN_IMPORT_REGEX,
              message: 'Voice must not reach an approval, grant, permission or question-answer path: only a person answers those.',
            },
            {
              group: ['@opentelemetry/*', '@azure/monitor-opentelemetry-exporter'],
              message: 'Use tel/ATTR from src/main/telemetry instead of the OpenTelemetry API directly.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          // Any use of the name: a call, a method, a destructured binding or an import.
          selector: `Identifier[name=/^(${VOICE_FORBIDDEN_CALLS.join('|')})$/]`,
          message: 'Voice must not answer a permission, question, grant or held message: only a person does.',
        },
        {
          // The same name as a string, e.g. runtime['respondPermission'].
          selector: `Literal[value=/^(${VOICE_FORBIDDEN_CALLS.join('|')})$/]`,
          message: 'Voice must not answer a permission, question, grant or held message: only a person does.',
        },
        {
          // Or as a template, e.g. runtime[`respondPermission`].
          selector: `TemplateElement[value.cooked=/^(${VOICE_FORBIDDEN_CALLS.join('|')})$/]`,
          message: 'Voice must not answer a permission, question, grant or held message: only a person does.',
        },
        {
          // require() would load a module the import rules never see.
          selector: "Identifier[name='require']",
          message: 'Voice imports with import statements only, so the boundary rules can check them.',
        },
        {
          // obj[name], obj[`${a}${b}`] or obj[a + b]: a name built at runtime that the rules above can't see.
          selector: "MemberExpression[computed=true]:not([property.type='Literal'])",
          message: 'Voice reads members by name only: a computed key could spell an answer method the boundary rules cannot see.',
        },
        {
          // The global object reaches anything loaded in the process.
          selector: "Identifier[name=/^(globalThis|global)$/]",
          message: 'Voice does not reach into the global object.',
        },
        {
          selector: `Identifier[name=/^(RESPOND_PERMISSION|ANSWER_QUESTION|RESOLVE_PENDING_PERMISSION)$/]`,
          message: 'Voice must not use the permission or question answer channels.',
        },
      ],
    },
  },
  {
    // The one reviewed exception, voice approvals on a live call: the consent
    // arbiter may import ../voice-approval-gate (and only that). Otherwise it
    // keeps the voice block's rules above word for word, and like it, comes
    // after the OpenTelemetry block.
    files: [VOICE_CONSENT_ARBITER],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'electron', importNames: ['ipcMain', 'ipcRenderer'], message: 'Voice has no IPC of its own; it cannot reach permission or question answers.' },
          ],
          patterns: [
            {
              regex: VOICE_ARBITER_FORBIDDEN_IMPORT_REGEX,
              message: 'Voice must not reach an approval, grant, permission or question-answer path: only a person answers those.',
            },
            {
              group: ['@opentelemetry/*', '@azure/monitor-opentelemetry-exporter'],
              message: 'Use tel/ATTR from src/main/telemetry instead of the OpenTelemetry API directly.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          // Any use of the name: a call, a method, a destructured binding or an import.
          selector: `Identifier[name=/^(${VOICE_FORBIDDEN_CALLS.join('|')})$/]`,
          message: 'Voice must not answer a permission, question, grant or held message: only a person does.',
        },
        {
          // The same name as a string, e.g. runtime['respondPermission'].
          selector: `Literal[value=/^(${VOICE_FORBIDDEN_CALLS.join('|')})$/]`,
          message: 'Voice must not answer a permission, question, grant or held message: only a person does.',
        },
        {
          // Or as a template, e.g. runtime[`respondPermission`].
          selector: `TemplateElement[value.cooked=/^(${VOICE_FORBIDDEN_CALLS.join('|')})$/]`,
          message: 'Voice must not answer a permission, question, grant or held message: only a person does.',
        },
        {
          // require() would load a module the import rules never see.
          selector: "Identifier[name='require']",
          message: 'Voice imports with import statements only, so the boundary rules can check them.',
        },
        {
          // obj[name], obj[`${a}${b}`] or obj[a + b]: a name built at runtime that the rules above can't see.
          selector: "MemberExpression[computed=true]:not([property.type='Literal'])",
          message: 'Voice reads members by name only: a computed key could spell an answer method the boundary rules cannot see.',
        },
        {
          // The global object reaches anything loaded in the process.
          selector: "Identifier[name=/^(globalThis|global)$/]",
          message: 'Voice does not reach into the global object.',
        },
        {
          selector: `Identifier[name=/^(RESPOND_PERMISSION|ANSWER_QUESTION|RESOLVE_PENDING_PERMISSION)$/]`,
          message: 'Voice must not use the permission or question answer channels.',
        },
      ],
    },
  },
  {
    // The phone voice broker keeps the voice block's import rules and, unlike the
    // desktop call, may not import the consent arbiter either: a paired device's
    // call never takes voice approvals. This entry replaces the voice block's
    // no-restricted-imports for the broker, so it repeats it in full; the voice
    // block's no-restricted-syntax rules still apply to the broker.
    files: ['src/main/services/annex-voice-broker.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'electron', importNames: ['ipcMain', 'ipcRenderer'], message: 'Voice has no IPC of its own; it cannot reach permission or question answers.' },
          ],
          patterns: [
            {
              regex: VOICE_FORBIDDEN_IMPORT_REGEX,
              message: 'Voice must not reach an approval, grant, permission or question-answer path: only a person answers those.',
            },
            {
              regex: 'consent-arbiter',
              message: 'A paired device\'s voice call never takes voice approvals: the broker does not use the consent arbiter.',
            },
            {
              group: ['@opentelemetry/*', '@azure/monitor-opentelemetry-exporter'],
              message: 'Use tel/ATTR from src/main/telemetry instead of the OpenTelemetry API directly.',
            },
          ],
        },
      ],
    },
  },
  {
    // The same boundary for the renderer's voice call (the controls, the call
    // screen and its meter): nothing there imports an answer path or names an
    // answer method. Approval cards on the call screen come from the
    // Dispatcher view (VoiceCallApprovals, outside this folder), answered by a
    // click. Renderer code indexes arrays and reaches window, so the
    // main-process rules on computed members and globals don't apply here; the
    // repo-wide className rules are repeated because this block replaces them.
    files: ['src/renderer/features/dispatcher/voice/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts', '**/*.test.tsx', '**/__tests__/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: VOICE_FORBIDDEN_IMPORT_REGEX,
              message: 'Voice must not reach an approval, grant, permission or question-answer path: only a person answers those.',
            },
            {
              group: ['@opentelemetry/*', '@azure/monitor-opentelemetry-exporter'],
              message: 'Use tel/ATTR from src/main/telemetry instead of the OpenTelemetry API directly.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: `Identifier[name=/^(${VOICE_FORBIDDEN_CALLS.join('|')})$/]`,
          message: 'Voice must not answer a permission, question, grant or held message: only a person does.',
        },
        {
          selector: `Literal[value=/^(${VOICE_FORBIDDEN_CALLS.join('|')})$/]`,
          message: 'Voice must not answer a permission, question, grant or held message: only a person does.',
        },
        {
          selector: `TemplateElement[value.cooked=/^(${VOICE_FORBIDDEN_CALLS.join('|')})$/]`,
          message: 'Voice must not answer a permission, question, grant or held message: only a person does.',
        },
        {
          selector: `Identifier[name=/^(RESPOND_PERMISSION|ANSWER_QUESTION|RESOLVE_PENDING_PERMISSION)$/]`,
          message: 'Voice must not use the permission or question answer channels.',
        },
        {
          selector: "JSXAttribute[name.name='className'][value.value=/\\bz-modal\\b/]",
          message: 'Use <Modal> from src/renderer/components/Modal.tsx instead of a bespoke fixed overlay with z-modal.',
        },
        {
          selector: "JSXAttribute[name.name='className'][value.value=/text-\\[10px\\]/]",
          message: 'Use text-xs (12px) instead of text-[10px] — WCAG minimum font-size requirement.',
        },
      ],
    },
  },
  {
    files: ['src/renderer/features/actions/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts', '**/*.test.tsx'],
    plugins: { 'clubhouse-telemetry': clubhouseTelemetryPlugin },
    rules: { 'clubhouse-telemetry/catch-must-report': 'error' },
  },
);
