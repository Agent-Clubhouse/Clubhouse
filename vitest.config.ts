import { configDefaults, defineConfig, Plugin } from 'vitest/config';
import * as path from 'path';
import * as fs from 'fs';

/** Vite plugin that loads .md files as raw strings (matching Webpack's asset/source). */
function rawMarkdown(): Plugin {
  return {
    name: 'raw-markdown',
    transform(_code, id) {
      if (id.endsWith('.md')) {
        const content = fs.readFileSync(id, 'utf-8');
        return { code: `export default ${JSON.stringify(content)};`, map: null };
      }
    },
  };
}

const sharedTestConfig = {
  globals: true as const,
  mockReset: true,
  restoreMocks: true,
  // Same on every platform. Real-fs and real-git tests and their hooks run
  // just past the 5s/10s defaults on hosted Windows runners; a real hang
  // still fails.
  testTimeout: 15_000,
  hookTimeout: 30_000,
};

// Resolve the Azure exporter to its CommonJS build, as webpack does for the
// main bundle. destinations/azure.ts reaches the exporter's internal
// ConfigurationManager by file path; both must share one module instance.
const azureExporterAlias = {
  '@azure/monitor-opentelemetry-exporter': path.resolve(
    __dirname,
    'node_modules/@azure/monitor-opentelemetry-exporter/dist/commonjs/index.js',
  ),
};

const aliases = {
  ...azureExporterAlias,
  electron: path.resolve(__dirname, 'src/__mocks__/electron.ts'),
  'monaco-editor': path.resolve(__dirname, 'src/__mocks__/monaco-editor.ts'),
  ws: path.resolve(__dirname, 'src/__mocks__/ws.ts'),
};

/** Integration tests need the real `ws` module (e.g. protocol-client tests). */
const integrationAliases = {
  electron: path.resolve(__dirname, 'src/__mocks__/electron.ts'),
  'monaco-editor': path.resolve(__dirname, 'src/__mocks__/monaco-editor.ts'),
};

// Explicit modes partition files, independently of the host platform. The default
// selection is unchanged; Validate chooses these modes only for Windows units.
// Balanced from 6 green main Validate runs (47567463002..47576168246, #4526):
// the 5 original isolated suites plus the 13 remaining main-project suites >=30s
// median in Windows shard 2/2, distributed across transfer and producer (9 each).
// Cohesive real-git suites under src/main/ are classified into the named `io`
// project (#4526) while keeping main's exact aliases, setupFiles and timeouts.
// So are the whole-file real-socket suites listed once in
// scripts/ci/io-socket-suites.json; the unit-suite guard and the slow-file report
// read the same file.
export const ioSocketFiles: string[] = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, 'scripts/ci/io-socket-suites.json'), 'utf-8'),
).files;
export const ioProjectInclude = ['src/main/**/*.git.test.ts', ...ioSocketFiles];
export const rendererNodeFiles: string[] = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, 'scripts/ci/renderer-node-suites.json'), 'utf-8'),
).files;

const heavyTransferMainFiles = [
  'src/main/services/annex-agent-calls.test.ts',
  'src/main/services/framebriar/feedback-service.sdk.test.ts',
  'src/main/services/group-project-network-authors.sim.test.ts',
  'src/main/services/group-project-network-catch-up.sim.test.ts',
  'src/main/services/group-project-network-copies.sim.test.ts',
  'src/main/services/group-project-network-outbox.sim.test.ts',
  'src/main/services/group-project-network-write-authority.sim.test.ts',
  'src/main/services/group-project-network.sim.test.ts',
];
const heavyTransferIoFiles = [
  'src/main/services/agent-runtime/checkpoints.git.test.ts',
  'src/main/services/handoff-apply-recovery.git.test.ts',
  'src/main/services/handoff-apply.git.test.ts',
  'src/main/services/handoff-host-transfer.git.test.ts',
  'src/main/services/handoff-preparations.git.test.ts',
  'src/main/services/handoff-snapshot.git.test.ts',
  'src/main/services/read-only-repository-changes.git.test.ts',
];
const heavyProducerMainFiles = [
  'src/main/services/annex-server.test.ts',
  'src/main/services/clubhouse-mcp/tools/project-import-tools.test.ts',
  'src/main/services/git-service.branch.test.ts',
  'src/main/services/project-import/service.test.ts',
];
const heavyProducerIoFiles = [
  'src/main/services/git-watcher.git.test.ts',
  'src/main/services/handoff-git-bundle.git.test.ts',
  'src/main/services/handoff-git-receive-quarantine.git.test.ts',
  'src/main/services/handoff-git-receive.git.test.ts',
  'src/main/services/handoff-transfer-integration.git.test.ts',
];
const heavyProducerIntegrationFiles = [
  'test/annex-v2/handoff-producer-admission-continuity.test.ts',
  'test/annex-v2/handoff-producer-admission-persistence.test.ts',
  'test/annex-v2/handoff-producer-admission-verification.test.ts',
  'test/annex-v2/handoff-producer-admission.test.ts',
];

export const createUnitTestConfig = (mode = 'test') => defineConfig({
  plugins: [rawMarkdown()],
  test: {
    ...sharedTestConfig,
    globalSetup: ['./test/global-setup.ts', './test/app-paths-global-setup.ts'],
    // Coverage runs only when `--coverage` is passed (nightly Linux Validate, #4530).
    // No thresholds are declared until real merged floors are observed from scheduled runs.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*.spec.{ts,tsx}',
        'src/**/*.qa.ts',
        'src/**/*.d.ts',
        'src/**/__mocks__/**',
        'src/**/__fixtures__/**',
        'src/**/__test-utils__/**',
        'src/**/__tests__/**',
      ],
    },
    projects: [
      {
        extends: false as const,
        plugins: [rawMarkdown()],
        test: {
          name: 'main',
          ...sharedTestConfig,
          include: mode === 'unit-heavy-transfer' ? heavyTransferMainFiles
            : mode === 'unit-heavy-producer' ? heavyProducerMainFiles : ['src/main/**/*.test.ts', 'scripts/**/*.test.ts'],
          exclude: [
            ...configDefaults.exclude,
            ...(mode === 'unit-heavy-transfer' || mode === 'unit-heavy-producer' ? [] : ioProjectInclude),
            ...(mode === 'unit-pool' ? [...heavyTransferMainFiles, ...heavyProducerMainFiles] : []),
          ],
          setupFiles: ['./test/standard-runtime-boundary.ts'],
          environment: 'node',
        },
        resolve: { alias: aliases },
      },
      {
        extends: false as const,
        plugins: [rawMarkdown()],
        test: {
          name: 'io',
          ...sharedTestConfig,
          include: mode === 'unit-heavy-transfer' ? heavyTransferIoFiles
            : mode === 'unit-heavy-producer' ? heavyProducerIoFiles : ioProjectInclude,
          exclude: [...configDefaults.exclude, ...(mode === 'unit-pool' ? [...heavyTransferIoFiles, ...heavyProducerIoFiles] : [])],
          setupFiles: ['./test/standard-runtime-boundary.ts'],
          environment: 'node',
        },
        resolve: { alias: aliases },
      },
      {
        extends: false as const,
        plugins: [rawMarkdown()],
        test: {
          name: 'renderer',
          ...sharedTestConfig,
          include: ['src/renderer/**/*.test.{ts,tsx}'],
          exclude: [...configDefaults.exclude, ...rendererNodeFiles],
          environment: 'jsdom',
          setupFiles: ['./test/setup-renderer.ts'],
        },
        resolve: { alias: aliases },
      },
      {
        extends: false as const,
        plugins: [rawMarkdown()],
        test: {
          name: 'renderer-node',
          ...sharedTestConfig,
          include: rendererNodeFiles,
          environment: 'node',
          setupFiles: ['./test/setup-renderer-node.ts'],
        },
        resolve: { alias: aliases },
      },
      {
        extends: false as const,
        plugins: [rawMarkdown()],
        test: {
          name: 'shared',
          ...sharedTestConfig,
          include: ['src/shared/**/*.test.ts'],
          environment: 'node',
        },
        resolve: { alias: aliases },
      },
      {
        extends: false as const,
        plugins: [rawMarkdown()],
        test: {
          name: 'preload',
          ...sharedTestConfig,
          include: ['src/preload/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        extends: false as const,
        plugins: [rawMarkdown()],
        test: {
          name: 'integration',
          ...sharedTestConfig,
          include: mode === 'unit-heavy-producer' ? heavyProducerIntegrationFiles : ['test/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...(mode === 'unit-pool' ? heavyProducerIntegrationFiles : [])],
          environment: 'node',
        },
        resolve: { alias: integrationAliases },
      },
    ].filter(project => mode === 'unit-heavy-transfer' ? ['main', 'io'].includes(project.test.name)
      : mode === 'unit-heavy-producer' ? ['main', 'io', 'integration'].includes(project.test.name) : true),
  },
  resolve: { alias: aliases },
});

// Keep the standard config directly inspectable by the runtime-QA discovery guard.
export default createUnitTestConfig();
