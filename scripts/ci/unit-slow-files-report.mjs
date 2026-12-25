#!/usr/bin/env node
// Nightly slow unit-file reporting helper (#4526).
// Reads existing Vitest JUnit XML outputs (single-job or multi-artifact run
// directories), groups by OS and Vitest project, treats missing/malformed data,
// failures, duplicates and retries honestly, and writes a Markdown summary.
// Non-gating: vitest.config.ts currently classifies only the cohesive real-git
// family (src/main/**/*.git.test.ts) and the listed real-socket suites
// (scripts/ci/io-socket-suites.json) into `io` (partial classification), so the
// #4526 non-io >30s fail threshold remains explicitly deferred (report-only).

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_TOP = 30;
export const DEFAULT_SLOW_THRESHOLD_SEC = 30;
export const DEFAULT_FLOOR_THRESHOLD_SEC = 120;

const IO_SOCKET_FILES = new Set(JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'io-socket-suites.json'), 'utf8')).files);
const RENDERER_NODE_FILES = new Set(JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'renderer-node-suites.json'), 'utf8')).files);

export const PROJECT_ORDER = ['main', 'io', 'renderer', 'renderer-node', 'shared', 'preload', 'integration', 'unknown'];
export const OS_ORDER = ['ubuntu-latest', 'windows-latest', 'macos-latest'];

const UNIT_ARTIFACT_PATTERN = /^test-results-((?:ubuntu|windows|macos)-[a-z0-9.]+)-(?:heavy-([a-z0-9._-]+)|(\d+)|(.+))$/i;

/** @param {string} value */
export function unescapeXml(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** @param {string} rawAttributes @returns {Record<string, string>} */
export function parseXmlAttributes(rawAttributes) {
  /** @type {Record<string, string>} */
  const attrs = {};
  const attrPattern = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match = attrPattern.exec(rawAttributes);
  while (match !== null) {
    const [, key, doubleQuoted, singleQuoted] = match;
    attrs[key] = unescapeXml(doubleQuoted ?? singleQuoted ?? '');
    match = attrPattern.exec(rawAttributes);
  }
  return attrs;
}

/** @param {string} rawName */
export function normalizeTestFilePath(rawName) {
  return rawName.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Maps a test file path to its Vitest project from vitest.config.ts.
 * Vitest's JUnit reporter does not emit a project attribute by default; if an
 * explicit project attribute or property is ever present, honor it first.
 * @param {string} filePath
 * @param {string} [explicitProject]
 */
export function classifyVitestProject(filePath, explicitProject) {
  if (explicitProject && explicitProject.trim().length > 0) {
    return explicitProject.trim();
  }
  const normalized = normalizeTestFilePath(filePath);
  if (/^src\/main\/.*\.git\.test\.ts$/.test(normalized) || IO_SOCKET_FILES.has(normalized)) return 'io';
  if (/^(?:src\/main|scripts)\/.*\.test\.ts$/.test(normalized)) return 'main';
  if (RENDERER_NODE_FILES.has(normalized)) return 'renderer-node';
  if (/^src\/renderer\/.*\.test\.tsx?$/.test(normalized)) return 'renderer';
  if (/^src\/shared\/.*\.test\.ts$/.test(normalized)) return 'shared';
  if (/^src\/preload\/.*\.test\.ts$/.test(normalized)) return 'preload';
  if (/^test\/.*\.test\.ts$/.test(normalized)) return 'integration';
  return 'unknown';
}

/**
 * Classifies an uploaded Validate artifact directory name. Returns null for
 * non-unit artifacts (E2E traces, webpack bundles, packaged runtime markers)
 * so sharing an artifact directory never mixes E2E JUnit into unit reports.
 * @param {string} dirName
 */
export function classifyUnitArtifactName(dirName) {
  if (dirName === 'macos-unit-results') {
    return {
      os: 'macos-latest',
      job: 'macos-unit',
      artifactName: dirName,
      kind: 'subset',
      partialSuite: true,
    };
  }
  const match = UNIT_ARTIFACT_PATTERN.exec(dirName);
  if (!match) return null;
  const [, rawOs, heavySuite, shard, otherLabel] = match;
  const os = rawOs.toLowerCase();
  if (heavySuite) {
    return {
      os,
      job: `heavy-${heavySuite}`,
      artifactName: dirName,
      kind: 'heavy',
      partialSuite: false,
    };
  }
  if (shard) {
    return {
      os,
      job: `unit-shard-${shard}`,
      artifactName: dirName,
      kind: 'shard',
      partialSuite: false,
    };
  }
  return {
    os,
    job: otherLabel,
    artifactName: dirName,
    kind: 'other',
    partialSuite: false,
  };
}

/** @param {string | undefined} raw */
function parseNonNegativeInt(raw) {
  if (raw === undefined || raw.trim() === '') return 0;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/** @param {string | undefined} raw */
function parseValidSeconds(raw) {
  if (raw === undefined || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Finds the next `<testsuite` opening tag without matching `<testsuites`.
 * @param {string} xml
 * @param {number} fromIndex
 */
function findNextTestsuiteStart(xml, fromIndex) {
  let index = xml.indexOf('<testsuite', fromIndex);
  while (index !== -1) {
    const boundary = xml[index + '<testsuite'.length];
    if (boundary === ' ' || boundary === '\t' || boundary === '\r' || boundary === '\n' || boundary === '>' || boundary === '/') {
      return index;
    }
    index = xml.indexOf('<testsuite', index + 10);
  }
  return -1;
}

/**
 * Linear-time parser for Vitest JUnit XML files (which reach 6+ MB per shard).
 * @param {string} xml
 * @param {{ os: string, job: string, artifactName: string, kind?: string, partialSuite?: boolean, filePath?: string }} sourceMeta
 */
export function parseJunitXml(xml, sourceMeta) {
  const base = {
    os: sourceMeta.os,
    job: sourceMeta.job,
    artifactName: sourceMeta.artifactName,
    kind: sourceMeta.kind ?? 'single',
    partialSuite: Boolean(sourceMeta.partialSuite),
    filePath: sourceMeta.filePath ?? null,
    suites: /** @type {Array<{ file: string, project: string, timeSec: number, tests: number, failures: number, errors: number, skipped: number, retries: number, flaky: boolean, sourceJob: string, artifactName: string }>} */ ([]),
    invalidTimeSuites: /** @type {string[]} */ ([]),
    flakySuiteCount: 0,
    retryMetadataPresent: false,
    error: /** @type {string | null} */ (null),
  };

  if (typeof xml !== 'string' || xml.trim().length === 0) {
    return { ...base, status: 'empty', error: 'JUnit XML is empty.' };
  }

  const sanitizedXml = xml.includes('<![CDATA[') ? xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '') : xml;

  const rootMatch = /<testsuites(?:\s[^>]*?)?(\/?)>/.exec(sanitizedXml);
  const firstSuite = findNextTestsuiteStart(sanitizedXml, 0);
  if (!rootMatch && firstSuite === -1) {
    return { ...base, status: 'malformed', error: 'No <testsuite> or <testsuites> element found in JUnit XML.' };
  }
  if (rootMatch && rootMatch[1] !== '/' && !sanitizedXml.includes('</testsuites>')) {
    return { ...base, status: 'malformed', error: 'Truncated JUnit XML: missing closing </testsuites> tag.' };
  }

  let cursor = firstSuite;
  while (cursor !== -1) {
    const tagEnd = sanitizedXml.indexOf('>', cursor);
    if (tagEnd === -1) {
      return { ...base, suites: [], invalidTimeSuites: [], status: 'malformed', error: 'Truncated <testsuite> opening tag.' };
    }
    const selfClosing = sanitizedXml[tagEnd - 1] === '/';
    const rawAttrSlice = sanitizedXml.slice(cursor + '<testsuite'.length, selfClosing ? tagEnd - 1 : tagEnd);
    const attrs = parseXmlAttributes(rawAttrSlice);

    let body = '';
    if (selfClosing) {
      cursor = findNextTestsuiteStart(sanitizedXml, tagEnd + 1);
    } else {
      const closeIdx = sanitizedXml.indexOf('</testsuite>', tagEnd + 1);
      if (closeIdx === -1) {
        return { ...base, suites: [], invalidTimeSuites: [], status: 'malformed', error: 'Truncated <testsuite> element: missing closing </testsuite> tag.' };
      }
      body = sanitizedXml.slice(tagEnd + 1, closeIdx);
      cursor = findNextTestsuiteStart(sanitizedXml, closeIdx + '</testsuite>'.length);
    }

    const file = normalizeTestFilePath(attrs.name ?? '');
    if (!file) continue;

    let explicitProject = attrs.project;
    if (!explicitProject && body.includes('<property')) {
      const propMatch = /<property\b[^>]*\bname\s*=\s*["']project["'][^>]*\bvalue\s*=\s*["']([^"']+)["']/.exec(body)
        ?? /<property\b[^>]*\bvalue\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']project["']/.exec(body);
      if (propMatch) explicitProject = unescapeXml(propMatch[1]);
    }

    const retryAttrCount = parseNonNegativeInt(attrs.retries)
      + parseNonNegativeInt(attrs.flakyFailures)
      + parseNonNegativeInt(attrs.flakyErrors);
    const hasFlakyTag = body.includes('<flakyFailure')
      || body.includes('<flakyError')
      || body.includes('<rerunFailure')
      || body.includes('<rerunError');
    const hasExplicitRetryAttr = attrs.retries !== undefined
      || attrs.flakyFailures !== undefined
      || attrs.flakyErrors !== undefined;
    const flaky = retryAttrCount > 0 || hasFlakyTag;
    if (hasExplicitRetryAttr || hasFlakyTag) base.retryMetadataPresent = true;
    if (flaky) base.flakySuiteCount += 1;

    const timeSec = parseValidSeconds(attrs.time);
    if (timeSec === null) {
      base.invalidTimeSuites.push(file);
      continue;
    }

    base.suites.push({
      file,
      project: classifyVitestProject(file, explicitProject),
      timeSec,
      tests: parseNonNegativeInt(attrs.tests),
      failures: parseNonNegativeInt(attrs.failures),
      errors: parseNonNegativeInt(attrs.errors),
      skipped: parseNonNegativeInt(attrs.skipped),
      retries: retryAttrCount,
      flaky,
      sourceJob: base.job,
      artifactName: base.artifactName,
    });
  }

  const hasFailures = base.suites.some((suite) => suite.failures > 0 || suite.errors > 0);
  return {
    ...base,
    status: hasFailures ? 'has-failures' : 'ok',
  };
}

/**
 * Recursively locates `.xml` files inside a downloaded artifact directory.
 * @param {string} dirPath
 * @returns {string[]}
 */
function findXmlFiles(dirPath) {
  /** @type {string[]} */
  const found = [];
  const entries = readdirSync(dirPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      found.push(...findXmlFiles(full));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
      found.push(full);
    }
  }
  return found;
}

/**
 * Loads and parses a single JUnit XML file (per-job nightly step summary mode).
 * Missing or unreadable files are returned as explicit `missing` sources rather
 * than throwing, so reporting stays honest and never masks test outcomes.
 * @param {string} junitPath
 * @param {{ os: string, job: string, artifactName?: string, partialSuite?: boolean }} options
 */
export function collectSingleJunitFile(junitPath, { os, job, artifactName, partialSuite = false }) {
  const resolvedArtifact = artifactName ?? `${os}:${job}`;
  const meta = {
    os,
    job,
    artifactName: resolvedArtifact,
    kind: partialSuite ? 'subset' : 'single',
    partialSuite,
    filePath: junitPath,
  };
  if (!existsSync(junitPath)) {
    return {
      ...meta,
      status: 'missing',
      error: `JUnit file not found: ${junitPath}`,
      suites: [],
      invalidTimeSuites: [],
      flakySuiteCount: 0,
      retryMetadataPresent: false,
    };
  }
  try {
    const xml = readFileSync(junitPath, 'utf8');
    return parseJunitXml(xml, meta);
  } catch (error) {
    return {
      ...meta,
      status: 'malformed',
      error: `Failed to read JUnit file (${junitPath}): ${error instanceof Error ? error.message : String(error)}`,
      suites: [],
      invalidTimeSuites: [],
      flakySuiteCount: 0,
      retryMetadataPresent: false,
    };
  }
}

/**
 * Collects and parses unit JUnit artifacts from a `gh run download` or
 * `actions/download-artifact` directory. Non-unit artifacts (E2E traces, builds)
 * are ignored and recorded in `ignoredArtifacts`.
 * @param {string} artifactsDir
 * @param {{ expectedArtifacts?: string[], expectedOs?: string[] }} [options]
 */
export function collectArtifactsFromDir(artifactsDir, { expectedArtifacts = [], expectedOs = [] } = {}) {
  /** @type {ReturnType<typeof parseJunitXml>[]} */
  const sources = [];
  /** @type {string[]} */
  const ignoredArtifacts = [];
  const discoveredNames = new Set();

  if (!existsSync(artifactsDir) || !statSync(artifactsDir).isDirectory()) {
    return {
      sources: [{
        os: 'unknown',
        job: 'artifacts-dir',
        artifactName: artifactsDir,
        kind: 'directory',
        partialSuite: false,
        filePath: artifactsDir,
        status: 'missing',
        error: `Artifacts directory not found: ${artifactsDir}`,
        suites: [],
        invalidTimeSuites: [],
        flakySuiteCount: 0,
        retryMetadataPresent: false,
      }],
      ignoredArtifacts,
      missingExpectedOs: [...expectedOs],
    };
  }

  const entries = readdirSync(artifactsDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const classified = classifyUnitArtifactName(entry.name);
    if (!classified) {
      ignoredArtifacts.push(entry.name);
      continue;
    }
    discoveredNames.add(entry.name);
    const fullDir = path.join(artifactsDir, entry.name);
    const xmlFiles = findXmlFiles(fullDir);
    if (xmlFiles.length === 0) {
      sources.push({
        ...classified,
        filePath: fullDir,
        status: 'missing',
        error: `No JUnit XML file found in artifact ${entry.name}.`,
        suites: [],
        invalidTimeSuites: [],
        flakySuiteCount: 0,
        retryMetadataPresent: false,
      });
      continue;
    }
    for (const xmlPath of xmlFiles) {
      sources.push(collectSingleJunitFile(xmlPath, classified));
    }
  }

  for (const expectedName of expectedArtifacts) {
    if (discoveredNames.has(expectedName)) continue;
    const classified = classifyUnitArtifactName(expectedName) ?? {
      os: 'unknown',
      job: expectedName,
      artifactName: expectedName,
      kind: 'expected',
      partialSuite: false,
    };
    sources.push({
      ...classified,
      filePath: null,
      status: 'missing',
      error: `Expected artifact ${expectedName} was not present.`,
      suites: [],
      invalidTimeSuites: [],
      flakySuiteCount: 0,
      retryMetadataPresent: false,
    });
  }

  const presentOs = new Set(
    sources
      .filter((source) => source.status === 'ok' || source.status === 'has-failures')
      .map((source) => source.os),
  );
  const missingExpectedOs = expectedOs.filter((os) => !presentOs.has(os));

  return { sources, ignoredArtifacts, missingExpectedOs };
}

/** @param {string} a @param {string} b */
function compareOs(a, b) {
  const ai = OS_ORDER.indexOf(a);
  const bi = OS_ORDER.indexOf(b);
  if (ai !== -1 && bi !== -1) return ai - bi;
  if (ai !== -1) return -1;
  if (bi !== -1) return 1;
  return a.localeCompare(b);
}

/** @param {string} a @param {string} b */
function compareProject(a, b) {
  const ai = PROJECT_ORDER.indexOf(a);
  const bi = PROJECT_ORDER.indexOf(b);
  if (ai !== -1 && bi !== -1) return ai - bi;
  if (ai !== -1) return -1;
  if (bi !== -1) return 1;
  return a.localeCompare(b);
}

/** A suite in which Vitest skipped every test, so the file didn't execute. */
function isWhollySkipped(suite) {
  return suite.tests > 0 && suite.skipped >= suite.tests && suite.failures === 0 && suite.errors === 0;
}

/**
 * Aggregates parsed JUnit sources into an OS- and project-grouped report with
 * honest missing-data, duplicate, failure, and retry treatment.
 * @param {{
 *   sources: ReturnType<typeof parseJunitXml>[],
 *   ignoredArtifacts?: string[],
 *   missingExpectedOs?: string[],
 *   top?: number,
 *   slowThresholdSec?: number,
 *   floorThresholdSec?: number,
 *   scope?: 'partial' | 'unified',
 *   runAttempt?: number,
 * }} input
 */
export function buildReport({
  sources,
  ignoredArtifacts = [],
  missingExpectedOs = [],
  top = DEFAULT_TOP,
  slowThresholdSec = DEFAULT_SLOW_THRESHOLD_SEC,
  floorThresholdSec = DEFAULT_FLOOR_THRESHOLD_SEC,
  scope = 'unified',
  runAttempt = 1,
}) {
  /** @type {Map<string, ReturnType<typeof parseJunitXml>[]>} */
  const sourcesByOs = new Map();
  for (const source of sources) {
    const list = sourcesByOs.get(source.os) ?? [];
    list.push(source);
    sourcesByOs.set(source.os, list);
  }

  const osReports = [...sourcesByOs.entries()]
    .sort(([a], [b]) => compareOs(a, b))
    .map(([os, osSources]) => {
      /** @type {Map<string, { file: string, project: string, timeSec: number, sumTimeSec: number, tests: number, failures: number, errors: number, skipped: number, retries: number, flaky: boolean, sourceJob: string, artifactName: string, sources: string[], duplicateCount: number }>} */
      const byFile = new Map();
      let invalidTimeCount = 0;
      let flakySuiteCount = 0;
      let retryMetadataPresent = false;
      // Files the Linux chunk job ran while the unit shards skipped them (#4725).
      // The shard's skipped entry is not a second execution of the file.
      const ranInChunkJob = new Set(osSources
        .filter((source) => source.job === 'chunk-guards')
        .flatMap((source) => source.suites.filter((suite) => !isWhollySkipped(suite)).map((suite) => suite.file)));

      const sourceSummaries = osSources.map((source) => {
        invalidTimeCount += source.invalidTimeSuites.length;
        flakySuiteCount += source.flakySuiteCount;
        if (source.retryMetadataPresent) retryMetadataPresent = true;

        let sourceTests = 0;
        let sourceFailures = 0;
        let sourceErrors = 0;
        let sourceSkipped = 0;
        let sourceTimeSec = 0;

        for (const suite of source.suites) {
          sourceTests += suite.tests;
          sourceFailures += suite.failures;
          sourceErrors += suite.errors;
          sourceSkipped += suite.skipped;
          sourceTimeSec += suite.timeSec;
          if (source.job.startsWith('unit-shard-') && isWhollySkipped(suite) && ranInChunkJob.has(suite.file)) continue;

          const existing = byFile.get(suite.file);
          if (!existing) {
            byFile.set(suite.file, {
              ...suite,
              sumTimeSec: suite.timeSec,
              sources: [suite.sourceJob],
              duplicateCount: 1,
            });
          } else {
            existing.duplicateCount += 1;
            existing.sumTimeSec += suite.timeSec;
            existing.sources.push(suite.sourceJob);
            if (suite.timeSec > existing.timeSec) {
              existing.timeSec = suite.timeSec;
              existing.sourceJob = suite.sourceJob;
              existing.artifactName = suite.artifactName;
            }
            existing.tests = Math.max(existing.tests, suite.tests);
            existing.failures += suite.failures;
            existing.errors += suite.errors;
            existing.skipped = Math.max(existing.skipped, suite.skipped);
            existing.retries += suite.retries;
            existing.flaky = existing.flaky || suite.flaky;
          }
        }

        return {
          artifactName: source.artifactName,
          job: source.job,
          kind: source.kind,
          partialSuite: source.partialSuite,
          status: source.status,
          error: source.error,
          suiteCount: source.suites.length,
          testCount: sourceTests,
          failureCount: sourceFailures,
          errorCount: sourceErrors,
          skippedCount: sourceSkipped,
          totalFileTimeSec: sourceTimeSec,
          invalidTimeCount: source.invalidTimeSuites.length,
        };
      });

      const mergedSuites = [...byFile.values()];
      const duplicates = mergedSuites
        .filter((suite) => suite.duplicateCount > 1)
        .map((suite) => ({
          file: suite.file,
          occurrences: suite.duplicateCount,
          sources: [...suite.sources],
          maxTimeSec: suite.timeSec,
          sumTimeSec: suite.sumTimeSec,
        }))
        .sort((a, b) => a.file.localeCompare(b.file));

      const totalFileTimeSec = mergedSuites.reduce((sum, suite) => sum + suite.timeSec, 0);
      const totalTests = mergedSuites.reduce((sum, suite) => sum + suite.tests, 0);
      const totalFailures = mergedSuites.reduce((sum, suite) => sum + suite.failures, 0);
      const totalErrors = mergedSuites.reduce((sum, suite) => sum + suite.errors, 0);
      const totalSkipped = mergedSuites.reduce((sum, suite) => sum + suite.skipped, 0);
      const failingSuiteCount = mergedSuites.filter((suite) => suite.failures > 0 || suite.errors > 0).length;
      const filesAtOrAboveSlowThreshold = mergedSuites.filter((suite) => suite.timeSec >= slowThresholdSec).length;
      const filesAtOrAboveFloorThreshold = mergedSuites.filter((suite) => suite.timeSec >= floorThresholdSec).length;

      /** @type {Map<string, { project: string, fileCount: number, testCount: number, totalFileTimeSec: number, slowCount: number, floorCount: number }>} */
      const projectMap = new Map();
      for (const suite of mergedSuites) {
        const entry = projectMap.get(suite.project) ?? {
          project: suite.project,
          fileCount: 0,
          testCount: 0,
          totalFileTimeSec: 0,
          slowCount: 0,
          floorCount: 0,
        };
        entry.fileCount += 1;
        entry.testCount += suite.tests;
        entry.totalFileTimeSec += suite.timeSec;
        if (suite.timeSec >= slowThresholdSec) entry.slowCount += 1;
        if (suite.timeSec >= floorThresholdSec) entry.floorCount += 1;
        projectMap.set(suite.project, entry);
      }

      const projects = [...projectMap.values()]
        .sort((a, b) => compareProject(a.project, b.project))
        .map((entry) => ({
          ...entry,
          sharePercent: totalFileTimeSec > 0 ? (entry.totalFileTimeSec / totalFileTimeSec) * 100 : 0,
        }));

      const topSlowFiles = [...mergedSuites]
        .sort((a, b) => (b.timeSec - a.timeSec) || a.file.localeCompare(b.file))
        .slice(0, top);

      const hasUnhealthySource = sourceSummaries.some(
        (source) => source.status === 'missing' || source.status === 'empty' || source.status === 'malformed',
      );
      const allPartialSubset = sourceSummaries.length > 0 && sourceSummaries.every((source) => source.partialSuite);

      let completeness;
      if (scope === 'partial') {
        completeness = hasUnhealthySource || invalidTimeCount > 0 ? 'partial-job-incomplete' : 'partial-job';
      } else if (hasUnhealthySource || invalidTimeCount > 0) {
        completeness = 'incomplete';
      } else if (allPartialSubset) {
        completeness = 'partial-subset';
      } else {
        completeness = 'complete';
      }

      return {
        os,
        completeness,
        sources: sourceSummaries,
        fileCount: mergedSuites.length,
        testCount: totalTests,
        failureCount: totalFailures,
        errorCount: totalErrors,
        skippedCount: totalSkipped,
        failingSuiteCount,
        totalFileTimeSec,
        filesAtOrAboveSlowThreshold,
        filesAtOrAboveFloorThreshold,
        invalidTimeCount,
        flakySuiteCount,
        retryMetadataPresent,
        duplicates,
        projects,
        topSlowFiles,
      };
    });

  /** @type {string[]} */
  const caveats = [];
  if (scope === 'partial') {
    caveats.push(
      'Partial visibility (single job/shard): this summary covers only the JUnit file produced by this job and is not a run-wide global ranking across shards or OSes. Aggregate downloaded unit artifacts with `--artifacts-dir` for a unified per-OS report.',
    );
  }
  if (missingExpectedOs.length > 0) {
    caveats.push(`Missing expected OS data: ${missingExpectedOs.join(', ')} (no usable unit JUnit artifacts found).`);
  }
  for (const osReport of osReports) {
    const missingOrBad = osReport.sources.filter(
      (source) => source.status === 'missing' || source.status === 'empty' || source.status === 'malformed',
    );
    if (missingOrBad.length > 0) {
      caveats.push(
        `${osReport.os} has incomplete JUnit data: ${missingOrBad.map((s) => `${s.artifactName} (${s.status}: ${s.error})`).join('; ')}.`,
      );
    }
    const partialSources = osReport.sources.filter((source) => source.partialSuite);
    if (partialSources.length > 0) {
      caveats.push(
        `${osReport.os} includes partial-subset results (${partialSources.map((s) => s.job).join(', ')}); this does not cover the full unit matrix.`,
      );
    }
    if (osReport.invalidTimeCount > 0) {
      caveats.push(
        `${osReport.os} skipped ${osReport.invalidTimeCount} suite(s) with missing or non-numeric JUnit time attributes.`,
      );
    }
    if (osReport.duplicates.length > 0) {
      caveats.push(
        `${osReport.os} saw duplicate <testsuite> entries for ${osReport.duplicates.length} file(s) (${osReport.duplicates.map((d) => `${d.file} x${d.occurrences}`).join(', ')}); ranked by max single duration rather than double-counting.`,
      );
    }
    if (osReport.failingSuiteCount > 0) {
      caveats.push(
        `${osReport.os} includes ${osReport.failingSuiteCount} failing/errored suite(s) (${osReport.failureCount} failures, ${osReport.errorCount} errors); failed or timed-out runs can skew file durations.`,
      );
    }
    if (osReport.flakySuiteCount > 0) {
      caveats.push(
        `${osReport.os} reported retry/flaky metadata on ${osReport.flakySuiteCount} suite(s); recorded times may include retry attempts.`,
      );
    }
  }
  if (runAttempt > 1) {
    caveats.push(
      `Workflow run attempt ${runAttempt}: GitHub Actions replaces artifacts from re-run jobs with the latest attempt, so timings from earlier attempts are not preserved.`,
    );
  }
  const anyRetryMetadata = osReports.some((report) => report.retryMetadataPresent);
  if (!anyRetryMetadata) {
    caveats.push(
      'Retry visibility: Vitest JUnit XML does not record per-test retry counts (and vitest.config.ts configures no default retries); suite durations reflect total reported execution time.',
    );
  }
  caveats.push(
    `Deferred gate (#4526): vitest.config.ts currently classifies only the cohesive real-git family (\`src/main/**/*.git.test.ts\`) and the listed real-socket suites into \`io\` (partial classification), so the non-\`io\` >${slowThresholdSec}s failure threshold remains deferred (report-only; counts >=${slowThresholdSec}s and >=${floorThresholdSec}s are informational).`,
  );

  return {
    scope,
    top,
    slowThresholdSec,
    floorThresholdSec,
    runAttempt,
    ioGateDeferred: true,
    ignoredArtifacts,
    missingExpectedOs,
    osReports,
    caveats,
  };
}

/** @param {string} text */
function escapeMarkdownCell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** @param {number} seconds */
function formatSeconds(seconds) {
  return `${seconds.toFixed(2)}s`;
}

/** @param {ReturnType<typeof buildReport>} report */
export function formatMarkdownReport(report) {
  /** @type {string[]} */
  const lines = [];
  const scopeHeading = report.scope === 'partial'
    ? 'Nightly Slow Unit Test Files — Partial Visibility (Single Job)'
    : 'Nightly Slow Unit Test Files — Unified Report';
  lines.push(`## ${scopeHeading}`);
  lines.push('');

  if (report.caveats.length > 0) {
    lines.push('### Completeness & Caveats');
    for (const caveat of report.caveats) {
      lines.push(`- ${caveat}`);
    }
    lines.push('');
  }

  if (report.osReports.length === 0) {
    lines.push('_No unit test JUnit artifacts were found._');
    lines.push('');
    return `${lines.join('\n')}\n`;
  }

  for (const osReport of report.osReports) {
    const jobLabel = report.scope === 'partial' && osReport.sources.length === 1
      ? ` — \`${osReport.sources[0].job}\``
      : '';
    lines.push(`### \`${osReport.os}\`${jobLabel} (${osReport.completeness})`);
    lines.push('');
    lines.push(
      `Files: **${osReport.fileCount}** | Tests: **${osReport.testCount}** | Total file-time: **${formatSeconds(osReport.totalFileTimeSec)}** | >=${report.slowThresholdSec}s: **${osReport.filesAtOrAboveSlowThreshold}** | >=${report.floorThresholdSec}s: **${osReport.filesAtOrAboveFloorThreshold}** | Failures: **${osReport.failureCount}** | Errors: **${osReport.errorCount}**`,
    );
    lines.push('');

    lines.push('#### Sources');
    lines.push('');
    lines.push('| Artifact / Job | Status | Files | Tests | Failures | Errors | File Time |');
    lines.push('|---|---|---:|---:|---:|---:|---:|');
    for (const source of osReport.sources) {
      const label = source.artifactName === `${osReport.os}:${source.job}`
        ? source.job
        : `${source.artifactName} (${source.job})`;
      const statusText = source.error ? `${source.status} — ${source.error}` : source.status;
      lines.push(
        `| ${escapeMarkdownCell(label)} | ${escapeMarkdownCell(statusText)} | ${source.suiteCount} | ${source.testCount} | ${source.failureCount} | ${source.errorCount} | ${formatSeconds(source.totalFileTimeSec)} |`,
      );
    }
    lines.push('');

    if (osReport.projects.length > 0) {
      lines.push('#### By Vitest Project');
      lines.push('');
      lines.push(`| Project | Files | Tests | File Time | Share | >=${report.slowThresholdSec}s | >=${report.floorThresholdSec}s |`);
      lines.push('|---|---:|---:|---:|---:|---:|---:|');
      for (const proj of osReport.projects) {
        lines.push(
          `| \`${escapeMarkdownCell(proj.project)}\` | ${proj.fileCount} | ${proj.testCount} | ${formatSeconds(proj.totalFileTimeSec)} | ${proj.sharePercent.toFixed(1)}% | ${proj.slowCount} | ${proj.floorCount} |`,
        );
      }
      lines.push('');
    }

    if (osReport.topSlowFiles.length > 0) {
      const headingCount = Math.min(report.top, osReport.topSlowFiles.length);
      lines.push(`#### Top ${headingCount} Slowest Files`);
      lines.push('');
      lines.push('| # | Time | Project | Source | Tests | Fail/Err | Skipped | File |');
      lines.push('|---:|---:|---|---|---:|---:|---:|---|');
      osReport.topSlowFiles.forEach((suite, index) => {
        const failErr = suite.failures + suite.errors;
        const dupTag = suite.duplicateCount > 1 ? ` (x${suite.duplicateCount} dup; max)` : '';
        const flakyTag = suite.flaky ? ' [retry]' : '';
        lines.push(
          `| ${index + 1} | ${formatSeconds(suite.timeSec)} | \`${escapeMarkdownCell(suite.project)}\` | ${escapeMarkdownCell(suite.sourceJob)} | ${suite.tests} | ${failErr} | ${suite.skipped} | \`${escapeMarkdownCell(suite.file)}\`${dupTag}${flakyTag} |`,
        );
      });
      lines.push('');
    } else {
      lines.push('_No valid timed test suites available for this OS._');
      lines.push('');
    }
  }

  return `${lines.join('\n')}\n`;
}

/** @param {string} raw */
function parseCommaList(raw) {
  return raw.split(',').map((item) => item.trim()).filter(Boolean);
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parseCliArgs(argv, env = process.env) {
  /** @type {{
   *   junit?: string,
   *   artifactsDir?: string,
   *   os?: string,
   *   job?: string,
   *   artifactName?: string,
   *   partialSubset: boolean,
   *   scope?: 'partial' | 'unified',
   *   top: number,
   *   expectedArtifacts: string[],
   *   expectedOs: string[],
   *   runAttempt: number,
   *   summaryPath?: string,
   *   useStepSummary: boolean,
   *   json: boolean,
   * }} */
  const parsed = {
    partialSubset: false,
    top: DEFAULT_TOP,
    expectedArtifacts: [],
    expectedOs: [],
    runAttempt: (() => {
      const raw = Number(env.GITHUB_RUN_ATTEMPT);
      return Number.isInteger(raw) && raw >= 1 ? raw : 1;
    })(),
    useStepSummary: false,
    json: false,
  };

  const requireValue = (flag, index) => {
    const value = argv[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith('--')) {
      throw new Error(`Usage: ${flag} requires a value.`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--junit':
        parsed.junit = requireValue(arg, i);
        i += 1;
        break;
      case '--artifacts-dir':
        parsed.artifactsDir = requireValue(arg, i);
        i += 1;
        break;
      case '--os':
        parsed.os = requireValue(arg, i);
        i += 1;
        break;
      case '--job':
        parsed.job = requireValue(arg, i);
        i += 1;
        break;
      case '--artifact-name':
        parsed.artifactName = requireValue(arg, i);
        i += 1;
        break;
      case '--partial-subset':
        parsed.partialSubset = true;
        break;
      case '--scope': {
        const value = requireValue(arg, i);
        if (value !== 'partial' && value !== 'unified') {
          throw new Error(`Usage: --scope must be "partial" or "unified" (got "${value}").`);
        }
        parsed.scope = value;
        i += 1;
        break;
      }
      case '--top': {
        const value = Number(requireValue(arg, i));
        if (!Number.isInteger(value) || value < 1) {
          throw new Error('Usage: --top must be a positive integer.');
        }
        parsed.top = value;
        i += 1;
        break;
      }
      case '--expected-artifacts':
        parsed.expectedArtifacts.push(...parseCommaList(requireValue(arg, i)));
        i += 1;
        break;
      case '--expected-os':
        parsed.expectedOs.push(...parseCommaList(requireValue(arg, i)));
        i += 1;
        break;
      case '--run-attempt': {
        const value = Number(requireValue(arg, i));
        if (!Number.isInteger(value) || value < 1) {
          throw new Error('Usage: --run-attempt must be a positive integer.');
        }
        parsed.runAttempt = value;
        i += 1;
        break;
      }
      case '--summary':
        parsed.summaryPath = requireValue(arg, i);
        i += 1;
        break;
      case '--step-summary':
        parsed.useStepSummary = true;
        break;
      case '--json':
        parsed.json = true;
        break;
      default:
        throw new Error(`Usage: unknown argument "${arg}".`);
    }
  }

  if (Boolean(parsed.junit) === Boolean(parsed.artifactsDir)) {
    throw new Error('Usage: provide exactly one of --junit <file> or --artifacts-dir <dir>.');
  }
  if (parsed.junit && (!parsed.os || !parsed.job)) {
    throw new Error('Usage: --junit requires both --os <os> and --job <job>.');
  }

  return {
    ...parsed,
    scope: parsed.scope ?? (parsed.junit ? 'partial' : 'unified'),
  };
}

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, writeStdout?: (text: string) => void, writeStderr?: (text: string) => void, appendSummary?: (filePath: string, content: string) => void }} [io]
 */
export function runCli(
  argv,
  {
    env = process.env,
    writeStdout = (text) => process.stdout.write(text),
    writeStderr = (text) => process.stderr.write(text),
    appendSummary = (filePath, content) => appendFileSync(filePath, content, 'utf8'),
  } = {},
) {
  let options;
  try {
    options = parseCliArgs(argv, env);
  } catch (error) {
    writeStderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  let sources;
  let ignoredArtifacts = [];
  let missingExpectedOs = [];

  if (options.junit) {
    sources = [collectSingleJunitFile(options.junit, {
      os: options.os,
      job: options.job,
      artifactName: options.artifactName,
      partialSuite: options.partialSubset,
    })];
  } else {
    const collected = collectArtifactsFromDir(options.artifactsDir, {
      expectedArtifacts: options.expectedArtifacts,
      expectedOs: options.expectedOs,
    });
    sources = collected.sources;
    ignoredArtifacts = collected.ignoredArtifacts;
    missingExpectedOs = collected.missingExpectedOs;
  }

  const report = buildReport({
    sources,
    ignoredArtifacts,
    missingExpectedOs,
    top: options.top,
    scope: options.scope,
    runAttempt: options.runAttempt,
  });

  const markdown = formatMarkdownReport(report);
  const summaryTarget = options.summaryPath ?? (options.useStepSummary ? env.GITHUB_STEP_SUMMARY : undefined);
  if (summaryTarget) {
    appendSummary(summaryTarget, markdown);
  }

  writeStdout(options.json ? `${JSON.stringify(report, null, 2)}\n` : markdown);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2));
}
